// ADR 0333 (with Amendment 1): the owner detaches the title match of ONE airing in «Программа» and can undo it. `airing_press` is the evidence of every press and undo, append-only; the
// answer of an airing is computed from it, never stored again, and only the showing itself reads it: no resolver, matching rule or other airing does (decision 2).
// Writers: the press and the undo (decisions 10 and 11), the publication statements and the catch-up (decision 12). Readers: the sealed programme (decision 14), Discovery's insert
// (decision 13) and the cache keys (decision 15). While the tables of migration 0125 are absent everything here answers nothing (decision 18).
// Choosing another Film is a later slice: no press here writes an `owner` row or adds a Film.
import {airingTablesPresent} from './airing-context.js';
import {rarityTablesPresent} from './airing-rarity.js';

export const AIRING_CORRECTION_CONTRACT='airing-correction/1';
// The title matches the owner can detach. `owner` is the row of a later choice: it is removed like them.
export const TITLE_MATCH_BASES=Object.freeze(['title_year','title_unique','title_duration']);
const REMOVABLE_BASES=Object.freeze([...TITLE_MATCH_BASES,'owner']);
export const SAME_AIRING_SHIFT_MS=30*60000;
const ANSWER_AFTER_END_MS=72*3600000;
const FILM_REDIRECT_HOPS=8;

function log(event,fields){try{console.log(JSON.stringify({event,...fields}));}catch{}}
const message=error=>String(error?.message??error??'').slice(0,200);
const database=env=>typeof env?.prepare==='function'?env:env?.DB;
const many=async(db,sql,params=[])=>(await db.prepare(sql).bind(...params).all()).results||[];
const one=async(db,sql,params=[])=>(await db.prepare(sql).bind(...params).first())??null;
const json=value=>JSON.stringify(value);

export async function correctionTablesPresent(db){return airingTablesPresent({DB:db});}

// ---- the same airing (decision 5) ----
// `titleParts` is the scan's own title reading (`epgTitleParts` of src/sources.js, a global of the Worker bundle).
const scanTitleParts=title=>epgTitleParts(title);
export function sameAiring(answer,row,titleParts=scanTitleParts){
 if(String(row.channelId)!==String(answer.channelId)||!row.title)return false;
 const shift=Math.abs(Number(row.start)-answer.anchor);
 if(shift!==0&&!(shift<=SAME_AIRING_SHIFT_MS&&shift<answer.lengthMs/2))return false;
 const a=titleParts(answer.title),b=titleParts(row.title);
 return a.normalizedTitle===b.normalizedTitle&&!(a.year&&b.year&&a.year!==b.year);
}
// One answer over rows that hold the Film it refuses: by the canonical Film, or by a storage key or typed source reference of it.
export function refuses(answer,row){
 return !!(row.canonical&&answer.films.has(row.canonical))
  ||[row.filmId,row.lid,row.tmdb==null?null:'tmdb_'+row.tmdb].some(key=>key!=null&&answer.keys.has(String(key)));
}
// The rows of ONE run (or document) the answers remove: each answer claims the showing whose start is nearest to its anchor, whatever Film holds it, and removes its refused rows there.
export function claimedRows(answers,rows,titleParts=scanTitleParts){
 const out=new Set();
 for(const answer of answers){
  const candidates=rows.filter(row=>REMOVABLE_BASES.includes(row.basis)&&sameAiring(answer,row,titleParts));
  if(!candidates.length)continue;
  const distance=row=>Math.abs(Number(row.start)-answer.anchor);
  const best=candidates.reduce((held,row)=>distance(row)<distance(held)||distance(row)===distance(held)&&Number(row.start)<Number(held.start)?row:held);
  for(const row of candidates)if(Number(row.start)===Number(best.start)&&refuses(answer,row))out.add(row);
 }
 return [...out];
}
// The history holds one row per slot, so a shifted re-capture of the airing is a second row: every one of them goes.
export function historyRows(answers,rows,titleParts=scanTitleParts){
 return rows.filter(row=>REMOVABLE_BASES.includes(row.basis)&&answers.some(answer=>sameAiring(answer,row,titleParts)&&refuses(answer,row)));
}

