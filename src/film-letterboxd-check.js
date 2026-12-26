// AIR-1121, ADR 0300 (amends ADR 0255 Amendment 1): the owner's «Это не тот фильм». One press checks ONE Film against ONE Letterboxd film page (the Film's own boxd.it code). When the page names another
// TMDB title, the code's claim and the Personal rows that came from that code move to the right Film in ONE D1 batch, and «Вернуть как было» is the same move back. Nothing runs without the press:
// no background or bulk check. A read writes nothing.
//
// What moves: the Letterboxd claim of the code; facts, scan floors, rating history, Diary viewings, lineage and attributed source observations that came from that code. What never moves: the owner's
// own marks and anything read through a TMDB id. The move is recorded in the Personal reassignment ledger (migration 0073, ADR 0246 decision 11); no schema is added.
import {removedFilmIds} from './film-removal.js';
import {database,failed,many,one,readAuthority} from './film-person-authority.js';
import {STAGE_OPEN_SQL,markerState,compareObservations,rowObservation,KINDS} from './personal-facts.js';
import {letterboxdClaimMoveStatements} from './canonical-mutations.js';
import {displayTitles} from './canonical-read-model.js';
import {classifyRatedArchiveCheck} from './letterboxd-rated-archive-unified.js';
import {pageEvidence} from './letterboxd-identity.js';
import {pageTmdbObservation} from './domain/letterboxd-rated-admission.js';
import {TMDB_DIARY_PROOF_KIND,admitUnified,tmdbDiaryProofDigest} from './film-admission-unified.js';

export const RECHECK_SOURCE='owner_film_check';
const FILM_ID=/^film:[^\s]{1,190}$/;
const LEDGER_PREFIX='film-check:';
const FACT_COLUMNS='film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at';
const FLOOR_COLUMNS='film_id,kind,value,observed_at,source,source_ref,source_key,observation_id,updated_at';
const VIEWING_COLUMNS='film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,rating_at_entry,ratings_at_entry_json,rewatch,rewatch_rows,rewatch_unknown_rows,identity_lid,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at';
const marks=list=>list.split(',').map(()=>'?').join(',');
const INSERT={fact:'INSERT INTO personal_fact ('+FACT_COLUMNS+') VALUES ('+marks(FACT_COLUMNS)+')',floor:'INSERT INTO personal_floor ('+FLOOR_COLUMNS+') VALUES ('+marks(FLOOR_COLUMNS)+')',viewing:'INSERT INTO personal_viewing ('+VIEWING_COLUMNS+') VALUES ('+marks(VIEWING_COLUMNS)+')'};
const params=(columns,row,changes)=>columns.split(',').map(column=>(Object.hasOwn(changes,column)?changes[column]:row[column])??null);
const OBSERVATION_KEY="source_key||'|'||kind||'|'||observation_id";
const parse=text=>{try{return JSON.parse(text);}catch{return null;}};

// ---- which rows came from the code ----
// A Film holds one Letterboxd id, so its export rows (keyed by the archive, not by the code) came through that code too.
const factOfCode=(row,lid)=>row.source!=='owner'&&(row.source_key==='letterboxd:'+lid||String(row.source_key).startsWith('letterboxd_export:'));
const viewingCodes=row=>{
 const out=new Set();
 if(row.identity_lid)out.add(row.identity_lid);
 for(const alias of parse(row.aliases_json)||[])if(alias?.type==='letterboxd_lid'&&alias.value)out.add(String(alias.value));
 const day=/^day:lid:([^|]+)\|/.exec(row.viewing_key||'');
 if(day)out.add(day[1]);
 return out;
};

// ---- the Film's claims ----
async function claimsOf(db,filmId){
 return many(db,"SELECT scheme,value,trusted,conflicting,provenance_json FROM film_external_id WHERE film_id=? AND scheme IN ('letterboxd','tmdb','tmdb_tv')",[filmId]);
}
function subjectOf(rows){
 const trusted=scheme=>rows.filter(row=>row.scheme===scheme&&Number(row.trusted)===1&&Number(row.conflicting)===0);
 const lids=rows.filter(row=>row.scheme==='letterboxd'),movie=trusted('tmdb'),tv=trusted('tmdb_tv');
 if(lids.length!==1||trusted('letterboxd').length!==1||movie.length+tv.length!==1)return null;
 return {claim:lids[0],lid:String(lids[0].value),scheme:movie.length?'tmdb':'tmdb_tv',tmdb:String((movie[0]||tv[0]).value)};
}
// The code this Film's card gave away and has not taken back.
const MOVED_SQL="SELECT film_id,value,trusted,conflicting,provenance_json FROM film_external_id WHERE scheme='letterboxd' AND trusted=1 AND conflicting=0 AND json_extract(provenance_json,'$.source')=? AND json_extract(provenance_json,'$.recheck.from')=? ORDER BY json_extract(provenance_json,'$.recheck.at') DESC LIMIT 1";

