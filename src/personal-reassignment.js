// AIR-836 (ADR 0246 decision 11, node I1). The audited ownership change of Personal rows when the Film domain merges two Films or splits them again. OFFLINE and INERT, like src/personal-facts.js: nothing imports it,
// the schema is the I1+I4 section of migrations/0073_personal_facts_g1_candidate.sql. Personal NEVER decides that two Films are one; it follows the Film domain's decision and keeps the change reversible and lossless.
//
//  merge (from -> to): every Personal row of `from` moves to `to`, in ONE guarded batch, with a ledger. Provenance is immutable: the history `event_id` and `origin_film_id` never change, only the holder
//   `film_id`, and only together with a ledger item (the schema trigger enforces it). Where both Films hold a fact (or a floor) of one kind, the retained comparator picks the winner; the loser is kept whole
//   in `personal_displaced`, never discarded. Every moved fact records the `rev` it has at `to` after the move. Diary viewings (AIR-839) move by the same ledger: where both Films hold an entry of one
//   `viewing_key`, the larger viewing count wins and the holder wins a tie; the loser is displaced whole. A split
//   keeps a changed survivor viewing whose identity is the survivor's own as a post-merge write and restores the
//   moved row home; a changed viewing whose identity belongs to the moved Film refuses `needs_owner`, like facts.
//  split (reverses a merge): restores exactly the ledger's items and RESPECTS post-merge writes. A fact the surviving Film wrote after the merge is kept. A post-merge write whose source identity belongs to the moved
//   Film is not guessed: the whole split is refused with `needs_owner` and nothing changes.
import {compareObservations,applyObservation,rowObservation,historyStatement,markerState,STAGE_OPEN_SQL,KINDS,PersonalFactsError} from './personal-facts.js';
import {database} from './film-person-authority.js';

const refuse=(code,detail,cause)=>new PersonalFactsError(code,detail,cause);
const FILM_ID=/^film:[^\s]{1,190}$/;
const message=error=>String(error?.cause?.message??error?.message??error);
const nowIso=()=>new Date().toISOString();
const handle=env=>{const db=database(env);if(!db||typeof db.prepare!=='function'||typeof db.batch!=='function')throw refuse('personal_unavailable','no database binding');return db;};
const run=(db,statements)=>db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));
const COMPAT_BUMP_SQL="UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1 AND mode='d1' AND cutover='open'";
const FACT_COLUMNS='film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at';
const FLOOR_COLUMNS='film_id,kind,value,observed_at,source,source_ref,source_key,observation_id,updated_at';
const VIEWING_COLUMNS='film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,rating_at_entry,ratings_at_entry_json,rewatch,rewatch_rows,rewatch_unknown_rows,identity_lid,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at';
const insertFact='INSERT INTO personal_fact ('+FACT_COLUMNS+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?)';
const insertFloor='INSERT INTO personal_floor ('+FLOOR_COLUMNS+') VALUES (?,?,?,?,?,?,?,?,?)';
const insertViewing='INSERT INTO personal_viewing ('+VIEWING_COLUMNS+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';
const factParams=(row,filmId,rev,at)=>[filmId,row.kind,row.value,row.observed_at,row.source,row.source_ref??null,row.source_key,row.ingested_at??null,row.observation_id,row.effective_on??null,rev,at];
const floorParams=(row,filmId,at)=>[filmId,row.kind,row.value,row.observed_at,row.source,row.source_ref??null,row.source_key,row.observation_id,at];
const viewingParams=(row,filmId,rev,at)=>[filmId,row.viewing_key,row.key_basis,row.viewing_id,row.watched_date,row.viewings,row.viewings_certain,row.rating_at_entry,row.ratings_at_entry_json,row.rewatch,row.rewatch_rows,row.rewatch_unknown_rows,row.identity_lid,row.aliases_json,row.changes_json,row.first_observed_at,row.observed_at,row.page,rev,at];
const snapshot=(mode,row,after)=>JSON.stringify({mode,row,after});
const checkFilms=(from,to)=>{if(!FILM_ID.test(String(from))||!FILM_ID.test(String(to))||from===to)throw refuse('invalid_film_id');};
const identity=value=>{if(typeof value!=='string'||!value.length||value.length>200)throw refuse('invalid_reassignment_id');};

