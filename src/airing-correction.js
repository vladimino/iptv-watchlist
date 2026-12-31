// ADR 0333 (with Amendment 1): the owner detaches the title match of ONE airing in «Программа», may then choose another Film for it (of the catalogue or from TMDB), and can undo either press.
// `airing_press` is the evidence of every press and undo, append-only; the answer of an airing is computed from it, never stored again, and only the showing itself reads it: no resolver,
// matching rule or other airing does (decision 2). A choice is a row with `basis = 'owner'`, never `discovery` (decision 7).
// Writers: the press and the undo (decisions 10 and 11), the publication statements and the catch-up (decision 12). Readers: the sealed programme (decision 14), the EPG scan (decision 8),
// Discovery's insert (decision 13) and the cache keys (decision 15). While the tables of migration 0125 are absent everything here answers nothing (decision 18).
// A choice that needs a Film added uses the admission of ADR 0313 (`addFilmForAiring`, a global of the Worker bundle); `airing_press_intent` records under the Discovery lease,
// before the admission, that the press adds it, so a repeat or a new request for the airing keeps it and the undo can remove the Film (`addFilmRemoveAdded`). It counts only
// while the movie's admission row is the one an unfinished intent of this airing wrote (ADR 0313 decision 7): a Film another writer added is never removed.
import {memberLids,offeredFilms,presentableFilms} from './airing-choice.js';
import {airingTablesPresent} from './airing-context.js';
import {rarityTablesPresent} from './airing-rarity.js';

export const AIRING_CORRECTION_CONTRACT='airing-correction/1';
// The title matches the owner can detach, and the row of a choice (`owner`): both are corrected and removed alike.
export const TITLE_MATCH_BASES=Object.freeze(['title_year','title_unique','title_duration']);
export const REMOVABLE_BASES=Object.freeze([...TITLE_MATCH_BASES,'owner']);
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
// What an answer takes from the showing it claims: with a shown choice every removable row but the chosen Film's own `owner` row (the choice replaces the title match), else the refused Films.
const ownerKeys=shown=>[...shown.lids,'tmdb_'+shown.tmdb];
// ADR 0142 decision 4: the member id for a Watchlist member, else `tmdb_<id>`, never both.
const ownerKey=(shown,members)=>shown.lids.find(lid=>members.has(lid))??'tmdb_'+shown.tmdb;
function takes(answer,row,members){
 if(!answer.shown)return refuses(answer,row);
 return !(row.basis==='owner'&&(members?String(row.filmId)===ownerKey(answer.shown,members):ownerKeys(answer.shown).includes(String(row.filmId))));
}
const removableAiring=(answer,rows,titleParts)=>rows.filter(row=>REMOVABLE_BASES.includes(row.basis)&&sameAiring(answer,row,titleParts));
const nearest=(anchor,rows)=>{const distance=row=>Math.abs(Number(row.start)-anchor);return rows.length?rows.reduce((held,row)=>distance(row)<distance(held)||distance(row)===distance(held)&&Number(row.start)<Number(held.start)?row:held):null;};
// The showing an answer claims: the start nearest to its anchor among the removable rows and the slots the scan read for it. A slot wins a tie, it carries the scan's own data.
function claimed(answer,rows,slots,titleParts){
 return nearest(answer.anchor,[...slots.filter(slot=>sameAiring(answer,slot,titleParts)),...removableAiring(answer,rows,titleParts)]);
}
// The rows of ONE run (or document) the answers remove: each answer claims one showing and takes its rows there, whatever Film title matching put there.
export function claimedRows(answers,rows,titleParts=scanTitleParts,members=null){
 const out=new Set();
 for(const answer of answers){
  const candidates=removableAiring(answer,rows,titleParts),best=nearest(answer.anchor,candidates);
  if(!best)continue;
  for(const row of candidates)if(Number(row.start)===Number(best.start)&&takes(answer,row,members))out.add(row);
 }
 return [...out];
}
// The history holds one row per slot, so a shifted re-capture of the airing is a second row: every one of them goes. A shown choice keeps one `owner` row only, at its claimed slot
// (`slots`: answer -> slot) when one is known.
export function historyRows(answers,rows,titleParts=scanTitleParts,members=null,slots=new Map()){
 const moved=(answer,row)=>!!answer.shown&&slots.has(answer)&&Number(row.start)!==Number(slots.get(answer).start);
 return rows.filter(row=>REMOVABLE_BASES.includes(row.basis)&&answers.some(answer=>sameAiring(answer,row,titleParts)&&(takes(answer,row,members)||moved(answer,row))));
}