// `named` is the year the Letterboxd page named: it stands in for a Film admitted a moment ago, which has no metadata yet. Two Films can share a title.
async function filmLabel(env,db,filmId,named=null){
 const row=await one(db,'SELECT original_title,(SELECT year FROM film_metadata WHERE film_id=film.id) AS year FROM film WHERE id=?',[filmId]);
 let title=null;
 try{title=(await displayTitles(env,[filmId])).titles.get(filmId)?.value??null;}catch{/* the original title is shown when the title read cannot answer */}
 return {filmId,title:title||row?.original_title||'без названия',year:row?.year??named};
}
// The read of the card. No write, no upstream call.
export async function readLetterboxdCheck(env,filmId){
 if(!FILM_ID.test(String(filmId)))throw failed('film_person_invalid');
 const db=database(env);
 // ADR 0311: nothing is offered or moved on a removed Film.
 if((await removedFilmIds(env,[filmId])).has(filmId))return {state:'none'};
 const moved=await one(db,MOVED_SQL,[RECHECK_SOURCE,filmId]);
 if(moved&&!(await one(db,"SELECT 1 AS x FROM film_external_id WHERE film_id=? AND scheme='letterboxd'",[filmId]))){
  const recheck=parse(moved.provenance_json)?.recheck;
  return {state:'moved',lid:String(moved.value),to:await filmLabel(env,db,moved.film_id,recheck?.year??null),moved:recheck?.marks??null};
 }
 const subject=subjectOf(await claimsOf(db,filmId));
 return subject?{state:'available',lid:subject.lid}:{state:'none'};
}

// ---- the move of the Personal rows ----
async function readSide(db,filmId){
 const [facts,floors,history,viewings,lineage,observations]=await Promise.all([
  many(db,'SELECT '+FACT_COLUMNS+' FROM personal_fact WHERE film_id=?',[filmId]),
  many(db,'SELECT '+FLOOR_COLUMNS+' FROM personal_floor WHERE film_id=?',[filmId]),
  many(db,'SELECT event_id,source,observation_id,recorded_at FROM personal_rating_history WHERE film_id=?',[filmId]),
  many(db,'SELECT '+VIEWING_COLUMNS+' FROM personal_viewing WHERE film_id=?',[filmId]),
  many(db,'SELECT legacy_key FROM personal_lineage WHERE film_id=?',[filmId]),
  many(db,'SELECT '+OBSERVATION_KEY+" AS item_key,source_key FROM personal_source_observation WHERE film_id=? AND status IN ('attributed','duplicate')",[filmId])]);
 return {filmId,facts,floors,history,viewings,lineage,observations};
}
const ofKind=(rows,kind)=>rows.find(row=>row.kind===kind)??null;
const newest=(kind,list)=>list.filter(Boolean).reduce((best,row)=>!best||compareObservations(rowObservation(kind,row),rowObservation(kind,best))>0?row:best,null);
const mostViewed=list=>list.filter(Boolean).reduce((best,row)=>!best||Number(row.viewings)>Number(best.viewings)?row:best,null);

