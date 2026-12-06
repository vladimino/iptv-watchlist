// AIR-836 (ADR 0246 decision 11, node I1). The audited ownership change of Personal rows when the Film domain merges two Films or splits them again. OFFLINE and INERT, like src/personal-facts.js: nothing imports it,
// the schema is the staged personal-facts-relational.sql. Personal NEVER decides that two Films are one; it follows the Film domain's decision and keeps the change reversible and lossless.
//
//  merge (from -> to): every Personal row of `from` moves to `to`, in ONE guarded batch, with a ledger. Provenance is immutable: the history `event_id` and `origin_film_id` never change, only the holder
//   `film_id`, and only together with a ledger item (the schema trigger enforces it). Where both Films hold a fact (or a floor) of one kind, the retained comparator picks the winner; the loser is kept whole
//   in `personal_displaced`, never discarded. Every moved fact records the `rev` it has at `to` after the move.
//  split (reverses a merge): restores exactly the ledger's items and RESPECTS post-merge writes. A fact the surviving Film wrote after the merge is kept. A post-merge write whose source identity belongs to the moved
//   Film is not guessed: the whole split is refused with `needs_owner` and nothing changes.
import {compareObservations,rowObservation,markerState,STAGE_OPEN_SQL,KINDS,PersonalFactsError} from './personal-facts.js';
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
const insertFact='INSERT INTO personal_fact ('+FACT_COLUMNS+') VALUES (?,?,?,?,?,?,?,?,?,?,?,?)';
const insertFloor='INSERT INTO personal_floor ('+FLOOR_COLUMNS+') VALUES (?,?,?,?,?,?,?,?,?)';
const factParams=(row,filmId,rev,at)=>[filmId,row.kind,row.value,row.observed_at,row.source,row.source_ref??null,row.source_key,row.ingested_at??null,row.observation_id,row.effective_on??null,rev,at];
const floorParams=(row,filmId,at)=>[filmId,row.kind,row.value,row.observed_at,row.source,row.source_ref??null,row.source_key,row.observation_id,at];
const snapshot=(mode,row,after)=>JSON.stringify({mode,row,after});
const checkFilms=(from,to)=>{if(!FILM_ID.test(String(from))||!FILM_ID.test(String(to))||from===to)throw refuse('invalid_film_id');};
const identity=value=>{if(typeof value!=='string'||!value.length||value.length>200)throw refuse('invalid_reassignment_id');};

// The source keys a Film's own history of identity names: the `source_key` of the facts it holds and the lineage keys it holds, in the `letterboxd:<lid>` / `tmdb:<n>` form the observations use.
const sourceKeyOfLineage=key=>key.startsWith('lb-')?'letterboxd:'+key.slice(3):key.startsWith('tmdb-')?'tmdb:'+key.slice(5):key;

async function readSides(db,from,to,stage){
 const out=await db.batch([
  db.prepare('SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?').bind(stage),
  db.prepare('SELECT '+FACT_COLUMNS+' FROM personal_fact WHERE film_id IN (?,?)').bind(from,to),
  db.prepare('SELECT '+FLOOR_COLUMNS+' FROM personal_floor WHERE film_id IN (?,?)').bind(from,to),
  db.prepare('SELECT COUNT(*) AS n FROM personal_rating_history WHERE film_id=?').bind(from),
  db.prepare('SELECT COUNT(*) AS n FROM personal_lineage WHERE film_id=?').bind(from),
  db.prepare("SELECT COUNT(*) AS n FROM personal_source_observation WHERE film_id=? AND status IN ('attributed','duplicate')").bind(from)]);
 return {marker:out[0].results?.[0]??null,facts:out[1].results||[],floors:out[2].results||[],history:Number(out[3].results?.[0]?.n),lineage:Number(out[4].results?.[0]?.n),observations:Number(out[5].results?.[0]?.n)};
}
const rowAt=(rows,film,kind)=>rows.find(row=>row.film_id===film&&row.kind===kind)??null;
const sumRev=rows=>rows.reduce((total,row)=>total+Number(row.rev),0);

// The guard of both operations: the stage is open at its flip generation and the rows read are exactly the rows that are there (counts and the revision sum of the facts of both Films).
function guard(stage,marker,from,to,sides){
 return ['UPDATE personal_guard SET ok=CASE WHEN '+STAGE_OPEN_SQL
  +' AND (SELECT COUNT(*) FROM personal_fact WHERE film_id IN (?,?))=? AND (SELECT COALESCE(SUM(rev),0) FROM personal_fact WHERE film_id IN (?,?))=?'
  +' AND (SELECT COUNT(*) FROM personal_floor WHERE film_id IN (?,?))=?'
  +' AND (SELECT COUNT(*) FROM personal_rating_history WHERE film_id=?)=? AND (SELECT COUNT(*) FROM personal_lineage WHERE film_id=?)=?'
  +" AND (SELECT COUNT(*) FROM personal_source_observation WHERE film_id=? AND status IN ('attributed','duplicate'))=? THEN 1 ELSE 0 END WHERE id=1",
  [stage,marker.generation,from,to,sides.facts.length,from,to,sumRev(sides.facts),from,to,sides.floors.length,from,sides.history,from,sides.lineage,from,sides.observations]];
}