// ---- the refused Films ----
// Every name a refused Film can have on a row: the Films that redirect with it to one survivor, and their trusted Letterboxd and TMDB movie claims.
const SURVIVOR_SQL='WITH RECURSIVE up(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT up.root,r.to_film_id,up.depth+1 FROM up JOIN film_redirect r ON r.from_id=up.id WHERE up.depth<'+FILM_REDIRECT_HOPS+') SELECT root,id,depth FROM up ORDER BY depth';
const DOWN_SQL='WITH RECURSIVE down(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT down.root,r.from_id,down.depth+1 FROM down JOIN film_redirect r ON r.to_film_id=down.id WHERE down.depth<'+FILM_REDIRECT_HOPS+') SELECT root,id FROM down';
const CLAIMS_SQL="SELECT film_id,scheme,value FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND scheme IN ('letterboxd','tmdb') AND trusted=1 AND conflicting=0";
async function familiesOf(db,filmIds){
 const out=new Map();
 if(!filmIds.length)return out;
 const survivor=new Map();
 for(const row of await many(db,SURVIVOR_SQL,[json(filmIds)]))survivor.set(row.root,row.id);
 const family=new Map();
 for(const row of await many(db,DOWN_SQL,[json([...new Set(survivor.values())])])){
  if(!family.has(row.root))family.set(row.root,new Set());
  family.get(row.root).add(row.id);
 }
 const claims=await many(db,CLAIMS_SQL,[json([...new Set([...family.values()].flatMap(set=>[...set]))])]);
 for(const id of filmIds){
  const root=survivor.get(id)??id,films=family.get(root)??new Set([id]);
  const keys=new Set(claims.filter(row=>films.has(row.film_id)).map(row=>row.scheme==='tmdb'?'tmdb_'+row.value:row.value));
  out.set(id,{survivor:root,films,keys});
 }
 return out;
}

// ---- the answers (decision 4) ----
const LIVE_SQL="SELECT seq,kind,channel_id,start_ms,end_ms,anchor_start_ms,epg_title,refused_film_key,refused_film_id,chosen_film_id,removed_shows_json FROM airing_press p WHERE p.end_ms>? AND p.kind<>'undo' AND NOT EXISTS (SELECT 1 FROM airing_press u WHERE u.undoes_seq=p.seq) ORDER BY p.seq";
const NEWEST_SQL='SELECT COALESCE(MAX(seq),0) AS press FROM airing_press';
const newest=async db=>Number((await one(db,NEWEST_SQL))?.press??0);
const parsed=text=>{try{const value=JSON.parse(text);return Array.isArray(value)?value:[];}catch{return [];}};

// The folded live answers: null while the tables are absent; throws when unreadable. `without` leaves one press out (the one being undone). `newest` is the last press number read.
export async function readAnswers(db,{now=Date.now(),without=null,titleParts=scanTitleParts}={}){
 if(!await correctionTablesPresent(db))return null;
 const press=await newest(db);
 const presses=(await many(db,LIVE_SQL,[now-ANSWER_AFTER_END_MS])).filter(row=>Number(row.seq)!==without);
 const families=await familiesOf(db,[...new Set(presses.flatMap(row=>[row.refused_film_id,row.chosen_film_id]).filter(Boolean))]);
 const answers=new Map();
 for(const row of presses){
  const parts=titleParts(row.epg_title),key=json([row.channel_id,row.anchor_start_ms,parts.normalizedTitle,parts.year]);
  let answer=answers.get(key);
  if(!answer)answers.set(key,answer={channelId:row.channel_id,anchor:Number(row.anchor_start_ms),title:row.epg_title,lengthMs:Number(row.end_ms)-Number(row.start_ms),films:new Set(),keys:new Set(),survivors:new Set(),seq:0});
  answer.seq=Number(row.seq);
  const refused=families.get(row.refused_film_id);
  for(const id of refused?.films??[])answer.films.add(id);
  for(const name of [row.refused_film_key,...parsed(row.removed_shows_json).map(show=>show.film_id),...refused?.keys??[]])answer.keys.add(String(name));
  if(refused)answer.survivors.add(refused.survivor);
  // Choosing a refused Film explicitly un-refuses it.
  const chosen=families.get(row.chosen_film_id);
  if(chosen){
   const without=(set,gone)=>new Set([...set].filter(value=>!gone.has(value)));
   answer.films=without(answer.films,chosen.films);answer.survivors=without(answer.survivors,chosen.films);answer.keys=without(answer.keys,chosen.keys);
  }
 }
 return {answers:[...answers.values()],newest:press};
}
// The last press number, for the cache keys of decision 15; null while there is nothing to read.
export async function newestPress(db){
 try{return await correctionTablesPresent(db)?await newest(db):null;}
 catch(error){log('airing_correction_unreadable',{stage:'newest',message:message(error)});return null;}
}