// The source keys a Film's own history of identity names: the `source_key` of the facts it holds and the lineage keys it holds, in the `letterboxd:<lid>` / `tmdb:<n>` form the observations use.
const sourceKeyOfLineage=key=>key.startsWith('lb-')?'letterboxd:'+key.slice(3):key.startsWith('tmdb-')?'tmdb:'+key.slice(5):key;
// The identity evidence a viewing row itself carries: its Letterboxd id, its slug aliases and the identity segment
// of a day key — in the same `letterboxd:<lid>` / `slug:<slug>` spellings rows are compared with in the split.
const viewingIdentityKeys=row=>{
 const keys=new Set();
 if(row.identity_lid)keys.add('letterboxd:'+row.identity_lid);
 try{for(const alias of JSON.parse(row.aliases_json||'[]')){
  if(alias?.type==='letterboxd_lid'&&alias.value)keys.add('letterboxd:'+alias.value);
  if(alias?.type==='letterboxd_slug'&&alias.value)keys.add('slug:'+alias.value);
 }}catch{/* a malformed stored alias list contributes no identity evidence; nothing is guessed */}
 const day=/^day:(lid|slug):([^|]+)\|/.exec(row.viewing_key||'');
 if(day)keys.add(day[1]==='lid'?'letterboxd:'+day[2]:'slug:'+day[2]);
 return keys;
};
// D1 allows 100 binds per statement; the exact per-key guard expands past that on a many-row Film. Items are
// [clauseSql, params] pairs chunked into guard statements of at most GUARD_BUDGET clause binds (+2 marker
// binds), all in the same atomic batch, so any tripped guard still refuses the whole operation.
const GUARD_BUDGET=90;
const chunkedGuardStatements=(stage,marker,items)=>{
 const out=[];let clauses=[],params=[];
 const flush=()=>{if(clauses.length){out.push(['UPDATE personal_guard SET ok=CASE WHEN '+STAGE_OPEN_SQL+' AND '+clauses.join(' AND ')+' THEN 1 ELSE 0 END WHERE id=1',[stage,marker.generation,...params]]);clauses=[];params=[];}};
 for(const [clause,itemParams] of items){
  if(itemParams.length>GUARD_BUDGET)throw refuse('batch_too_large',clause);
  if(params.length+itemParams.length>GUARD_BUDGET)flush();
  clauses.push(clause);params.push(...itemParams);
 }
 flush();
 return out;
};

async function readSides(db,from,to,stage){
 const out=await db.batch([
  db.prepare('SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?').bind(stage),
  db.prepare('SELECT '+FACT_COLUMNS+' FROM personal_fact WHERE film_id IN (?,?)').bind(from,to),
  db.prepare('SELECT '+FLOOR_COLUMNS+' FROM personal_floor WHERE film_id IN (?,?)').bind(from,to),
  db.prepare('SELECT COUNT(*) AS n FROM personal_rating_history WHERE film_id=?').bind(from),
  db.prepare('SELECT COUNT(*) AS n FROM personal_lineage WHERE film_id=?').bind(from),
  db.prepare("SELECT COUNT(*) AS n FROM personal_source_observation WHERE film_id=? AND status IN ('attributed','duplicate')").bind(from),
  db.prepare('SELECT '+VIEWING_COLUMNS+' FROM personal_viewing WHERE film_id IN (?,?)').bind(from,to)]);
 return {marker:out[0].results?.[0]??null,facts:out[1].results||[],floors:out[2].results||[],history:Number(out[3].results?.[0]?.n),lineage:Number(out[4].results?.[0]?.n),observations:Number(out[5].results?.[0]?.n),viewings:out[6].results||[]};
}
const rowAt=(rows,film,kind)=>rows.find(row=>row.film_id===film&&row.kind===kind)??null;
const viewingAt=(rows,film,key)=>(rows||[]).find(row=>row.film_id===film&&row.viewing_key===key)??null;