export async function mergePersonalRows(env,{reassignmentId,fromFilmId,toFilmId,stage='A',now=nowIso}){
 identity(reassignmentId);checkFilms(fromFilmId,toFilmId);
 const db=handle(env),from=fromFilmId,to=toFilmId;
 let sides;
 try{sides=await readSides(db,from,to,stage);}catch(error){throw refuse('personal_unavailable','read',error);}
 const marker=markerState(sides.marker);
 if(!marker.open)throw refuse(marker.reason,marker.detail);
 const at=now();
 const statements=[guard(stage,marker,from,to,sides),['INSERT INTO personal_reassignment (reassignment_id,kind,from_film_id,to_film_id,reverses,state,created_at) VALUES (?,?,?,?,NULL,?,?)',[reassignmentId,'merge',from,to,'applied',at]]];
 const counts={moved:0,displaced:0};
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
 // The set-based moves: the ledger item first, then the holder change the trigger checks it against.
 statements.push(["INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) SELECT ?,'history',event_id,NULL,NULL FROM personal_rating_history WHERE film_id=?",[reassignmentId,from]]);
 statements.push(['UPDATE personal_rating_history SET film_id=? WHERE film_id=?',[to,from]]);
 statements.push(["INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) SELECT ?,'lineage',legacy_key,NULL,NULL FROM personal_lineage WHERE film_id=?",[reassignmentId,from]]);
 statements.push(['UPDATE personal_lineage SET film_id=? WHERE film_id=?',[to,from]]);
 statements.push(["INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) SELECT ?,'source_observation',source_key||'|'||kind||'|'||observation_id,NULL,NULL FROM personal_source_observation WHERE film_id=? AND status IN ('attributed','duplicate')",[reassignmentId,from]]);
 statements.push(["UPDATE personal_source_observation SET film_id=? WHERE film_id=? AND status IN ('attributed','duplicate')",[to,from]]);
 statements.push([COMPAT_BUMP_SQL,[]]);
 try{await run(db,statements);}catch(error){throw mapped(error,reassignmentId);}
 return {outcome:'merged',reassignmentId,...counts,history:sides.history,lineage:sides.lineage,observations:sides.observations};
}

function mapped(error,reassignmentId){
 const text=message(error);
 if(/UNIQUE constraint failed: personal_reassignment\.reassignment_id/i.test(text))return refuse('reassignment_exists',reassignmentId,error);
 if(/CHECK constraint failed/i.test(text))return refuse('write_contention',undefined,error);
 if(/FOREIGN KEY constraint failed/i.test(text))return refuse('film_unknown',undefined,error);
 const named=/\b(personal_floor_without_fact|personal_history_provenance_immutable|personal_history_holder_needs_ledger|personal_history_append_only)\b/.exec(text);
 if(named)return refuse(named[1],undefined,error);
 return refuse('personal_unavailable','write',error);
}