// The guard of one move: Stage A is open at its flip generation and both Films still hold exactly what was read. It is chunked because D1 binds at most 100 values in one statement.
function guardStatements(marker,sides){
 const items=[];
 for(const side of sides){
  for(const kind of KINDS){
   const fact=ofKind(side.facts,kind),floor=ofKind(side.floors,kind);
   items.push(fact?['(SELECT COUNT(*) FROM personal_fact WHERE film_id=? AND kind=? AND rev=? AND observation_id=?)=1',[side.filmId,kind,Number(fact.rev),fact.observation_id]]:['NOT EXISTS (SELECT 1 FROM personal_fact WHERE film_id=? AND kind=?)',[side.filmId,kind]]);
   items.push(floor?['(SELECT COUNT(*) FROM personal_floor WHERE film_id=? AND kind=? AND observation_id=?)=1',[side.filmId,kind,floor.observation_id]]:['NOT EXISTS (SELECT 1 FROM personal_floor WHERE film_id=? AND kind=?)',[side.filmId,kind]]);
  }
  items.push(['(SELECT COUNT(*) FROM personal_rating_history WHERE film_id=?)=?',[side.filmId,side.history.length]]);
  items.push(['(SELECT COUNT(*) FROM personal_lineage WHERE film_id=?)=?',[side.filmId,side.lineage.length]]);
  items.push(["(SELECT COUNT(*) FROM personal_source_observation WHERE film_id=? AND status IN ('attributed','duplicate'))=?",[side.filmId,side.observations.length]]);
  items.push(['(SELECT COUNT(*) FROM personal_viewing WHERE film_id=?)=?',[side.filmId,side.viewings.length]]);
  for(const row of side.viewings)items.push(['(SELECT COUNT(*) FROM personal_viewing WHERE film_id=? AND viewing_key=? AND rev=?)=1',[side.filmId,row.viewing_key,Number(row.rev)]]);
 }
 const out=[];let clauses=[],values=[];
 const flush=()=>{if(clauses.length){out.push(['UPDATE personal_guard SET ok=CASE WHEN '+STAGE_OPEN_SQL+' AND '+clauses.join(' AND ')+' THEN 1 ELSE 0 END WHERE id=1',['A',marker.generation,...values]]);clauses=[];values=[];}};
 for(const [clause,own] of items){if(values.length+own.length>90)flush();clauses.push(clause);values.push(...own);}
 flush();
 return out;
}