// The guard of both operations: the stage is open at its flip generation and the rows read are EXACTLY the rows that are there, per Film and kind: a fact with its rev and observation id, a floor with its observation id,
// or the proven absence of either. Aggregates (counts, rev sums) would miss a floor republished in between, which changes neither. History, lineage and observations of the holder `a` stay count-guarded.
function guard(stage,marker,a,b,sides){
 const items=[];
 for(const film of [a,b])for(const kind of KINDS){
  const fact=rowAt(sides.facts,film,kind),floor=rowAt(sides.floors,film,kind);
  if(fact)items.push(['(SELECT COUNT(*) FROM personal_fact WHERE film_id=? AND kind=? AND rev=? AND observation_id=?)=1',[film,kind,Number(fact.rev),fact.observation_id]]);
  else items.push(['NOT EXISTS (SELECT 1 FROM personal_fact WHERE film_id=? AND kind=?)',[film,kind]]);
  if(floor)items.push(['(SELECT COUNT(*) FROM personal_floor WHERE film_id=? AND kind=? AND observation_id=?)=1',[film,kind,floor.observation_id]]);
  else items.push(['NOT EXISTS (SELECT 1 FROM personal_floor WHERE film_id=? AND kind=?)',[film,kind]]);
 }
 items.push(['(SELECT COUNT(*) FROM personal_rating_history WHERE film_id=?)=?',[a,sides.history]]);
 items.push(['(SELECT COUNT(*) FROM personal_lineage WHERE film_id=?)=?',[a,sides.lineage]]);
 items.push(["(SELECT COUNT(*) FROM personal_source_observation WHERE film_id=? AND status IN ('attributed','duplicate'))=?",[a,sides.observations]]);
 for(const row of sides.viewings||[])items.push(['(SELECT COUNT(*) FROM personal_viewing WHERE film_id=? AND viewing_key=? AND rev=?)=1',[row.film_id,row.viewing_key,Number(row.rev)]]);
 items.push(['(SELECT COUNT(*) FROM personal_viewing WHERE film_id=?)=?',[a,(sides.viewings||[]).filter(row=>row.film_id===a).length]]);
 return chunkedGuardStatements(stage,marker,items);
}