// The row of a choice (decision 7): the slot's coordinates and EPG title, the chosen Film's own storage key, trusted references and canonical id.
function ownerRow(slot,shown,members){
 const lid=shown.lids.find(value=>members.has(value)),filmId=ownerKey(shown,members);
 const stored={film_id:filmId,channel_id:slot.channelId,start_ms:Number(slot.start),end_ms:slot.end==null?null:Number(slot.end),channel:slot.channel??null,epg_title:slot.title,basis:'owner',match_reason:null,
  source_lid:lid??shown.lids[0]??null,source_tmdb:shown.tmdb,canonical_film_id:shown.survivor};
 return rowOf(stored);
}
const slotId=row=>json([row.channelId,Number(row.start)]);
const exactId=row=>json([String(row.filmId),row.channelId,Number(row.start)]);
// The live answers over the rows of one run: what to remove, the `owner` rows to add, the exact `owner` rows that are right (kept or added), and the slot each shown choice claims.
// The newest answer claims a slot first.
function runChanges(answers,rows,{slots=[],members,titleParts}){
 const remove=new Set(),add=[],keep=new Set(),written=new Set(),claims=new Map();
 for(const answer of [...answers].sort((a,b)=>b.seq-a.seq)){
  const best=claimed(answer,rows,slots,titleParts);
  if(!best)continue;
  const here=removableAiring(answer,rows,titleParts).filter(row=>Number(row.start)===Number(best.start));
  for(const row of here)if(takes(answer,row,members))remove.add(row);
  if(answer.shown)claims.set(answer,best);
  if(!answer.shown||written.has(slotId(best)))continue;
  written.add(slotId(best));
  const desired=ownerRow(best,answer.shown,members);
  keep.add(exactId(desired));
  if(!here.some(row=>row.basis==='owner'&&exactId(row)===exactId(desired)))add.push(desired);
 }
 return {remove:[...remove],add,keep,claims};
}
// The same over history rows. A chosen Film takes the place of a removed history row (decision 10): at the slot the run claims for it once that has started, else, with no slot known,
// at the removed slot nearest to the answer's start.
function historyChanges(answers,rows,{members,titleParts,slots,now}){
 const remove=historyRows(answers,rows,titleParts,members,slots),gone=new Set(remove),add=[];
 for(const answer of answers){
  if(!answer.shown)continue;
  const airing=removableAiring(answer,rows,titleParts);
  if(airing.some(row=>!gone.has(row)&&row.basis==='owner'&&String(row.filmId)===ownerKey(answer.shown,members)))continue;
  const removed=nearest(answer.anchor,airing.filter(row=>gone.has(row)&&row.start<=now));
  const slot=removed&&(slots.get(answer)??removed);
  if(slot&&Number(slot.start)<=now)add.push(ownerRow(slot,answer.shown,members));
 }
 return {remove,add};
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
// An answer holds the refused Films (all of them together) and, when its newest press is a choice, the chosen Film as `shown` (null: a detach, or a Film that cannot be presented now).
export async function readAnswers(db,{now=Date.now(),without=null,titleParts=scanTitleParts}={}){
 if(!await correctionTablesPresent(db))return null;
 const press=await newest(db);
 const presses=(await many(db,LIVE_SQL,[now-ANSWER_AFTER_END_MS])).filter(row=>Number(row.seq)!==without);
 const families=await familiesOf(db,[...new Set(presses.flatMap(row=>[row.refused_film_id,row.chosen_film_id]).filter(Boolean))]);
 const answers=[];
 const without_=(set,gone)=>new Set([...set].filter(value=>!gone.has(value)));
 for(const row of presses){
  const parts=titleParts(row.epg_title);
  // The presses of one airing share its anchor; a title that states no year is the same as one that does.
  let answer=answers.find(held=>held.channelId===row.channel_id&&held.anchor===Number(row.anchor_start_ms)&&held.parts.normalizedTitle===parts.normalizedTitle&&!(held.parts.year&&parts.year&&held.parts.year!==parts.year));
  if(!answer)answers.push(answer={channelId:row.channel_id,anchor:Number(row.anchor_start_ms),title:row.epg_title,parts,films:new Set(),keys:new Set(),survivors:new Set(),shown:null});
  answer.seq=Number(row.seq);
  answer.lengthMs=Number(row.end_ms)-Number(row.start_ms);
  answer.choice=row.kind==='choose'?row.chosen_film_id:null;
  const refused=families.get(row.refused_film_id);
  for(const id of refused?.films??[])answer.films.add(id);
  // The rows a detach removed name the refused Film; the rows a choice replaced need not.
  for(const name of [row.refused_film_key,...row.kind==='detach'?parsed(row.removed_shows_json).map(show=>show.film_id):[],...refused?.keys??[]])answer.keys.add(String(name));
  if(refused)answer.survivors.add(refused.survivor);
  // Choosing a refused Film explicitly un-refuses it.
  const chosen=families.get(row.chosen_film_id);
  if(chosen){answer.films=without_(answer.films,chosen.films);answer.survivors=without_(answer.survivors,chosen.films);answer.keys=without_(answer.keys,chosen.keys);}
 }
 const presentable=await presentableFilms(db,answers.map(answer=>answer.choice).filter(Boolean));
 for(const answer of answers)answer.shown=presentable.get(answer.choice)??null;
 return {answers,newest:press};
}
// Decision 8: the programmes the EPG scan has to report as slots of a live answer, whatever title matching decides for them. -> null when there is none (or it cannot be read).
export async function scanWatch(env,{titleParts=scanTitleParts}={}){
 try{
  const db=database(env);
  if(!db)return null;
  const live=await readAnswers(db,{titleParts});
  if(!live?.answers.length)return null;
  return (channelId,start,title)=>live.answers.some(answer=>sameAiring(answer,{channelId,start,title},titleParts));
 }catch(error){
  log('airing_correction_unreadable',{stage:'scan',message:message(error)});
  return null;
 }
}
// The answer a recorded press belongs to.
const answerOf=(answers,press,titleParts)=>answers.find(answer=>answer.anchor===Number(press.anchor_start_ms)&&sameAiring(answer,{channelId:press.channel_id,start:Number(press.anchor_start_ms),title:press.epg_title},titleParts));
// The stored programme document of the served run (bundled as `PublishedEpg`), for the slots its scan read.
const servedProgramme=(env,programmeRunId)=>PublishedEpg.readDocument(env,programmeRunId,'programme');
// The last press number, for the cache keys of decision 15; null while there is nothing to read.
export async function newestPress(db){
 try{return await correctionTablesPresent(db)?await newest(db):null;}
 catch(error){log('airing_correction_unreadable',{stage:'newest',message:message(error)});return null;}
}

// ---- rows ----
const SHOW_COLUMNS=['film_id','channel_id','start_ms','end_ms','channel','epg_title','basis','match_reason','source_lid','source_tmdb','canonical_film_id'];
const HISTORY_COLUMNS=['channel_id','start_ms','end_ms','channel','epg_title','basis','film_id','source_lid','source_tmdb','canonical_film_id'];
const rowOf=stored=>({channelId:stored.channel_id,channel:stored.channel??null,start:Number(stored.start_ms),end:stored.end_ms==null?null:Number(stored.end_ms),title:stored.epg_title,basis:stored.basis,filmId:stored.film_id,lid:stored.source_lid,tmdb:stored.source_tmdb,canonical:stored.canonical_film_id,stored});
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
// An `owner` row enters a free slot only, and history a free airing only. With `since`, nothing is added after any later press: it may have changed the choice.
const restored=columns=>columns.map(column=>"json_extract(value,'$."+column+"')").join(',');
// One statement each, so every row is judged against the state before it: two storage keys of one Film come back together, and an occupied slot stays as it is.
const RESTORE_SHOWS_SQL='INSERT INTO published_epg_show (programme_run_id,'+SHOW_COLUMNS.join(',')+') SELECT ?,'+restored(SHOW_COLUMNS)+' FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM published_epg_show s INDEXED BY published_epg_show_by_generation WHERE s.programme_run_id=? AND s.start_ms=json_extract(value,\'$.start_ms\') AND s.channel_id=json_extract(value,\'$.channel_id\'))';
const RESTORE_HISTORY_SQL='INSERT OR IGNORE INTO airing_history ('+HISTORY_COLUMNS.join(',')+') SELECT '+restored(HISTORY_COLUMNS)+' FROM json_each(?) WHERE true';
const NO_LATER_PRESS=' AND NOT EXISTS (SELECT 1 FROM airing_press WHERE seq>?)';
const showInsert=(programmeRunId,rows,since=null)=>rows.length?[[RESTORE_SHOWS_SQL+(since===null?'':NO_LATER_PRESS),[programmeRunId,json(rows.map(row=>row.stored)),programmeRunId,...since===null?[]:[since]]]]:[];
const historyInsert=(rows,since=null)=>rows.length?[[RESTORE_HISTORY_SQL+(since===null?'':NO_LATER_PRESS),[json(rows.map(row=>row.stored)),...since===null?[]:[since]]]]:[];

// Rarity (decision 10): the epoch moves, so a running step's writes do not hold, and the Films are recomputed.
const EPOCH_SQL='UPDATE film_airing_rarity_state SET repair_epoch=repair_epoch+1 WHERE id=1 AND repair_run IS NULL';
const STALE_SQL='INSERT INTO film_airing_rarity (film_id,stale) SELECT value,1 FROM json_each(?) WHERE true ON CONFLICT(film_id) DO UPDATE SET stale=1,revision=film_airing_rarity.revision+1';
const rarityStatements=(present,films)=>present&&films.length?[[EPOCH_SQL,[]],[STALE_SQL,[json(films)]]]:[];
const REPAIR_SQL='SELECT repair_run FROM film_airing_rarity_state WHERE id=1';
const run=(db,statements)=>db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));