// ---- rows ----
const SHOW_COLUMNS=['film_id','channel_id','start_ms','end_ms','channel','epg_title','basis','match_reason','source_lid','source_tmdb','canonical_film_id'];
const HISTORY_COLUMNS=['channel_id','start_ms','end_ms','channel','epg_title','basis','film_id','source_lid','source_tmdb','canonical_film_id'];
const rowOf=stored=>({channelId:stored.channel_id,start:Number(stored.start_ms),end:stored.end_ms==null?null:Number(stored.end_ms),title:stored.epg_title,basis:stored.basis,filmId:stored.film_id,lid:stored.source_lid,tmdb:stored.source_tmdb,canonical:stored.canonical_film_id,stored});
const basisList="('"+REMOVABLE_BASES.join("','")+"')";
const selected=(alias,columns)=>columns.map(column=>alias+'.'+column).join(',');
const windows=answers=>json(answers.map(answer=>[answer.channelId,answer.anchor-SAME_AIRING_SHIFT_MS,answer.anchor+SAME_AIRING_SHIFT_MS]));
const RUN_ROWS_SQL='SELECT '+selected('s',SHOW_COLUMNS)+" FROM json_each(?) w CROSS JOIN published_epg_show s INDEXED BY published_epg_show_by_generation ON s.programme_run_id=? AND s.start_ms>=json_extract(w.value,'$[1]') AND s.start_ms<=json_extract(w.value,'$[2]') WHERE s.channel_id=json_extract(w.value,'$[0]') AND s.basis IN "+basisList;
// Every retained generation, each found by its primary-key prefix.
const GENERATION_ROWS_SQL='SELECT s.programme_run_id,'+selected('s',SHOW_COLUMNS)+" FROM published_epg_generation g CROSS JOIN published_epg_show s INDEXED BY published_epg_show_by_generation ON s.programme_run_id=g.programme_run_id AND s.start_ms>=? AND s.start_ms<=? WHERE s.channel_id=? AND s.basis IN "+basisList;
const HISTORY_ROWS_SQL='SELECT '+selected('h',HISTORY_COLUMNS)+" FROM json_each(?) w CROSS JOIN airing_history h ON h.channel_id=json_extract(w.value,'$[0]') AND h.start_ms>=json_extract(w.value,'$[1]') AND h.start_ms<=json_extract(w.value,'$[2]') WHERE h.basis IN "+basisList;
const HISTORY_PRESENT_SQL="SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='airing_history'";
const historyPresent=async db=>!!await one(db,HISTORY_PRESENT_SQL);
const tuple=names=>names.map((_,index)=>"json_extract(value,'$["+index+"]')").join(',');
export const SHOW_DELETE_SQL='DELETE FROM published_epg_show WHERE (programme_run_id,film_id,channel_id,start_ms) IN (SELECT '+tuple([0,1,2,3])+' FROM json_each(?))';
export const HISTORY_DELETE_SQL='DELETE FROM airing_history WHERE (channel_id,start_ms,film_id) IN (SELECT '+tuple([0,1,2])+' FROM json_each(?))';
const showKey=(run,row)=>[run,row.filmId,row.channelId,row.start];
const historyKey=row=>[row.channelId,row.start,row.filmId];
// `since` is the last press number the rows were chosen by: an undo landing after it may have restored one of them, so the delete then removes nothing and the answers are read again.
const NO_LATER_UNDO=" AND NOT EXISTS (SELECT 1 FROM airing_press WHERE seq>? AND kind='undo')";
const guarded=(sql,keys,since)=>keys.length?[since===null?[sql,[json(keys)]]:[sql+NO_LATER_UNDO,[json(keys),since]]]:[];
const showDelete=(keys,since=null)=>guarded(SHOW_DELETE_SQL,keys,since);
const historyDelete=(keys,since=null)=>guarded(HISTORY_DELETE_SQL,keys,since);