export async function splitPersonalRows(env,{reassignmentId,reverses,stage='A',now=nowIso}){
 identity(reassignmentId);identity(reverses);
 const db=handle(env);
 let merge,items,displaced,sides,lineageRows;
 try{
  const head=await db.batch([
   db.prepare("SELECT reassignment_id,from_film_id,to_film_id,state,kind FROM personal_reassignment WHERE reassignment_id=?").bind(reverses),
   db.prepare('SELECT item_kind,item_key,moved_rev,snapshot_json FROM personal_reassignment_item WHERE reassignment_id=?').bind(reverses),
   db.prepare('SELECT item_kind,item_key,film_id,row_json FROM personal_displaced WHERE reassignment_id=?').bind(reverses)]);
  merge=head[0].results?.[0]??null;items=head[1].results||[];displaced=head[2].results||[];
  if(merge)sides=await readSides(db,merge.to_film_id,merge.from_film_id,stage);
  if(merge)lineageRows=items.filter(item=>item.item_kind==='lineage').map(item=>item.item_key);
 }catch(error){throw refuse('personal_unavailable','read',error);}
 if(!merge||merge.kind!=='merge')throw refuse('reassignment_unknown',reverses);
 if(merge.state!=='applied')throw refuse('reassignment_reversed',reverses);
 const from=merge.from_film_id,to=merge.to_film_id;     // the merge moved rows from -> to; the split moves them back
 const marker=markerState(sides.marker);
 if(!marker.open)throw refuse(marker.reason,marker.detail);
 const at=now();
 const keys=new Set((lineageRows||[]).map(sourceKeyOfLineage));
 for(const item of items)if(item.item_kind==='fact'||item.item_kind==='floor')keys.add(JSON.parse(item.snapshot_json).row.source_key);
 const statements=[];
 const kept=[];
 // Decide every fact and floor BEFORE writing anything: one needs_owner refuses the whole split.
 const decisions=[];
 // Facts before floors: the schema refuses a floor without the fact of its key.
 for(const item of items.filter(entry=>entry.item_kind==='fact'||entry.item_kind==='floor').sort((a,b)=>a.item_kind<b.item_kind?-1:a.item_kind>b.item_kind?1:a.item_key<b.item_key?-1:1)){
  const kind=item.item_key,info=JSON.parse(item.snapshot_json);
  const table=item.item_kind==='fact'?sides.facts:sides.floors;
  const current=rowAt(table,to,kind);          // the survivor's row right now (`sides` was read with the merge target first)
  decisions.push({item,kind,info,current});
 }
 for(const decision of decisions){
  const {item,kind,info,current}=decision;
  const unchanged=current&&(item.item_kind==='fact'?Number(current.rev)===Number(item.moved_rev)&&current.observation_id===info.after:current.observation_id===info.after);
  decision.unchanged=!!unchanged;
  if(current&&!unchanged&&keys.has(current.source_key))throw refuse('needs_owner',item.item_kind+':'+kind);
 }
 // The ledger of the split: merge.to -> merge.from.
 statements.push(guard(stage,marker,to,from,sides));
 statements.push(['INSERT INTO personal_reassignment (reassignment_id,kind,from_film_id,to_film_id,reverses,state,created_at) VALUES (?,?,?,?,?,?,?)',[reassignmentId,'split',to,from,reverses,'applied',at]]);
 for(const {item,kind,info,current,unchanged} of decisions){
  const survivorDisplaced=displaced.find(row=>row.item_kind===item.item_kind&&row.item_key===kind&&row.film_id===to);
  const restore=item.item_kind==='fact'?[insertFact,factParams(info.row,from,Number(info.row.rev),at)]:[insertFloor,floorParams(info.row,from,at)];
  statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) VALUES (?,?,?,NULL,NULL)',[reassignmentId,item.item_kind,kind]]);
  if(info.mode==='moved'&&unchanged){
   // the moved row is still exactly what the merge left: it goes home, and the survivor's displaced row (if any) returns
   if(current)statements.push(item.item_kind==='fact'?['DELETE FROM personal_fact WHERE film_id=? AND kind=? AND rev=?',[to,kind,Number(current.rev)]]:['DELETE FROM personal_floor WHERE film_id=? AND kind=?',[to,kind]]);
   if(survivorDisplaced){
    const row=JSON.parse(survivorDisplaced.row_json);
    statements.push(item.item_kind==='fact'?[insertFact,factParams(row,to,Number(row.rev),at)]:[insertFloor,floorParams(row,to,at)]);
   }
  }
  // a post-merge write of the survivor is kept as it is; the other Film's own row returns in every case
  statements.push(restore);
  if(!unchanged&&info.mode==='moved')kept.push(item.item_kind+':'+kind);
 }
 // history, lineage and source observations of the ledger go back to their original holder (the schema trigger checks each against the split's ledger)
 for(const [itemKind,table,keyExpr,column] of [['history','personal_rating_history','event_id','film_id'],['lineage','personal_lineage','legacy_key','film_id'],['source_observation','personal_source_observation',"source_key||'|'||kind||'|'||observation_id",'film_id']]){
  statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) SELECT ?,?,item_key,NULL,NULL FROM personal_reassignment_item WHERE reassignment_id=? AND item_kind=?',[reassignmentId,itemKind,reverses,itemKind]]);
  statements.push(['UPDATE '+table+' SET '+column+'=? WHERE '+column+'=? AND '+keyExpr+' IN (SELECT item_key FROM personal_reassignment_item WHERE reassignment_id=? AND item_kind=?)',[from,to,reverses,itemKind]]);
 }
 statements.push(["UPDATE personal_reassignment SET state='reversed' WHERE reassignment_id=? AND state='applied'",[reverses]]);
 statements.push([COMPAT_BUMP_SQL,[]]);
 try{await run(db,statements);}catch(error){throw mapped(error,reassignmentId);}
 return {outcome:'split',reassignmentId,reverses,keptPostMergeWrites:kept};
}