// ---- publication (decision 12) ----
// `slots` are the showings the scan read for live answers (`correctionSlots` of the programme document): {channelId, channel, start, end, epgTitle}.
const slotsOf=slots=>(Array.isArray(slots)?slots:[]).map(slot=>({channelId:slot.channelId,channel:slot.channel??null,start:Number(slot.start),end:slot.end==null?null:Number(slot.end),title:slot.epgTitle}));
const lidsOf=answers=>[...new Set(answers.flatMap(answer=>answer.shown?.lids??[]))];
// Deletes over exact rows and inserts of the `owner` rows into free slots, to run inside the publication batch after the show rows are copied: no assertion about presses, so a press can
// never make a publication fail. After an undo that landed since the answers were read they remove nothing, after any press they add nothing, and the catch-up applies the answers then live.
// `shows` are the logical show rows of the stage and `members` its member ids; `outgoing` the run whose slots the same batch copies into the history (null: no capture); `replaced` the run a
// same-run replacement rewrites. -> null while the tables are absent, else {statements, newest}; an unreadable answer is logged and answers {statements:[], newest:null}, so the catch-up applies everything.
export async function planPublication(db,{target,shows,outgoing=null,replaced=false,slots=[],members=[],now=Date.now(),titleParts=scanTitleParts}){
 try{
  const live=await readAnswers(db,{titleParts});
  if(!live)return null;
  const rows=shows.map(show=>({channelId:show.channelId,channel:show.channel??null,start:Number(show.startMs),end:show.endMs==null?null:Number(show.endMs),title:show.epgTitle,basis:show.basis,filmId:show.filmId,lid:show.sourceLid,tmdb:show.sourceTmdb}));
  // An `owner` row comes from a live choice only: one the document carries (a same-run replacement of a completed read) is dropped unless an answer keeps it.
  const carried=rows.filter(row=>row.basis==='owner');
  if(!live.answers.length&&!carried.length)return {statements:[],newest:live.newest};
  const held=new Set(members.map(String));
  // A replacement may hold the only trace of a slot in the rows it is about to rewrite.
  const current=replaced&&live.answers.length?(await many(db,RUN_ROWS_SQL,[windows(live.answers),target])).map(rowOf).filter(row=>row.basis==='owner'):[];
  const plan=runChanges(live.answers,rows,{slots:[...slotsOf(slots),...current],members:held,titleParts});
  const remove=new Set([...plan.remove,...carried.filter(row=>!plan.keep.has(exactId(row)))]);
  const statements=[...showDelete([...remove].map(row=>showKey(target,row)),live.newest),...showInsert(target,plan.add,live.newest)];
  if(outgoing&&live.answers.length&&await historyPresent(db)){
   const captured=(await many(db,RUN_ROWS_SQL,[windows(live.answers),outgoing])).map(rowOf);
   const stored=(await many(db,HISTORY_ROWS_SQL,[windows(live.answers)])).map(rowOf);
   const history=historyChanges(live.answers,[...captured,...stored],{members:held,titleParts,slots:plan.claims,now});
   statements.push(...historyDelete(history.remove.map(historyKey),live.newest),...historyInsert(history.add,live.newest));
  }
  return {statements,newest:live.newest};
 }catch(error){
  log('airing_correction_unapplied',{stage:'publication',runId:target,message:message(error)});
  return {statements:[],newest:null};
 }
}
// After the commit, when presses landed since the answers were read or the batch carried none: every live answer is applied to the pinned run and the history by the press path. A press that
// lands between this read and its batch makes the answers be read again. A failure is logged and the next publication applies them. `slots` count only for the run `slotsRun` they were read for.
const CATCH_UP_ATTEMPTS=3;
export async function catchUp(db,{slots=[],slotsRun=null,now=Date.now(),titleParts=scanTitleParts}={}){
 try{
  for(let attempt=0;attempt<CATCH_UP_ATTEMPTS;attempt++){
   const live=await readAnswers(db,{titleParts});
   const answers=live?.answers??[];
   if(!answers.length)return {applied:0};
   const pinned=await one(db,"SELECT programme_run_id AS run FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open'");
   if(!pinned?.run)return {applied:0};
   const members=await memberLids(db,pinned.run,lidsOf(answers));
   const rows=(await many(db,RUN_ROWS_SQL,[windows(answers),pinned.run])).map(rowOf);
   const plan=runChanges(answers,rows,{slots:slotsRun===pinned.run?slotsOf(slots):[],members,titleParts});
   const history=await historyPresent(db)?historyChanges(answers,(await many(db,HISTORY_ROWS_SQL,[windows(answers)])).map(rowOf),{members,titleParts,slots:plan.claims,now}):{remove:[],add:[]};
   const count=plan.remove.length+plan.add.length+history.remove.length+history.add.length;
   if(!count)return {applied:0};
   const films=[...new Set(answers.flatMap(answer=>[...answer.survivors,...answer.shown?[answer.shown.survivor]:[]]))];
   await run(db,[...showDelete(plan.remove.map(row=>showKey(pinned.run,row)),live.newest),...showInsert(pinned.run,plan.add,live.newest),
    ...historyDelete(history.remove.map(historyKey),live.newest),...historyInsert(history.add,live.newest),...rarityStatements(await rarityTablesPresent(db),films)]);
   if(!await one(db,'SELECT 1 AS ok FROM airing_press WHERE seq>? LIMIT 1',[live.newest]))return {applied:count};
  }
  log('airing_correction_unapplied',{stage:'catch_up',message:'press_race'});
  return {applied:0,failed:true};
 }catch(error){
  log('airing_correction_unapplied',{stage:'catch_up',message:message(error)});
  return {applied:0,failed:true};
 }
}