// Rarity (decision 10): the epoch moves, so a running step's writes do not hold, and the Films are recomputed.
const EPOCH_SQL='UPDATE film_airing_rarity_state SET repair_epoch=repair_epoch+1 WHERE id=1 AND repair_run IS NULL';
const STALE_SQL='INSERT INTO film_airing_rarity (film_id,stale) SELECT value,1 FROM json_each(?) WHERE true ON CONFLICT(film_id) DO UPDATE SET stale=1,revision=film_airing_rarity.revision+1';
const rarityStatements=(present,films)=>present&&films.length?[[EPOCH_SQL,[]],[STALE_SQL,[json(films)]]]:[];
const REPAIR_SQL='SELECT repair_run FROM film_airing_rarity_state WHERE id=1';
const run=(db,statements)=>db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));

// ---- publication (decision 12) ----
// Deletes over exact rows, to run inside the publication batch after the show rows are copied: no assertion about presses, so a press can never make a publication fail. After an undo that
// landed since the answers were read they remove nothing, and the catch-up applies the answers that are still live.
// `shows` are the logical show rows of the stage; `outgoing` the run whose slots the same batch copies into the history (null: no capture). -> null while the tables are absent,
// else {statements, newest}; an unreadable answer is logged and answers {statements:[], newest:null}, so the catch-up applies everything.
export async function planPublication(db,{target,shows,outgoing=null,titleParts=scanTitleParts}){
 try{
  const live=await readAnswers(db,{titleParts});
  if(!live)return null;
  if(!live.answers.length)return {statements:[],newest:live.newest};
  const rows=shows.map(show=>({channelId:show.channelId,start:Number(show.startMs),title:show.epgTitle,basis:show.basis,filmId:show.filmId,lid:show.sourceLid,tmdb:show.sourceTmdb}));
  const statements=showDelete(claimedRows(live.answers,rows,titleParts).map(row=>showKey(target,row)),live.newest);
  if(outgoing&&await historyPresent(db)){
   const captured=(await many(db,RUN_ROWS_SQL,[windows(live.answers),outgoing])).map(rowOf);
   const stored=(await many(db,HISTORY_ROWS_SQL,[windows(live.answers)])).map(rowOf);
   statements.push(...historyDelete(historyRows(live.answers,[...captured,...stored],titleParts).map(historyKey),live.newest));
  }
  return {statements,newest:live.newest};
 }catch(error){
  log('airing_correction_unapplied',{stage:'publication',runId:target,message:message(error)});
  return {statements:[],newest:null};
 }
}
// After the commit, when presses landed since the answers were read or the batch carried none: every live answer is applied to the pinned run and the history by the press path. An undo that
// lands between this read and its batch leaves the batch removing nothing, and the answers are read again. A failure is logged and the next publication applies them.
const CATCH_UP_ATTEMPTS=3;
export async function catchUp(db,{titleParts=scanTitleParts}={}){
 try{
  for(let attempt=0;attempt<CATCH_UP_ATTEMPTS;attempt++){
   const live=await readAnswers(db,{titleParts});
   const answers=live?.answers??[];
   if(!answers.length)return {applied:0};
   const pinned=await one(db,"SELECT programme_run_id AS run FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open'");
   if(!pinned?.run)return {applied:0};
   const shows=claimedRows(answers,(await many(db,RUN_ROWS_SQL,[windows(answers),pinned.run])).map(rowOf),titleParts);
   const history=await historyPresent(db)?historyRows(answers,(await many(db,HISTORY_ROWS_SQL,[windows(answers)])).map(rowOf),titleParts):[];
   if(!shows.length&&!history.length)return {applied:0};
   const films=[...new Set(answers.flatMap(answer=>[...answer.survivors]))];
   await run(db,[...showDelete(shows.map(row=>showKey(pinned.run,row)),live.newest),...historyDelete(history.map(historyKey),live.newest),...rarityStatements(await rarityTablesPresent(db),films)]);
   if(!await one(db,"SELECT 1 AS ok FROM airing_press WHERE seq>? AND kind='undo' LIMIT 1",[live.newest]))return {applied:shows.length+history.length};
  }
  log('airing_correction_unapplied',{stage:'catch_up',message:'undo_race'});
  return {applied:0,failed:true};
 }catch(error){
  log('airing_correction_unapplied',{stage:'catch_up',message:message(error)});
  return {applied:0,failed:true};
 }
}