export async function mergePersonalRows(env,{reassignmentId,fromFilmId,toFilmId,stage='A',now=nowIso}){
 identity(reassignmentId);checkFilms(fromFilmId,toFilmId);
 const db=handle(env),from=fromFilmId,to=toFilmId;
 let sides;
 try{sides=await readSides(db,from,to,stage);}catch(error){throw refuse('personal_unavailable','read',error);}
 const marker=markerState(sides.marker);
 if(!marker.open)throw refuse(marker.reason,marker.detail);
 const at=now();
 const statements=[...guard(stage,marker,from,to,sides),['INSERT INTO personal_reassignment (reassignment_id,kind,from_film_id,to_film_id,reverses,state,created_at) VALUES (?,?,?,?,NULL,?,?)',[reassignmentId,'merge',from,to,'applied',at]]];
 const counts={moved:0,displaced:0};
 let viewingsMoved=0,viewingsDisplaced=0;
 for(const kind of KINDS){
  const fromFact=rowAt(sides.facts,from,kind),toFact=rowAt(sides.facts,to,kind);
  if(!fromFact)continue;
  const fromWins=!toFact||compareObservations(rowObservation(kind,fromFact),rowObservation(kind,toFact))>0;
  const survivorRev=toFact?Math.max(Number(fromFact.rev),Number(toFact.rev))+1:Number(fromFact.rev);
  if(fromWins){
   const resulting=toFact?survivorRev:Number(fromFact.rev);
   statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) VALUES (?,?,?,?,?)',[reassignmentId,'fact',kind,resulting,snapshot('moved',fromFact,fromFact.observation_id)]]);
   if(toFact){
    statements.push(['INSERT INTO personal_displaced (reassignment_id,item_kind,item_key,film_id,row_json) VALUES (?,?,?,?,?)',[reassignmentId,'fact',kind,to,JSON.stringify(toFact)]]);
    statements.push(['DELETE FROM personal_fact WHERE film_id=? AND kind=? AND rev=?',[to,kind,Number(toFact.rev)]]);
    counts.displaced++;
   }
   statements.push(['DELETE FROM personal_fact WHERE film_id=? AND kind=? AND rev=?',[from,kind,Number(fromFact.rev)]]);
   statements.push([insertFact,factParams(fromFact,to,resulting,at)]);
   counts.moved++;
  }else{
   statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) VALUES (?,?,?,?,?)',[reassignmentId,'fact',kind,Number(toFact.rev),snapshot('displaced',fromFact,toFact.observation_id)]]);
   statements.push(['INSERT INTO personal_displaced (reassignment_id,item_kind,item_key,film_id,row_json) VALUES (?,?,?,?,?)',[reassignmentId,'fact',kind,from,JSON.stringify(fromFact)]]);
   statements.push(['DELETE FROM personal_fact WHERE film_id=? AND kind=? AND rev=?',[from,kind,Number(fromFact.rev)]]);
   counts.displaced++;
  }
 }
 for(const kind of KINDS){
  const fromFloor=rowAt(sides.floors,from,kind),toFloor=rowAt(sides.floors,to,kind);
  if(!fromFloor)continue;
  const fromWins=!toFloor||compareObservations(rowObservation(kind,fromFloor),rowObservation(kind,toFloor))>0;
  if(fromWins){
   statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) VALUES (?,?,?,NULL,?)',[reassignmentId,'floor',kind,snapshot('moved',fromFloor,fromFloor.observation_id)]]);
   if(toFloor){
    statements.push(['INSERT INTO personal_displaced (reassignment_id,item_kind,item_key,film_id,row_json) VALUES (?,?,?,?,?)',[reassignmentId,'floor',kind,to,JSON.stringify(toFloor)]]);
    statements.push(['DELETE FROM personal_floor WHERE film_id=? AND kind=?',[to,kind]]);
   }
   statements.push(['DELETE FROM personal_floor WHERE film_id=? AND kind=?',[from,kind]]);
   statements.push([insertFloor,floorParams(fromFloor,to,at)]);
  }else{
   statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) VALUES (?,?,?,NULL,?)',[reassignmentId,'floor',kind,snapshot('displaced',fromFloor,toFloor.observation_id)]]);
   statements.push(['INSERT INTO personal_displaced (reassignment_id,item_kind,item_key,film_id,row_json) VALUES (?,?,?,?,?)',[reassignmentId,'floor',kind,from,JSON.stringify(fromFloor)]]);
   statements.push(['DELETE FROM personal_floor WHERE film_id=? AND kind=?',[from,kind]]);
  }
 }
 // Diary viewings by entry key: the larger viewing count wins, the holder wins a tie; the loser is displaced whole.
 for(const fromRow of (sides.viewings||[]).filter(row=>row.film_id===from)){
  const toRow=viewingAt(sides.viewings,to,fromRow.viewing_key);
  const fromWins=!toRow||Number(fromRow.viewings)>Number(toRow.viewings);
  if(fromWins){
   const resulting=toRow?Math.max(Number(fromRow.rev),Number(toRow.rev))+1:Number(fromRow.rev);
   statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) VALUES (?,?,?,?,?)',[reassignmentId,'viewing',fromRow.viewing_key,resulting,snapshot('moved',fromRow,fromRow.viewing_key)]]);
   if(toRow){
    statements.push(['INSERT INTO personal_displaced (reassignment_id,item_kind,item_key,film_id,row_json) VALUES (?,?,?,?,?)',[reassignmentId,'viewing',fromRow.viewing_key,to,JSON.stringify(toRow)]]);
    statements.push(['DELETE FROM personal_viewing WHERE film_id=? AND viewing_key=? AND rev=?',[to,fromRow.viewing_key,Number(toRow.rev)]]);
    viewingsDisplaced++;
   }
   statements.push(['DELETE FROM personal_viewing WHERE film_id=? AND viewing_key=? AND rev=?',[from,fromRow.viewing_key,Number(fromRow.rev)]]);
   statements.push([insertViewing,viewingParams(fromRow,to,resulting,at)]);
   viewingsMoved++;
  }else{
   statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) VALUES (?,?,?,?,?)',[reassignmentId,'viewing',fromRow.viewing_key,Number(toRow.rev),snapshot('displaced',fromRow,fromRow.viewing_key)]]);
   statements.push(['INSERT INTO personal_displaced (reassignment_id,item_kind,item_key,film_id,row_json) VALUES (?,?,?,?,?)',[reassignmentId,'viewing',fromRow.viewing_key,from,JSON.stringify(fromRow)]]);
   statements.push(['DELETE FROM personal_viewing WHERE film_id=? AND viewing_key=? AND rev=?',[from,fromRow.viewing_key,Number(fromRow.rev)]]);
   viewingsDisplaced++;
  }
 }
 // The set-based moves: the ledger item first, then the holder change the trigger checks it against.
 statements.push(["INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) SELECT ?,'history',event_id,NULL,NULL FROM personal_rating_history WHERE film_id=?",[reassignmentId,from]]);
 statements.push(['UPDATE personal_rating_history SET film_id=? WHERE film_id=?',[to,from]]);
 statements.push(["INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) SELECT ?,'lineage',legacy_key,NULL,NULL FROM personal_lineage WHERE film_id=?",[reassignmentId,from]]);
 statements.push(['UPDATE personal_lineage SET film_id=? WHERE film_id=?',[to,from]]);
 statements.push(["INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) SELECT ?,'source_observation',source_key||'|'||kind||'|'||observation_id,NULL,NULL FROM personal_source_observation WHERE film_id=? AND status IN ('attributed','duplicate')",[reassignmentId,from]]);
 statements.push(["UPDATE personal_source_observation SET film_id=? WHERE film_id=? AND status IN ('attributed','duplicate')",[to,from]]);
 statements.push([COMPAT_BUMP_SQL,[]]);
 try{await run(db,statements);}catch(error){throw mapped(error,reassignmentId);}
 return {outcome:'merged',reassignmentId,...counts,viewingsMoved,viewingsDisplaced,history:sides.history,lineage:sides.lineage,observations:sides.observations};
}