// ---- the sealed programme (decision 14) ----
// The sealed document is not rewritten: a read of it leaves out the refused and replaced showings (the chosen Film's row is a row of the run). With nothing to leave out the document is
// returned as it is; it never fails a read.
export async function withoutRefused(db,programme,{titleParts=scanTitleParts}={}){
 if(!db?.prepare||!Array.isArray(programme?.films))return programme;
 try{
  const live=await readAnswers(db,{titleParts});
  if(!live)return programme;
  const rows=programme.films.flatMap(film=>(Array.isArray(film?.shows)?film.shows:[]).map(show=>({channelId:show.channelId,start:Number(show.start??show.startMs),title:show.epgTitle,basis:show.basis,filmId:film.id,tmdb:film.tmdbId??null,show})));
  const gone=new Set([...claimedRows(live.answers,rows,titleParts),...rows.filter(row=>row.basis==='owner')].map(row=>row.show));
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
const PRIOR_SQL='SELECT seq,kind,undoes_seq,channel_id,start_ms,anchor_start_ms,refused_film_id,chosen_film_id FROM airing_press WHERE request_id=?';
const PRESS_SQL='SELECT * FROM airing_press WHERE seq=?';
const UNDONE_SQL='SELECT seq FROM airing_press WHERE undoes_seq=?';
const SLOT_TAKEN_SQL='SELECT 1 AS ok FROM published_epg_show INDEXED BY published_epg_show_by_generation WHERE programme_run_id=? AND start_ms=? AND channel_id=? LIMIT 1';
const INSERT_COLUMNS=['request_id','kind','undoes_seq','pressed_at','channel_id','channel','start_ms','end_ms','anchor_start_ms','epg_title','basis','match_reason','refused_film_key','refused_film_id','chosen_film_id','film_added','context_json','removed_shows_json','removed_history_json'];
const INSERT_SQL='INSERT INTO airing_press ('+INSERT_COLUMNS.join(',')+') VALUES ('+INSERT_COLUMNS.map(()=>'?').join(',')+')';
const insert=record=>[INSERT_SQL,INSERT_COLUMNS.map(column=>column==='film_added'?record.film_added??0:record[column]??null)];
// The batch stands only while the run is still the served one (and, for a press, still holds the addressed row) and no history repair is open. A false assertion trips CHECK (ok = 1).
function guard(pinned,row,rarity,newest=null){
 const conditions=["EXISTS (SELECT 1 FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open' AND programme_run_id=?)"],params=[pinned];
 if(row){conditions.push('EXISTS (SELECT 1 FROM published_epg_show WHERE programme_run_id=? AND film_id=? AND channel_id=? AND start_ms=?)');params.push(...showKey(pinned,row));}
 if(rarity)conditions.push('NOT EXISTS (SELECT 1 FROM film_airing_rarity_state WHERE id=1 AND repair_run IS NOT NULL)');
 // A choice stands only on the answers it was read with: another press of the airing may have superseded it.
 if(newest!==null){conditions.push('NOT EXISTS (SELECT 1 FROM airing_press WHERE seq>?)');params.push(newest);}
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

// The removable rows around an airing in every retained generation but `skip`, by run.
async function generationsOf(db,answer,skip=null){
 const generations=new Map();
 for(const stored of await many(db,GENERATION_ROWS_SQL,[answer.anchor-SAME_AIRING_SHIFT_MS,answer.anchor+SAME_AIRING_SHIFT_MS,answer.channelId])){
  if(stored.programme_run_id===skip)continue;
  if(!generations.has(stored.programme_run_id))generations.set(stored.programme_run_id,[]);
  generations.get(stored.programme_run_id).push(rowOf(stored));
 }
 return generations;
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
  const addressed=(await many(db,RUN_ROWS_SQL,[windows([pressed]),gate.run])).map(rowOf).filter(row=>row.start===startMs&&row.title&&REMOVABLE_BASES.includes(row.basis)&&refuses(pressed,row));
  if(!addressed.length)return refused(409,'airing_gone');
  const row=addressed[0];
  const live=await readAnswers(db,{now,titleParts});
  const held=live.answers.find(answer=>sameAiring(answer,row,titleParts));
  const answer={...pressed,anchor:held?.anchor??startMs,title:held?.title??row.title,lengthMs:held?.lengthMs??(row.end??row.start)-row.start};
  // Older generations: the nearest showing of each one.
  const generations=await generationsOf(db,answer,gate.run);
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

const HOLDER_SQL="SELECT film_id FROM film_external_id WHERE scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0";
const INTENT_SQL='SELECT channel_id,anchor_start_ms,tmdb_id,film_added FROM airing_press_intent WHERE request_id=?';
// The unfinished requests of this airing and movie (Amendment 1): no press of their own, and no later choice of the airing succeeded, which closes them. An airing is shorter than
// a day, so the later choices are found by their end.
const UNFINISHED_SQL="SELECT i.request_id,i.film_added FROM airing_press_intent i INDEXED BY airing_press_intent_by_airing WHERE i.channel_id=? AND i.tmdb_id=? AND i.anchor_start_ms>=? AND i.anchor_start_ms<=? AND NOT EXISTS (SELECT 1 FROM airing_press p WHERE p.request_id=i.request_id) AND NOT EXISTS (SELECT 1 FROM airing_press p INDEXED BY airing_press_by_end WHERE p.end_ms>=i.anchor_start_ms-"+SAME_AIRING_SHIFT_MS+" AND p.end_ms<=i.anchor_start_ms+86400000 AND p.kind='choose' AND p.channel_id=i.channel_id AND p.pressed_at>=i.recorded_at) LIMIT 20";
const INTENT_INSERT_SQL='INSERT INTO airing_press_intent (request_id,channel_id,anchor_start_ms,tmdb_id,film_added,recorded_at) VALUES (?,?,?,?,?,?)';

// Decision 10, the choice: it follows the detach of the airing (`press`), which stays refused. One batch appends the record, replaces whatever title matching holds there now with the
// `owner` row, puts the chosen Film where a history row was removed and marks both Films `stale`. The choice is the newest answer of the airing or nothing is written.
// The Film is named by `filmId` (the catalogue) or `tmdbId` (a TMDB movie). One without a current catalogue record is added first; a refusal of the admission writes no press.
export async function chooseFilm(env,{requestId,press,filmId=null,tmdbId=null},{now=Date.now(),titleParts=scanTitleParts,readProgramme=servedProgramme}={}){
 const db=database(env);
 if(!db||!await correctionTablesPresent(db))return refused(503,'unavailable');
 const samePress=async prior=>{
  const original=await one(db,PRESS_SQL,[press]);
  if(prior.kind!=='choose'||prior.channel_id!==original?.channel_id||prior.anchor_start_ms!==original.anchor_start_ms)return false;
  const named=filmId??prior.chosen_film_id,family=(await familiesOf(db,[named])).get(named);
  return filmId?family.films.has(prior.chosen_film_id):family.keys.has('tmdb_'+tmdbId);
 };
 return attempted(db,requestId,samePress,async()=>{
  const original=await one(db,PRESS_SQL,[press]);
  if(!original||original.kind!=='detach')return refused(404,'press_not_found');
  if(await one(db,UNDONE_SQL,[press]))return refused(409,'press_undone');
  const live=await readAnswers(db,{now,titleParts});
  const held=answerOf(live.answers,original,titleParts);
  if(!held)return refused(409,'airing_gone');
  if(held.seq!==press)return refused(409,'press_superseded');
  const gate=await writable(db);
  if(gate.code)return gate;
  const presentable=filmId?await presentableFilms(db,[filmId]):null;
  const movie=tmdbId??presentable.get(filmId)?.tmdb;
  if(!movie)return refused(409,'film_not_offered');
  const named=filmId?[filmId]:(await many(db,HOLDER_SQL,[movie])).map(row=>row.film_id);
  let film=[...(await offeredFilms(db,named,gate.run,presentable)).values()][0];
  const intent=await one(db,INTENT_SQL,[requestId]);
  if(intent&&(intent.channel_id!==original.channel_id||Number(intent.anchor_start_ms)!==Number(original.anchor_start_ms)||intent.tmdb_id!==movie))return refused(409,'request_conflict');
  const rows=(await many(db,RUN_ROWS_SQL,[windows([held]),gate.run])).map(rowOf);
  // The slot: the showing the served run holds for this airing now, else the one its scan read for it, else the detached one; the last two only while nothing else took it.
  // Read before any admission, so an airing that is gone adds nothing.
  let slot=claimed(held,rows,[],titleParts);
  if(!slot){
   slot=claimed(held,[],slotsOf((await readProgramme(env,gate.run))?.correctionSlots),titleParts)
    ??{channelId:original.channel_id,channel:original.channel,start:Number(original.start_ms),end:Number(original.end_ms),title:original.epg_title};
   if(await one(db,SLOT_TAKEN_SQL,[gate.run,slot.start,slot.channelId]))return refused(409,'airing_gone');
  }
  const anchor=Number(original.anchor_start_ms);
  const unfinished=()=>many(db,UNFINISHED_SQL,[original.channel_id,movie,anchor-SAME_AIRING_SHIFT_MS,anchor+SAME_AIRING_SHIFT_MS]);
  // Whether this press added the Film whose admission row `owner` wrote: a repeat reads what its first attempt recorded, a new request what an unfinished one did.
  const addedBy=async(owner,recorded)=>{
   const open=await unfinished();
   return open.some(row=>row.request_id===owner)&&(recorded?!!recorded.film_added:open.some(row=>!!row.film_added));
  };
  let filmAdded=false;
  if(film){
   const row=intent||(await unfinished()).length?await addFilmAiringOwner(env,movie):null;
   if(row?.requestId)filmAdded=await addedBy(row.requestId,intent);
  }else{
   const added=await addFilmForAiring(env,{tmdbId:movie,requestId,record:async({admitted,owner,isNew})=>{
    const recorded=await one(db,INTENT_SQL,[requestId]);
    // With no row yet, a Film that already holds the movie came from elsewhere.
    const adds=admitted?owner!==null&&await addedBy(owner,recorded):isNew&&(!recorded||!!recorded.film_added);
    if(recorded)return adds;
    await db.prepare(INTENT_INSERT_SQL).bind(requestId,original.channel_id,anchor,movie,adds?1:0,new Date(now).toISOString()).run();
    return adds;
   }});
   if(added.refused)return refused(409,added.refused);
   filmAdded=added.filmAdded;
   film=(await offeredFilms(db,[added.filmId],gate.run)).get(added.filmId);
   if(!film)return refused(409,'film_unresolved');
  }
  const answer={...held,shown:film},members=film.members;
  const desired=ownerRow(slot,film,members);
  const replaced=removableAiring(answer,rows,titleParts).filter(row=>row.start===desired.start&&takes(answer,row,members));
  const generations=await generationsOf(db,answer,gate.run);
  const older=[...generations].flatMap(([runId,list])=>claimedRows([answer],list,titleParts,members).map(row=>showKey(runId,row)));
  const hasHistory=await historyPresent(db);
  const stored=hasHistory?(await many(db,HISTORY_ROWS_SQL,[windows([answer])])).map(rowOf):[];
  const dropped=historyRows([answer],stored,titleParts,members,new Map([[answer,desired]]));
  // A history row was removed by this press or by the detach before it; the chosen Film takes its place at the chosen slot, once that has started.
  const gone=hasHistory&&(dropped.length>0||parsed(original.removed_history_json).length>0);
  const kept=removableAiring(answer,stored,titleParts).some(row=>!dropped.includes(row)&&row.basis==='owner');
  const record=insert({...original,request_id:requestId,kind:'choose',undoes_seq:null,pressed_at:new Date(now).toISOString(),channel:desired.channel,start_ms:desired.start,end_ms:desired.end??desired.start,
   chosen_film_id:film.survivor,film_added:filmAdded?1:0,removed_shows_json:json(replaced.map(row=>row.stored)),removed_history_json:json(dropped.map(row=>row.stored))});
  await run(db,[guard(gate.run,null,gate.rarity,live.newest),record,
   ...showDelete([...replaced.map(row=>showKey(gate.run,row)),...older]),...showInsert(gate.run,[desired]),
   ...historyDelete(dropped.map(historyKey)),...historyInsert(gone&&!kept&&desired.start<=now?[desired]:[]),
   ...rarityStatements(gate.rarity,[...new Set([...answer.survivors,film.survivor])])]);
  return {http:200,press:Number((await one(db,PRIOR_SQL,[requestId])).seq)};
 });
}

// The undo of a press that added its Film then removes the Film, also on a repeat (a lost reply, a busy lease); `film` says whether it went and why not.
export async function undoPress(env,{requestId,press},{now=Date.now(),titleParts=scanTitleParts}={}){
 const db=database(env);
 if(!db||!await correctionTablesPresent(db))return refused(503,'unavailable');
 const answered=await attempted(db,requestId,prior=>prior.kind==='undo'&&Number(prior.undoes_seq)===press,async()=>{
  const original=await one(db,PRESS_SQL,[press]);
  if(!original||original.kind==='undo')return refused(404,'press_not_found');
  const done=await one(db,UNDONE_SQL,[press]);
  if(done)return {http:200,press:Number(done.seq)};
  // Only the newest live press of an airing can be undone: undoing an older one would leave the newer answer over rows it no longer fits.
  const live=await readAnswers(db,{now,titleParts});
  if((answerOf(live.answers,original,titleParts)?.seq??press)>press)return refused(409,'press_superseded');
  const gate=await writable(db);
  if(gate.code)return gate;
  const others=(await readAnswers(db,{now,without:press,titleParts})).answers;
  const shows=parsed(original.removed_shows_json),history=parsed(original.removed_history_json);
  const airing={channelId:original.channel_id,anchor:Number(original.anchor_start_ms),title:original.epg_title,lengthMs:Number(original.end_ms)-Number(original.start_ms)};
  // Undoing a choice removes its `owner` row from every retained generation and from history (decision 11).
  const choice=original.kind==='choose';
  const chosenRow=row=>choice&&row.basis==='owner'&&sameAiring(airing,row,titleParts);
  const chosenShows=choice?[...await generationsOf(db,airing)].flatMap(([runId,list])=>list.filter(chosenRow).map(row=>showKey(runId,row))):[];
  // Free: no title match of the same airing is served or stored at another start, and no other answer takes the row.
  const taken=(await many(db,RUN_ROWS_SQL,[windows([airing]),gate.run])).map(rowOf).some(row=>!chosenRow(row)&&sameAiring(airing,row,titleParts));
  const refusedElsewhere=stored=>claimedRows(others,[rowOf(stored)],titleParts).length>0;
  const back=taken?[]:shows.filter(stored=>!refusedElsewhere(stored));
  const storedHistory=await historyPresent(db)?(await many(db,HISTORY_ROWS_SQL,[windows([airing])])).map(rowOf):null;
  const backHistory=storedHistory&&!storedHistory.some(row=>!chosenRow(row)&&sameAiring(airing,row,titleParts))?history.filter(stored=>!refusedElsewhere(stored)):[];
  const families=await familiesOf(db,[original.refused_film_id,original.chosen_film_id].filter(Boolean));
  const record=insert({...original,request_id:requestId,kind:'undo',undoes_seq:press,pressed_at:new Date(now).toISOString(),chosen_film_id:null,film_added:0,context_json:null,removed_shows_json:'[]',removed_history_json:'[]'});
  await run(db,[guard(gate.run,null,gate.rarity,live.newest),record,
   ...showDelete(chosenShows),...historyDelete((storedHistory??[]).filter(chosenRow).map(historyKey)),
   ...showInsert(gate.run,back.map(rowOf)),...historyInsert(backHistory.map(rowOf)),
   ...rarityStatements(gate.rarity,[...new Set([...families.values()].map(family=>family.survivor))])]);
  return {http:200,press:Number((await one(db,PRIOR_SQL,[requestId])).seq)};
 });
 if(answered.http!==200)return answered;
 const original=await one(db,PRESS_SQL,[press]);
 if(!original.film_added)return answered;
 const otherAnswer=async()=>{
  const {answers}=await readAnswers(db,{now,titleParts}),films=(await familiesOf(db,[original.chosen_film_id])).get(original.chosen_film_id).films;
  return answers.some(answer=>answer.choice&&films.has(answer.choice));
 };
 return {...answered,film:await addFilmRemoveAdded(env,{filmId:original.chosen_film_id,requestId:'airing-press-'+press+'-undo',otherAnswer})};
}