// ---- the sealed programme (decision 14) ----
// The sealed document is not rewritten: a completed read leaves out the refused showings. With nothing to leave out the document is returned as it is; it never fails a read.
export async function withoutRefused(db,programme,{titleParts=scanTitleParts}={}){
 if(!db?.prepare||!Array.isArray(programme?.films))return programme;
 try{
  const live=await readAnswers(db,{titleParts});
  if(!live?.answers.length)return programme;
  const rows=programme.films.flatMap(film=>(Array.isArray(film?.shows)?film.shows:[]).map(show=>({channelId:show.channelId,start:Number(show.start??show.startMs),title:show.epgTitle,basis:show.basis,filmId:film.id,tmdb:film.tmdbId??null,show})));
  const gone=new Set(claimedRows(live.answers,rows,titleParts).map(row=>row.show));
  if(!gone.size)return programme;
  const films=programme.films.map(film=>{
   if(!film?.shows?.some(show=>gone.has(show)))return film;
   const shows=film.shows.filter(show=>!gone.has(show));
   // A Film without a show left stays listed: it is still a member of the programme.
   const starts=shows.map(show=>Number(show.start??show.startMs)).filter(Number.isFinite);
   return {...film,shows,availableUntil:starts.length?new Date(Math.max(...starts)+ANSWER_AFTER_END_MS).toISOString():null};
  });
  return {...programme,films};
 }catch(error){
  log('airing_correction_unreadable',{stage:'programme',message:message(error)});
  return programme;
 }
}

// ---- Discovery's insert (decision 13) ----
// -> null when there is nothing to check against (tables absent, or unreadable and logged), else {newest, holds(observation, slot)}. The caller's insert also refuses when a press is
// newer than `newest`, so the check holds inside the write.
export async function discoveryGuard(db,observationKeys,{titleParts=scanTitleParts}={}){
 try{
  const live=await readAnswers(db,{titleParts});
  if(!live)return null;
  const titles=new Map();
  if(live.answers.length)for(const row of await many(db,"SELECT observation_key,title,normalized_title,year FROM discovery_observation WHERE source_key='active' AND observation_key IN (SELECT value FROM json_each(?))",[json(observationKeys)]))titles.set(row.observation_key,row);
  return {newest:live.newest,holds:(observationKey,slot)=>{
   const observed=titles.get(observationKey);
   if(!observed)return false;
   // The observation carries the scan's normalized title and year already.
   const parts=title=>title===observed?{normalizedTitle:observed.normalized_title,year:observed.year}:titleParts(title);
   return live.answers.some(answer=>sameAiring(answer,{channelId:slot.channelId,start:slot.startMs,title:observed},parts));
  }};
 }catch(error){
  log('airing_correction_unreadable',{stage:'discovery',message:message(error)});
  return null;
 }
}