function mapped(error,reassignmentId){
 const text=message(error);
 if(/UNIQUE constraint failed: personal_reassignment\.reassignment_id/i.test(text))return refuse('reassignment_exists',reassignmentId,error);
 if(/CHECK constraint failed/i.test(text))return refuse('write_contention',undefined,error);
 if(/FOREIGN KEY constraint failed/i.test(text))return refuse('film_unknown',undefined,error);
 const named=/\b(personal_floor_without_fact|personal_history_provenance_immutable|personal_history_holder_needs_ledger|personal_history_append_only|personal_viewing_holder_needs_ledger)\b/.exec(text);
 if(named)return refuse(named[1],undefined,error);
 return refuse('personal_unavailable','write',error);
}

export async function splitPersonalRows(env,{reassignmentId,reverses,stage='A',now=nowIso}){
 identity(reassignmentId);identity(reverses);
 const db=handle(env);
 let merge,items,displaced,sides,observationKeys=[];
 try{
  const head=await db.batch([
   db.prepare("SELECT reassignment_id,from_film_id,to_film_id,state,kind FROM personal_reassignment WHERE reassignment_id=?").bind(reverses),
   db.prepare('SELECT item_kind,item_key,moved_rev,snapshot_json FROM personal_reassignment_item WHERE reassignment_id=?').bind(reverses),
   db.prepare('SELECT item_kind,item_key,film_id,row_json FROM personal_displaced WHERE reassignment_id=?').bind(reverses),
   // the identity evidence of the attributed observations the merge moved: their own `source_key` column, found through the ledger's item key (no parsing of the delimited key)
   db.prepare("SELECT DISTINCT source_key FROM personal_source_observation WHERE source_key||'|'||kind||'|'||observation_id IN (SELECT item_key FROM personal_reassignment_item WHERE reassignment_id=? AND item_kind='source_observation')").bind(reverses)]);
  merge=head[0].results?.[0]??null;items=head[1].results||[];displaced=head[2].results||[];observationKeys=(head[3].results||[]).map(row=>row.source_key);
  if(merge)sides=await readSides(db,merge.to_film_id,merge.from_film_id,stage);
 }catch(error){throw refuse('personal_unavailable','read',error);}
 if(!merge||merge.kind!=='merge')throw refuse('reassignment_unknown',reverses);
 if(merge.state!=='applied')throw refuse('reassignment_reversed',reverses);
 const from=merge.from_film_id,to=merge.to_film_id;     // the merge moved rows from -> to; the split moves them back
 const marker=markerState(sides.marker);
 if(!marker.open)throw refuse(marker.reason,marker.detail);
 const at=now();
 // The identity evidence of the moved Film: its lineage keys, the source keys of the rows it held and the source keys of the attributed observations the merge moved.
 const keys=new Set(items.filter(item=>item.item_kind==='lineage').map(item=>sourceKeyOfLineage(item.item_key)));
 for(const key of observationKeys)keys.add(key);
 for(const item of items)if(item.item_kind==='fact'||item.item_kind==='floor')keys.add(JSON.parse(item.snapshot_json).row.source_key);
 for(const item of items)if(item.item_kind==='viewing'&&item.snapshot_json){const row=JSON.parse(item.snapshot_json).row;if(row)for(const key of viewingIdentityKeys(row))keys.add(key);}
 const itemOf=(table,kind)=>items.find(item=>item.item_kind===table&&item.item_key===kind)??null;
 const infoOf=item=>item?JSON.parse(item.snapshot_json):null;
 const tables={fact:sides.facts,floor:sides.floors};
 const isUnchanged=(table,kind)=>{
  const item=itemOf(table,kind),current=rowAt(tables[table],to,kind);
  if(!item||!current)return false;
  return table==='fact'?Number(current.rev)===Number(item.moved_rev)&&current.observation_id===infoOf(item).after:current.observation_id===infoOf(item).after;
 };
 // Decide everything BEFORE writing anything; one needs_owner refuses the whole split. Ownership is checked for EVERY current survivor row of every kind (also a kind the merge did not move): a row the merge left
 // does not explain, whose source identity is the moved Film's, is not guessed.
 for(const table of ['fact','floor'])for(const kind of KINDS){
  const current=rowAt(tables[table],to,kind);
  if(current&&!isUnchanged(table,kind)&&keys.has(current.source_key))throw refuse('needs_owner',table+':'+kind);
  if(itemOf(table,kind)&&rowAt(tables[table],from,kind))throw refuse('needs_owner','occupied:'+table+':'+kind);
 }
 const kept=[];
 const final={fact:{},floor:{}};           // the survivor's rows after the split: null (none) or the row
 const replaced={};                         // a survivor fact replaced by the reconciliation (kept whole in `personal_displaced`)
 const survivorDisplaced=(table,kind)=>{const row=displaced.find(entry=>entry.item_kind===table&&entry.item_key===kind&&entry.film_id===to);return row?JSON.parse(row.row_json):null;};
 for(const table of ['fact','floor'])for(const kind of KINDS){
  const item=itemOf(table,kind),current=rowAt(tables[table],to,kind);
  if(item&&infoOf(item).mode==='moved'&&isUnchanged(table,kind))final[table][kind]=survivorDisplaced(table,kind);
  else final[table][kind]=current;
  if(item&&infoOf(item).mode==='moved'&&!isUnchanged(table,kind))kept.push(table+':'+kind);
 }
 // The fact and the floor of one key must agree on the survivor too: a floor that a post-merge write advanced (or that has no fact left once the moved fact went home) is MATERIALIZED into the fact, as the floor
 // publication does, with its history entry; the older fact is kept whole, never discarded.
 const reconcile={};
 for(const kind of KINDS){
  if(!itemOf('fact',kind)&&!itemOf('floor',kind))continue;
  const floor=final.floor[kind],fact=final.fact[kind];
  if(!floor)continue;
  const incoming=rowObservation(kind,floor);
  if(fact&&compareObservations(rowObservation(kind,fact),incoming)>=0)continue;
  const record={};
  if(fact)record[kind]=rowObservation(kind,fact);
  if(kind==='rating')record.ratingHistory=[];
  const result=applyObservation(record,kind,incoming,{floor:null});
  if(result.outcome!=='new'&&result.outcome!=='replaces')throw refuse('needs_owner','floor_conflict:'+kind);
  reconcile[kind]={entry:kind==='rating'?(record.ratingHistory[0]??null):null,before:fact,row:{film_id:to,kind,value:floor.value,observed_at:floor.observed_at,source:floor.source,source_ref:floor.source_ref??null,source_key:floor.source_key,ingested_at:null,observation_id:floor.observation_id,effective_on:null,rev:(fact?Number(fact.rev):0)+1}};
  final.fact[kind]=reconcile[kind].row;
 }
 // Viewings: an unchanged moved row goes home and the survivor's displaced row returns; a changed survivor row is a kept post-merge write and the moved row still returns home; a row now occupying
 // the moved Film's key is not guessed.
 const viewingItems=items.filter(item=>item.item_kind==='viewing');
 // Ownership, exactly as for facts: EVERY current survivor viewing is checked, also a key the merge never moved.
 // A row changed since the merge (rev past the ledger's moved_rev: the resulting rev for a moved entry, the
 // survivor's own rev for a displaced one) whose own identity evidence belongs to the moved Film is a post-merge
 // write that is not guessed: the whole split refuses `needs_owner` before anything is written, never two
 // copies of one viewing. A changed row with genuinely survivor-owned identity falls through to the kept path.
 for(const row of (sides.viewings||[]).filter(entry=>entry.film_id===to)){
  const item=viewingItems.find(entry=>entry.item_key===row.viewing_key);
  const untouched=item&&Number(row.rev)===Number(item.moved_rev);
  if(!untouched&&[...viewingIdentityKeys(row)].some(key=>keys.has(key)))throw refuse('needs_owner','viewing:'+row.viewing_key);
 }
 const viewingDisplaced=key=>{const row=displaced.find(entry=>entry.item_kind==='viewing'&&entry.item_key===key&&entry.film_id===to);return row?JSON.parse(row.row_json):null;};
 const viewingPlans=[];
 for(const item of viewingItems){
  if(viewingAt(sides.viewings,from,item.item_key))throw refuse('needs_owner','occupied:viewing:'+item.item_key);
  const info=infoOf(item),current=viewingAt(sides.viewings,to,item.item_key);
  const unchanged=info?.mode==='moved'&&current&&Number(current.rev)===Number(item.moved_rev);
  if(info?.mode==='moved'&&current&&!unchanged)kept.push('viewing:'+item.item_key);
  viewingPlans.push({item,info,current,target:unchanged?viewingDisplaced(item.item_key):current});
 }
 const statements=[...guard(stage,marker,to,from,sides)];
 statements.push(['INSERT INTO personal_reassignment (reassignment_id,kind,from_film_id,to_film_id,reverses,state,created_at) VALUES (?,?,?,?,?,?,?)',[reassignmentId,'split',to,from,reverses,'applied',at]]);
 const ledger=(table,kind)=>statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) VALUES (?,?,?,NULL,NULL)',[reassignmentId,table,kind]]);
 // Facts before floors: the schema refuses a floor without the fact of its key.
 for(const table of ['fact','floor'])for(const kind of KINDS){
  const item=itemOf(table,kind),current=rowAt(tables[table],to,kind),target=final[table][kind];
  if(item)ledger(table,kind);
  if(current!==target){
   if(current)statements.push(table==='fact'?['DELETE FROM personal_fact WHERE film_id=? AND kind=? AND rev=?',[to,kind,Number(current.rev)]]:['DELETE FROM personal_floor WHERE film_id=? AND kind=?',[to,kind]]);
   if(target){
    if(table==='fact')statements.push([insertFact,factParams(target,to,Number(target.rev),at)]);
    else statements.push([insertFloor,floorParams(target,to,at)]);
   }
  }
  if(table==='fact'&&reconcile[kind]){
   if(reconcile[kind].before)statements.push(['INSERT INTO personal_displaced (reassignment_id,item_kind,item_key,film_id,row_json) VALUES (?,?,?,?,?)',[reassignmentId,'fact',kind,to,JSON.stringify(reconcile[kind].before)]]);
   if(reconcile[kind].entry)statements.push(historyStatement(to,reconcile[kind].entry,at));
  }
  if(item){
   const row=infoOf(item).row;
   statements.push(table==='fact'?[insertFact,factParams(row,from,Number(row.rev),at)]:[insertFloor,floorParams(row,from,at)]);
  }
 }
 for(const plan of viewingPlans){
  statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) VALUES (?,?,?,NULL,NULL)',[reassignmentId,'viewing',plan.item.item_key]]);
  if(plan.current&&plan.current!==plan.target){
   statements.push(['DELETE FROM personal_viewing WHERE film_id=? AND viewing_key=? AND rev=?',[to,plan.item.item_key,Number(plan.current.rev)]]);
   if(plan.target)statements.push([insertViewing,viewingParams(plan.target,to,Number(plan.target.rev),at)]);
  }
  statements.push([insertViewing,viewingParams(plan.info.row,from,Number(plan.info.row.rev),at)]);
 }
 // history, lineage and source observations of the ledger go back to their original holder (the schema trigger checks each against the split's ledger)
 for(const [itemKind,table,keyExpr,column] of [['history','personal_rating_history','event_id','film_id'],['lineage','personal_lineage','legacy_key','film_id'],['source_observation','personal_source_observation',"source_key||'|'||kind||'|'||observation_id",'film_id']]){
  statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) SELECT ?,?,item_key,NULL,NULL FROM personal_reassignment_item WHERE reassignment_id=? AND item_kind=?',[reassignmentId,itemKind,reverses,itemKind]]);
  statements.push(['UPDATE '+table+' SET '+column+'=? WHERE '+column+'=? AND '+keyExpr+' IN (SELECT item_key FROM personal_reassignment_item WHERE reassignment_id=? AND item_kind=?)',[from,to,reverses,itemKind]]);
 }
 statements.push(["UPDATE personal_reassignment SET state='reversed' WHERE reassignment_id=? AND state='applied'",[reverses]]);
 statements.push([COMPAT_BUMP_SQL,[]]);
 try{await run(db,statements);}catch(error){throw mapped(error,reassignmentId);}
 return {outcome:'split',reassignmentId,reverses,keptPostMergeWrites:kept,reconciled:Object.keys(reconcile)};
}