// The statements that move the rows of code `lid` from Film `from` to Film `to`. `undo` is the applied ledger entry being reversed: its rows go back with what was written under the code since, and every row the
// first move set aside returns to the Film it was taken from. Where both Films end up with a fact of one kind, the newer observation stays and the other is kept whole in `personal_displaced`.
async function personalMove(db,{from,to,lid,reassignmentId,undo,at}){
 const marker=markerState(await one(db,"SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage='A'"));
 if(!marker.open)throw failed('film_person_not_open');
 const [source,target]=[await readSide(db,from),await readSide(db,to)];
 const ledger=undo?await many(db,'SELECT item_kind,item_key FROM personal_reassignment_item WHERE reassignment_id=?',[undo]):[];
 const aside=undo?(await many(db,'SELECT item_kind,film_id,row_json FROM personal_displaced WHERE reassignment_id=?',[undo])).map(item=>({kind:item.item_kind,filmId:item.film_id,row:parse(item.row_json)})).filter(item=>item.row):[];
 const inLedger=(kind,key)=>ledger.some(item=>item.item_kind===kind&&item.item_key===key);
 const selected=(table,row)=>undo?row.source!=='owner'&&(row.source_key==='letterboxd:'+lid||inLedger(table,row.kind)&&factOfCode(row,lid)):factOfCode(row,lid);
 const movedAt=undo?(await one(db,'SELECT created_at FROM personal_reassignment WHERE reassignment_id=?',[undo]))?.created_at:null;
 // What arrived, for the card: `kept` is the right Film's own newer rating that stayed, `replaced` its older one that was set aside.
 const moved={rating:null,watched:false,viewings:0,kept:null,replaced:null};
 const statements=[...guardStatements(marker,[source,target]),
  ['INSERT INTO personal_reassignment (reassignment_id,kind,from_film_id,to_film_id,reverses,state,created_at) VALUES (?,?,?,?,?,?,?)',[reassignmentId,undo?'split':'merge',from,to,undo??null,'applied',at]]];
 const item=(kind,key)=>statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) VALUES (?,?,?,NULL,NULL)',[reassignmentId,kind,key]]);
 const setAside=(kind,key,filmId,row)=>statements.push(['INSERT OR IGNORE INTO personal_displaced (reassignment_id,item_kind,item_key,film_id,row_json) VALUES (?,?,?,?,?)',[reassignmentId,kind,key,filmId,JSON.stringify(row)]]);

 const final={fact:{},floor:{}};
 for(const table of ['fact','floor'])for(const kind of KINDS){
  const rows=table==='fact'?'facts':'floors';
  const own=ofKind(source[rows],kind),held=ofKind(target[rows],kind);
  const going=own&&selected(table,own)?own:null;
  const back=film=>aside.find(entry=>entry.kind===table&&entry.filmId===film&&entry.row.kind===kind)?.row??null;
  const toRow=newest(kind,[held,going&&{...going,film_id:to},back(to)]);
  const fromRow=newest(kind,[going?null:own,back(from)]);
  final[table][kind]={own,held,fromRow,toRow};
  if(going){
   // The ledger names a mark only when it really arrived: «Вернуть как было» never takes the right Film's own one.
   if(!held||toRow.observation_id!==held.observation_id)item(table,kind);
   if(table==='fact'){
    if(kind==='watched')moved.watched=Number(going.value)===1;
    else{
     moved.rating=going.value==null?null:Number(going.value);
     if(held&&held.value!=null&&Number(held.value)!==moved.rating)moved[toRow.observation_id===held.observation_id?'kept':'replaced']=Number(held.value);
    }
   }
   // Both Films held this mark: the one that did not stay is kept for «Вернуть как было», under the Film it belonged to. The right Film's own one is kept also when it stays:
   // a later read under the code may write over it before the undo.
   if(held)if(toRow.observation_id===held.observation_id){setAside(table,kind,from,going);setAside(table,kind+':held',to,held);}else setAside(table,kind,to,held);
  }
 }
 // The schema refuses a floor without the fact of its key: a Film left with a floor only takes that floor as its fact.
 for(const kind of KINDS)for(const [side,floorSide] of [['fromRow','fromRow'],['toRow','toRow']]){
  const floor=final.floor[kind][floorSide];
  if(floor&&!final.fact[kind][side])final.fact[kind][side]={...floor,ingested_at:null,effective_on:null,rev:1};
 }
 for(const table of ['floor','fact'])for(const kind of KINDS){
  const {own,held,fromRow,toRow}=final[table][kind];
  for(const [film,before,after] of [[from,own,fromRow],[to,held,toRow]]){
   if(before&&after&&before.observation_id===after.observation_id)continue;
   if(before)statements.push(['DELETE FROM personal_'+table+' WHERE film_id=? AND kind=?',[film,kind]]);
  }
 }
 for(const table of ['fact','floor'])for(const kind of KINDS){
  const {own,held,fromRow,toRow}=final[table][kind];
  for(const [film,before,after] of [[from,own,fromRow],[to,held,toRow]]){
   if(!after||before&&before.observation_id===after.observation_id)continue;
   const rev=Math.max(Number(own?.rev??0),Number(held?.rev??0),Number(after.rev??0))+1;
   statements.push([INSERT[table],params(table==='fact'?FACT_COLUMNS:FLOOR_COLUMNS,after,table==='fact'?{film_id:film,rev,updated_at:at}:{film_id:film,updated_at:at})]);
  }
 }

 // Diary viewings: the rows of the code move; on the same viewing the larger count stays, the holder wins a tie.
 const ofCode=row=>{const codes=viewingCodes(row);return undo?codes.has(lid)||inLedger('viewing',row.viewing_key):codes.has(lid)||!codes.size;};
 const viewingBack=(film,key)=>aside.find(entry=>entry.kind==='viewing'&&entry.filmId===film&&entry.row.viewing_key===key)?.row??null;
 const keys=new Set([...source.viewings.filter(ofCode).map(row=>row.viewing_key),...aside.filter(entry=>entry.kind==='viewing').map(entry=>entry.row.viewing_key)]);
 for(const key of keys){
  const own=source.viewings.find(row=>row.viewing_key===key)??null,held=target.viewings.find(row=>row.viewing_key===key)??null;
  const going=own&&ofCode(own)?own:null;
  const toRow=mostViewed([held,going,viewingBack(to,key)]),fromRow=mostViewed([going?null:own,viewingBack(from,key)]);
  if(going){if(toRow!==held)item('viewing',key);moved.viewings++;if(held)if(toRow===held){setAside('viewing',key,from,going);setAside('viewing',key+':held',to,held);}else setAside('viewing',key,to,held);}
  for(const [film,before,after] of [[from,own,fromRow],[to,held,toRow]]){
   if(before===after)continue;
   if(before)statements.push(['DELETE FROM personal_viewing WHERE film_id=? AND viewing_key=?',[film,key]]);
   if(after)statements.push([INSERT.viewing,params(VIEWING_COLUMNS,after,{film_id:film,rev:Math.max(Number(own?.rev??0),Number(held?.rev??0),Number(after.rev??0))+1,updated_at:at})]);
  }
 }

 // History, lineage and source observations: the ledger item first, then the holder change the schema trigger checks against it.
 const kept=new Set(source.facts.concat(source.floors).filter(row=>!factOfCode(row,lid)).map(row=>row.observation_id));
 // Back: only the events the move named, and those recorded after it under the code. What the right Film held before the move stays, also when it came by an export.
 const goingIds=new Set([...source.facts.filter(row=>selected('fact',row)),...source.floors.filter(row=>selected('floor',row))].map(row=>row.observation_id));
 const since=row=>String(row.recorded_at)>String(movedAt)&&(goingIds.has(row.observation_id)||String(row.source).startsWith('letterboxd')&&row.source!=='letterboxd_export'&&!kept.has(row.observation_id));
 const sets=[
  ['history','personal_rating_history','event_id',source.history.filter(row=>undo?inLedger('history',row.event_id)||since(row):String(row.source).startsWith('letterboxd')&&!kept.has(row.observation_id)).map(row=>row.event_id)],
  ['lineage','personal_lineage','legacy_key',source.lineage.filter(row=>row.legacy_key==='lb-'+lid).map(row=>row.legacy_key)],
  ['source_observation','personal_source_observation',OBSERVATION_KEY,source.observations.filter(row=>row.source_key==='letterboxd:'+lid||(undo?inLedger('source_observation',row.item_key):row.source_key.startsWith('letterboxd_export:'))).map(row=>row.item_key)]];
 for(const [kind,table,key,list] of sets){
  if(!list.length)continue;
  statements.push(['INSERT INTO personal_reassignment_item (reassignment_id,item_kind,item_key,moved_rev,snapshot_json) SELECT ?,?,value,NULL,NULL FROM json_each(?)',[reassignmentId,kind,JSON.stringify(list)]]);
  statements.push(['UPDATE '+table+' SET film_id=? WHERE film_id=? AND '+key+' IN (SELECT value FROM json_each(?))',[to,from,JSON.stringify(list)]]);
 }
 statements.push(['UPDATE personal_removal_lookup SET film_id=? WHERE film_id=? AND lid=?',[to,from,lid]]);
 if(undo)statements.push(["UPDATE personal_reassignment SET state='reversed' WHERE reassignment_id=? AND state='applied'",[undo]]);
 return {statements,moved};
}