// ---- the press and the undo (decisions 10 and 11) ----
const refused=(http,code)=>({http,code});
const AUTHORITY_SQL='SELECT mode,cutover,programme_run_id AS run FROM published_epg_authority WHERE id=1';
const PRIOR_SQL='SELECT seq,kind,undoes_seq,channel_id,start_ms,refused_film_id FROM airing_press WHERE request_id=?';
const INSERT_COLUMNS=['request_id','kind','undoes_seq','pressed_at','channel_id','channel','start_ms','end_ms','anchor_start_ms','epg_title','basis','match_reason','refused_film_key','refused_film_id','context_json','removed_shows_json','removed_history_json'];
const INSERT_SQL='INSERT INTO airing_press ('+INSERT_COLUMNS.join(',')+') VALUES ('+INSERT_COLUMNS.map(()=>'?').join(',')+')';
const insert=record=>[INSERT_SQL,INSERT_COLUMNS.map(column=>record[column]??null)];
// The batch stands only while the run is still the served one (and, for a press, still holds the addressed row) and no history repair is open. A false assertion trips CHECK (ok = 1).
function guard(pinned,row,rarity){
 const conditions=["EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open' AND programme_run_id=?)"],params=[pinned];
 if(row){conditions.push('EXISTS (SELECT 1 FROM published_epg_show WHERE programme_run_id=? AND film_id=? AND channel_id=? AND start_ms=?)');params.push(...showKey(pinned,row));}
 if(rarity)conditions.push('NOT EXISTS (SELECT 1 FROM film_airing_rarity_state WHERE id=1 AND repair_run IS NOT NULL)');
 return ['UPDATE published_epg_cas SET ok=CASE WHEN '+conditions.join(' AND ')+' THEN 1 ELSE 0 END WHERE id=1',params];
}
// The served run and the rarity projection, or why nothing may be written.
async function writable(db){
 const marker=await one(db,AUTHORITY_SQL);
 if(marker?.mode!=='d1'||marker.cutover!=='open'||!marker.run)return refused(503,'unavailable');
 const rarity=await rarityTablesPresent(db);
 if(rarity&&(await one(db,REPAIR_SQL))?.repair_run!=null)return refused(409,'repair_in_progress');
 return {run:marker.run,rarity};
}
// The press tables are append-only, so a repeat of a request reads what it wrote. A lost race (another publication, the same request twice) is read again.
async function attempted(db,requestId,same,write){
 for(let attempt=0;;attempt++){
  const prior=await one(db,PRIOR_SQL,[requestId]);
  if(prior)return await same(prior)?{http:200,press:Number(prior.seq)}:refused(409,'request_conflict');
  try{
   const answered=await write();
   if(answered)return answered;
  }catch(error){
   if(!/CHECK constraint failed|UNIQUE constraint failed|airing_press_append_only/i.test(message(error))||attempt>=2)throw error;
  }
 }
}

export async function detachAiring(env,{requestId,channelId,startMs,filmId},{now=Date.now(),titleParts=scanTitleParts}={}){
 const db=database(env);
 if(!db||!await correctionTablesPresent(db))return refused(503,'unavailable');
 // The same press: the same showing and the same Film, also after that Film was merged.
 const samePress=async prior=>prior.kind==='detach'&&prior.channel_id===channelId&&Number(prior.start_ms)===startMs&&(await familiesOf(db,[filmId])).get(filmId).films.has(prior.refused_film_id);
 return attempted(db,requestId,samePress,async()=>{
  const gate=await writable(db);
  if(gate.code)return gate;
  const family=(await familiesOf(db,[filmId])).get(filmId);
  const pressed={channelId,anchor:startMs,films:family.films,keys:family.keys};
  const addressed=(await many(db,RUN_ROWS_SQL,[windows([pressed]),gate.run])).map(rowOf).filter(row=>row.start===startMs&&row.title&&TITLE_MATCH_BASES.includes(row.basis)&&refuses(pressed,row));
  if(!addressed.length)return refused(409,'airing_gone');
  const row=addressed[0];
  const live=await readAnswers(db,{now,titleParts});
  const held=live.answers.find(answer=>sameAiring(answer,row,titleParts));
  const answer={...pressed,anchor:held?.anchor??startMs,title:held?.title??row.title,lengthMs:held?.lengthMs??(row.end??row.start)-row.start};
  // Older generations: the nearest showing of each one.
  const generations=new Map();
  for(const stored of await many(db,GENERATION_ROWS_SQL,[answer.anchor-SAME_AIRING_SHIFT_MS,answer.anchor+SAME_AIRING_SHIFT_MS,channelId])){
   if(stored.programme_run_id===gate.run)continue;
   if(!generations.has(stored.programme_run_id))generations.set(stored.programme_run_id,[]);
   generations.get(stored.programme_run_id).push(rowOf(stored));
  }
  const older=[...generations].flatMap(([runId,rows])=>claimedRows([answer],rows,titleParts).map(item=>showKey(runId,item)));
  const history=await historyPresent(db)?historyRows([answer],(await many(db,HISTORY_ROWS_SQL,[windows([answer])])).map(rowOf),titleParts):[];
  const context=(await one(db,'SELECT context_json FROM airing_context WHERE channel_id=? AND start_ms=?',[channelId,startMs]))?.context_json??null;
  const record=insert({request_id:requestId,kind:'detach',pressed_at:new Date(now).toISOString(),channel_id:channelId,channel:row.stored.channel,start_ms:row.start,end_ms:row.end??row.start,anchor_start_ms:answer.anchor,
   epg_title:row.title,basis:row.basis,match_reason:row.stored.match_reason,refused_film_key:row.filmId,refused_film_id:family.survivor,context_json:context,
   removed_shows_json:json(addressed.map(item=>item.stored)),removed_history_json:json(history.map(item=>item.stored))});
  await run(db,[guard(gate.run,row,gate.rarity),record,
   ...showDelete([...addressed.map(item=>showKey(gate.run,item)),...older]),
   ...historyDelete(history.map(historyKey)),...rarityStatements(gate.rarity,[family.survivor])]);
  return {http:200,press:Number((await one(db,PRIOR_SQL,[requestId])).seq)};
 });
}

const restored=columns=>columns.map(column=>"json_extract(value,'$."+column+"')").join(',');
// One statement each, so every row is judged against the state before it: two storage keys of one Film come back together, and an occupied slot stays as it is.
const RESTORE_SHOWS_SQL='INSERT INTO published_epg_show (programme_run_id,'+SHOW_COLUMNS.join(',')+') SELECT ?,'+restored(SHOW_COLUMNS)+' FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM published_epg_show s INDEXED BY published_epg_show_by_generation WHERE s.programme_run_id=? AND s.start_ms=json_extract(value,\'$.start_ms\') AND s.channel_id=json_extract(value,\'$.channel_id\'))';
const RESTORE_HISTORY_SQL='INSERT OR IGNORE INTO airing_history ('+HISTORY_COLUMNS.join(',')+') SELECT '+restored(HISTORY_COLUMNS)+' FROM json_each(?) WHERE true';

export async function undoPress(env,{requestId,press},{now=Date.now(),titleParts=scanTitleParts}={}){
 const db=database(env);
 if(!db||!await correctionTablesPresent(db))return refused(503,'unavailable');
 return attempted(db,requestId,prior=>prior.kind==='undo'&&Number(prior.undoes_seq)===press,async()=>{
  const original=await one(db,'SELECT * FROM airing_press WHERE seq=?',[press]);
  if(!original||original.kind!=='detach')return refused(404,'press_not_found');
  const done=await one(db,'SELECT seq FROM airing_press WHERE undoes_seq=?',[press]);
  if(done)return {http:200,press:Number(done.seq)};
  const gate=await writable(db);
  if(gate.code)return gate;
  const others=(await readAnswers(db,{now,without:press,titleParts})).answers;
  const shows=parsed(original.removed_shows_json),history=parsed(original.removed_history_json);
  const airing={channelId:original.channel_id,anchor:Number(original.anchor_start_ms),title:original.epg_title,lengthMs:Number(original.end_ms)-Number(original.start_ms)};
  // Free: no title match of the same airing is served or stored at another start, and no other answer refuses the Film.
  const taken=(await many(db,RUN_ROWS_SQL,[windows([airing]),gate.run])).map(rowOf).some(row=>sameAiring(airing,row,titleParts));
  const refusedElsewhere=stored=>claimedRows(others,[rowOf(stored)],titleParts).length>0;
  const back=taken?[]:shows.filter(stored=>!refusedElsewhere(stored));
  const storedHistory=await historyPresent(db)?(await many(db,HISTORY_ROWS_SQL,[windows([airing])])).map(rowOf):null;
  const backHistory=storedHistory&&!storedHistory.some(row=>sameAiring(airing,row,titleParts))?history.filter(stored=>!refusedElsewhere(stored)):[];
  const family=original.refused_film_id?(await familiesOf(db,[original.refused_film_id])).get(original.refused_film_id):null;
  const record=insert({...original,request_id:requestId,kind:'undo',undoes_seq:press,pressed_at:new Date(now).toISOString(),context_json:null,removed_shows_json:'[]',removed_history_json:'[]'});
  await run(db,[guard(gate.run,null,gate.rarity),record,
   ...(back.length?[[RESTORE_SHOWS_SQL,[gate.run,json(back),gate.run]]]:[]),
   ...(backHistory.length?[[RESTORE_HISTORY_SQL,[json(backHistory)]]]:[]),
   ...rarityStatements(gate.rarity,family?[family.survivor]:[])]);
  return {http:200,press:Number((await one(db,PRIOR_SQL,[requestId])).seq)};
 });
}