// ONE D1 batch: the claim and the Personal rows move together or not at all.
async function move(env,{from,to,lid,claim,provenance,reassignmentId,undo=null,at}){
 const db=database(env);
 const gate=await readAuthority(env);
 if(gate.state!=='open')throw failed('film_person_not_open');
 const revision=async id=>Number((await one(db,"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[id]))?.revision??0);
 const [fromRevision,toRevision]=[await revision(from),await revision(to)];
 const personal=await personalMove(db,{from,to,lid,reassignmentId,undo,at});
 const next=provenance(personal.moved);
 const statements=[...letterboxdClaimMoveStatements(gate,{from,to,lid,claim,provenance:next,fromRevision,toRevision,at}),...personal.statements];
 try{await db.batch(statements.map(([sql,values])=>db.prepare(sql).bind(...values)));}
 catch(error){
  if(/CHECK constraint failed|UNIQUE constraint failed/i.test(String(error?.message||error)))throw failed('film_person_precondition',error);
  throw error;
 }
 return personal.moved;
}

// ---- the check ----
const unavailable=reason=>({result:'unavailable',reason});
// The one Letterboxd page of the code (boxd.it and its redirect), then the TMDB document of the id the page names.
async function readPage(env,lid,{filmId,net,tools,at}){
 const page=await LetterboxdRatedCandidates.follow(net,lid);
 if(!page.html)return unavailable(page.status===404?'page_missing':'page_unreadable');
 const fetched={html:page.html,landing:page.landing,followCode:lid};
 const seen=pageTmdbObservation(fetched,pageEvidence(page.html,page.landing,tools));
 // ADR 0305: a page still naming a movie id this Film has left names this Film
 if(seen?.state==='page_movie'&&await one(database(env),"SELECT 1 AS x FROM film_external_id WHERE film_id=? AND scheme='tmdb_dead' AND value=?",[filmId,String(seen.tmdbId)]))return {result:'correct'};
 let detail;
 if(seen?.state==='page_movie'||seen?.state==='page_tv')detail=await(seen.state==='page_tv'?LetterboxdRatedCandidates.tvDetail:LetterboxdRatedCandidates.movieDetail)(env,seen.tmdbId,net);
 const verdict=await classifyRatedArchiveCheck({code:lid,archiveSha256:'0'.repeat(64)},{fetched,detail,observedAt:at},{tools});
 if(verdict.state!=='verified')return unavailable(verdict.state==='unavailable'?'page_unreadable':'page_unclear');
 return {verdict,detail:detail.detail};
}
async function ownerOf(db,scheme,value){
 return (await one(db,'SELECT film_id FROM film_external_id WHERE scheme=? AND value=? AND trusted=1 AND conflicting=0',[scheme,value]))?.film_id??null;
}
// A movie the catalog does not hold yet is admitted through the one coordinator, on the TMDB document the page named. A series is never admitted from here.
async function rightFilm(env,{scheme,tmdb,detail}){
 const db=database(env),held=await ownerOf(db,scheme,tmdb);
 if(held||scheme!=='tmdb')return held;
 const title=String(detail?.original_title||detail?.title||'').trim();
 if(!title)return null;
 const out=await admitUnified(env,{tmdb,proof:{tmdb,kind:TMDB_DIARY_PROOF_KIND,source:'letterboxd_diary',canonicalIdentity:'tmdb:'+tmdb,title,proofDigest:await tmdbDiaryProofDigest({tmdb,title})}});
 return out.id&&['admitted','attached','present'].includes(out.outcome)?out.id:await ownerOf(db,scheme,tmdb);
}

export async function checkLetterboxdFilm(env,filmId,{fetchImpl,tools,now=()=>new Date().toISOString()}){
 const current=await readLetterboxdCheck(env,filmId);
 if(current.state==='moved')return {result:'fixed',...current};
 const db=database(env),subject=subjectOf(await claimsOf(db,filmId));
 if(!subject)return unavailable('no_code');
 const at=now(),read=await readPage(env,subject.lid,{filmId,net:fetchImpl,tools,at});
 if(read.result)return read;
 const {verdict,detail}=read,scheme=verdict.scheme,tmdb=verdict.tmdb;
 if(scheme===subject.scheme&&tmdb===subject.tmdb)return {result:'correct'};
 const to=await rightFilm(env,{scheme,tmdb,detail});
 if(!to||to===filmId||(await removedFilmIds(env,[to])).has(to))return unavailable('not_in_catalog');
 if(await one(db,"SELECT 1 AS x FROM film_external_id WHERE film_id=? AND scheme='letterboxd'",[to]))return unavailable('target_has_code');
 const reassignmentId=LEDGER_PREFIX+subject.lid+':'+at;
 const previous={trusted:Number(subject.claim.trusted),conflicting:Number(subject.claim.conflicting),provenance:subject.claim.provenance_json??null};
 await move(env,{from:filmId,to,lid:subject.lid,claim:subject.claim,reassignmentId,at,
  provenance:moved=>JSON.stringify({source:RECHECK_SOURCE,adr:300,tmdb,proofDigest:verdict.proofDigest,recheck:{from:filmId,year:verdict.year??null,at,reassignmentId,marks:moved,previous}})});
 return {result:'fixed',...await readLetterboxdCheck(env,filmId)};
}

export async function undoLetterboxdCheck(env,filmId,{now=()=>new Date().toISOString()}={}){
 if(!FILM_ID.test(String(filmId)))throw failed('film_person_invalid');
 const db=database(env);
 const moved=await one(db,MOVED_SQL,[RECHECK_SOURCE,filmId]);
 if(!moved)return unavailable('nothing_to_undo');
 if((await removedFilmIds(env,[filmId,moved.film_id])).size)return unavailable('nothing_to_undo');
 const recheck=parse(moved.provenance_json)?.recheck,lid=String(moved.value),at=now();
 if(!recheck?.reassignmentId||!recheck.previous)return unavailable('nothing_to_undo');
 if(await one(db,"SELECT 1 AS x FROM film_external_id WHERE film_id=? AND scheme='letterboxd'",[filmId]))return unavailable('target_has_code');
 await move(env,{from:moved.film_id,to:filmId,lid,claim:moved,reassignmentId:LEDGER_PREFIX+lid+':undo:'+at,undo:recheck.reassignmentId,at,provenance:()=>recheck.previous.provenance});
 return {result:'restored',...await readLetterboxdCheck(env,filmId)};
}
