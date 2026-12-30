// AIR-1271 / ADR 0322 section 6: the ONE-OFF fill of the Airing Rarity projection, its verification and its calibration. NOT RUN. Dry run (reads only) unless --apply or --close with its --confirm.
// Never run by a deploy or a schedule; a production run is a separate owner operation approval (docs/runbooks/airing-rarity-backfill.md).
// The pages compute with the maintenance writer's own recomputeRarity(): compare-and-set rows, so a concurrent hourly pass is never overwritten by an older page. Nothing here sets activated_at or
// writes a notification: the snapshots it takes of current episodes are a silent baseline. No AI, TMDB or other provider call.
//   node scripts/airing-rarity-fill.mjs                                                  dry run: state, coverage and calibration from the facts
//   node scripts/airing-rarity-fill.mjs --apply --confirm apply-airing-rarity-fill       start or resume; completes only after verification
//   node scripts/airing-rarity-fill.mjs --close --confirm close-airing-rarity            close readiness: every answer is `unknown` until a later --apply verifies again
//   --page <n> Films of one page (default 200)   --max-pages <n> stop this run after n pages (resume later)   --restart fill again from the start   --sample <n> Films checked independently (default 200)
// Credentials: D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN (the existing D1 operator variables).
import {pathToFileURL} from 'node:url';
import {createD1Adapter,renderSql} from './d1-adapter.mjs';
import {PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget} from './published-epg-production.mjs';
import {meteredFetch} from './airing-history-attach.mjs';
import {
 RARITY_ARCHIVE_MS,RARITY_KEPT_DAYS,RARITY_MAX_DAYS,RARITY_MIN_COVERED_DAYS,RARITY_REFILL_AFTER_MS,RARITY_REDIRECT_HOPS,RARITY_MARKED_SQL,
 addDays,coveredRarityDays,dayStartMs,parseDays,rarityTablesPresent,readRarityReliability,windowFirstDay,
} from '../src/airing-rarity.js';
import {LATEST_SQL,PINNED_SQL,SLOTS_SQL,maintainAiringRarity,recomputeRarity,survivorsOf} from '../src/airing-rarity-maintenance.js';
import {earlyCoverage} from '../src/airing-rarity-repair.js';
import {notificationRules} from '../src/notification-reconciler.js';
import {watchedFilmSql} from '../src/person-film-facts.js';
import {notRemoved} from '../src/film-removal-sql.js';
import {readServing} from '../src/film-prediction-serving.js';
import {madridDayKey} from '../src/domain/orchestration-policy.js';

export const CONFIRMATION='apply-airing-rarity-fill';
export const CLOSE_CONFIRMATION='close-airing-rarity';
const DEFAULT_PAGE=200,MAX_PAGE=400,DEFAULT_SAMPLE=200,PAGE_RETRIES=3,MAX_PASSES=50,FAR=8e15;

const STATE_SQL='SELECT * FROM film_airing_rarity_state WHERE id=1';
const FILMS_SQL='SELECT id FROM film WHERE id>? ORDER BY id LIMIT ?';
export const FIRST_MARKED_SQL="SELECT COALESCE(published_at,created_at) AS at FROM published_epg_generation WHERE phase='published' AND discovery_replayed_at IS NOT NULL ORDER BY COALESCE(published_at,created_at) LIMIT 1";
const START_SQL='INSERT INTO film_airing_rarity_state (id,fill_started_at,strict_from_day,early_covered_days,history_since) '
 +'SELECT 1,?,?,?,? WHERE COALESCE((SELECT repair_epoch FROM film_airing_rarity_state WHERE id=1),0)=? '
 +'ON CONFLICT(id) DO UPDATE SET fill_started_at=excluded.fill_started_at,strict_from_day=excluded.strict_from_day,early_covered_days=excluded.early_covered_days,history_since=excluded.history_since,'
 +'fill_cursor=NULL,fill_paged_at=NULL,fill_completed_at=NULL,detect_phase=NULL,detect_cursor=NULL,target_published_at=NULL WHERE film_airing_rarity_state.repair_run IS NULL';
// Every page and completion write holds only for the same fill and with no repair since the page was computed.
const FILL_GUARD=' WHERE id=1 AND repair_run IS NULL AND repair_epoch=? AND fill_started_at=?';
const CURSOR_SQL='UPDATE film_airing_rarity_state SET fill_cursor=?,fill_paged_at=?'+FILL_GUARD;
const COMPLETE_SQL='UPDATE film_airing_rarity_state SET fill_completed_at=?,needs_refill=0'+FILL_GUARD+' AND fill_paged_at IS NOT NULL';
const CLOSE_SQL='UPDATE film_airing_rarity_state SET fill_completed_at=NULL WHERE id=1';
const STALE_SQL='UPDATE film_airing_rarity SET stale=1,revision=revision+1 WHERE film_id IN (SELECT value FROM json_each(?))';
const LEFTOVER_SQL='SELECT (SELECT COUNT(*) FROM film_airing_rarity WHERE stale=1) AS stale,(SELECT COUNT(*) FROM film_airing_rarity x CROSS JOIN film_redirect r ON r.from_id=x.film_id) AS retired';
const ROWS_SQL='SELECT x.film_id,x.recent_days FROM json_each(?) j CROSS JOIN film_airing_rarity x ON x.film_id=j.value';
const SHOWS_SQL='SELECT DISTINCT canonical_film_id AS film FROM published_epg_show INDEXED BY published_epg_show_by_generation WHERE programme_run_id=? AND canonical_film_id IS NOT NULL AND COALESCE(end_ms,start_ms)>?';
const WATCHLIST_SQL='SELECT film_id AS film FROM watchlist_film';
const VIEWED_SQL='SELECT j.value AS film FROM json_each(?) j WHERE '+watchedFilmSql('j.value')+' OR EXISTS (SELECT 1 FROM personal_viewing v WHERE v.film_id=j.value) OR NOT ('+notRemoved('j.value')+')';
const SERVING_PREDICTION_SQL="SELECT p.film_id AS film,v.predicted_rating AS rating,v.confidence AS confidence FROM json_each(?) j CROSS JOIN film_prediction_pointer p ON p.film_id=j.value AND p.state='present' CROSS JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id";
const LEGACY_PREDICTION_SQL="SELECT e.film_id AS film,p.predicted_rating AS rating,json_extract(p.display_json,'$.confidence') AS confidence FROM film_external_id e CROSS JOIN prediction_pointer p ON p.film_id=CASE e.scheme WHEN 'tmdb' THEN 'tmdb_'||e.value ELSE e.value END "
 +"WHERE e.film_id IN (SELECT value FROM json_each(?)) AND e.scheme IN ('letterboxd','tmdb') AND e.trusted=1 AND e.conflicting=0";
// The unattached share of the window, by the start index: a Film with unattached slots looks rarer than it is.
const UNATTACHED_SQL='SELECT COUNT(*) AS slots,SUM(canonical_film_id IS NULL) AS unattached FROM airing_history INDEXED BY airing_history_by_start WHERE start_ms>=?';
// The independent check: its own statements and its own day arithmetic, not the writer's SQL.
const CHECK_REDIRECTS_SQL='SELECT from_id,to_film_id FROM film_redirect';
const CHECK_PINNED_SQL='SELECT channel_id AS c,start_ms AS s,canonical_film_id AS f,source_lid AS lid,source_tmdb AS tmdb FROM published_epg_show INDEXED BY published_epg_show_by_generation WHERE programme_run_id=? AND start_ms<=?';
const CHECK_HISTORY_SQL='SELECT channel_id AS c,start_ms AS s,source_lid AS lid,source_tmdb AS tmdb FROM airing_history INDEXED BY airing_history_by_film WHERE canonical_film_id=? AND canonical_film_id IS NOT NULL';
const CHECK_CLAIMS_SQL='SELECT scheme,value FROM film_external_id WHERE film_id=? AND trusted=1 AND conflicting=0';

const list=value=>JSON.stringify(value);
const chunks=(items,size)=>Array.from({length:Math.ceil(items.length/size)},(_,at)=>items.slice(at*size,at*size+size));
const stop=reason=>Object.assign(new Error(reason),{reason});

// The D1 binding of the shared writers over the operator adapter. A batch is one atomic HTTP request and answers each statement's meta, which the compare-and-set reads.
export function fillBinding(adapter){
 const bound=(sql,params)=>({sql,params,async first(){return (await adapter.get(sql,params))??null;},async all(){return {results:await adapter.all(sql,params)};}});
 return {prepare:sql=>({bind:(...params)=>bound(sql,params),first:()=>bound(sql,[]).first(),all:()=>bound(sql,[]).all()}),
  batch:statements=>adapter.executeRenderedResults(statements.map(item=>renderSql(item.sql,item.params)))};
}
const run=async(db,sql,params)=>{const [result]=await db.batch([db.prepare(sql).bind(...params)]);return Number(result?.meta?.changes??0);};

async function pinOf(adapter){
 const head=(await adapter.all(PINNED_SQL,[]))[0],publishedMs=Date.parse(head?.at??'');
 if(!head||!Number.isFinite(publishedMs))throw stop('generation_unreadable');
 return {run:head.run,publishedMs};
}
// The coverage boundary and the covered days before it, from the retained headers and the history. Reads only.
export async function boundary(adapter){
 const first=(await adapter.all(FIRST_MARKED_SQL,[]))[0]?.at;
 if(!first)throw stop('no_marked_generation');
 const strictFromDay=madridDayKey(Date.parse(first)-RARITY_ARCHIVE_MS);
 const early=await earlyCoverage(adapter,strictFromDay);
 if(!early.historySince)throw stop('history_empty');
 return {strictFromDay,...early};
}
async function coverageOf(adapter,state){
 const generations=await adapter.all(RARITY_MARKED_SQL,['']),earlyDays=parseDays(state.early_covered_days);
 return (from,to)=>coveredRarityDays({generations,strictFromDay:state.strict_from_day,earlyDays,historySince:state.history_since,from,to}).size;
}

// Each catalogue page as surviving Film ids, with the cursor after it.
async function*filmPages(db,adapter,{after='',page}){
 for(;;){
  const ids=(await adapter.all(FILMS_SQL,[after,page])).map(row=>row.id);
  if(ids.length)after=ids[ids.length-1];
  yield {films:await survivorsOf(db,ids),after,last:ids.length<page};
  if(ids.length<page)return;
 }
}

// The airing days (newest first, at most 6) of each survivor as the facts now say, without writing.
async function daysOfFilms(db,films,pin,today,redirects){
 const family=new Map(films.map(id=>[id,[id]]));
 const next=new Map(redirects.map(row=>[row.from_id,row.to_film_id]));
 for(const from of next.keys()){
  let id=from;
  for(let hop=0;hop<RARITY_REDIRECT_HOPS&&next.has(id);hop++)id=next.get(id);
  family.get(id)?.push(from);
 }
 const entries=(from,to)=>films.flatMap(film=>family.get(film).map(id=>[film,id,from,to]));
 const windowFrom=dayStartMs(windowFirstDay(today)),out=new Map(films.map(id=>[id,[]]));
 for(const [sql,from,to] of [[SLOTS_SQL,windowFrom,FAR],[LATEST_SQL,0,windowFrom]])
  for(const row of (await db.prepare(sql).bind(list(entries(from,to)),pin.run,pin.publishedMs,pin.run,pin.publishedMs).all()).results)
   if(row.start!=null)out.get(row.root).push(madridDayKey(Number(row.start)));
 for(const [id,days] of out)out.set(id,[...new Set(days)].sort().reverse().slice(0,RARITY_KEPT_DAYS));
 return out;
}

const bucket=days=>days>RARITY_MAX_DAYS?'6plus':String(days);
const emptySlice=()=>({films:0,daysInWindow:Object.fromEntries(['0','1','2','3','4','5','6plus'].map(key=>[key,0])),rare:0,notRare:0,unknown:0,rareWithShow:0,rareWithShowFirstKnown:0,rareWithShowReturned:0,rareWithShowTooSoon:0});

// Distribution over the catalogue and the Watchlist, and the rare finds a valid prediction would likely give. `answer` here is by airing days only (no episode hold), and needs no reliability.
export async function calibrate(adapter,{page=DEFAULT_PAGE,now=Date.now(),state=null}={}){
 const db=fillBinding(adapter),env={DB:db},today=madridDayKey(now),from=windowFirstDay(today);
 const facts=state??await boundary(adapter).then(value=>({strict_from_day:value.strictFromDay,early_covered_days:list(value.earlyCoveredDays),history_since:value.historySince}));
 const pin=await pinOf(adapter),coverage=await coverageOf(adapter,facts),covered=coverage(from,today);
 const shows=new Set(await survivorsOf(db,(await adapter.all(SHOWS_SQL,[pin.run,now])).map(row=>row.film)));
 const watchlist=new Set(await survivorsOf(db,(await adapter.all(WATCHLIST_SQL,[])).map(row=>row.film)));
 const rules=await notificationRules(env),serving=await readServing(db),redirects=await adapter.all(CHECK_REDIRECTS_SQL,[]);
 const predictionSql=serving.keyScheme==='film_id'?SERVING_PREDICTION_SQL:LEGACY_PREDICTION_SQL;
 const catalogue=emptySlice(),watch=emptySlice();
 const finds={candidates:0,likely:0,firstKnown:0,returned:0};
 for await(const {films} of filmPages(db,adapter,{page})){
  if(!films.length)continue;
  const days=await daysOfFilms(db,films,pin,today,redirects);
  const open=[];
  for(const id of films){
   const all=days.get(id),inWindow=all.filter(day=>day>=from&&day<=today).length;
   const rare=all.length>0||shows.has(id)?inWindow<=RARITY_MAX_DAYS:null;
   // Approximate: the previous airing is the latest day before today, the gap is the covered days between it and today.
   const previous=all.find(day=>day<today)??null;
   const kind=previous===null?'FirstKnown':coverage(addDays(previous,1),addDays(today,-1))>=rules.gapDays?'Returned':'TooSoon';
   for(const slice of [catalogue,...(watchlist.has(id)?[watch]:[])]){
    slice.films++;slice.daysInWindow[bucket(inWindow)]++;
    slice[rare===null?'unknown':rare?'rare':'notRare']++;
    if(rare&&shows.has(id)){slice.rareWithShow++;slice['rareWithShow'+kind]++;}
   }
   if(rare&&shows.has(id)&&!watchlist.has(id)&&kind!=='TooSoon')open.push({id,kind});
  }
  if(!open.length)continue;
  const viewed=new Set((await adapter.all(VIEWED_SQL,[list(open.map(item=>item.id))])).map(row=>row.film));
  const unseen=open.filter(item=>!viewed.has(item.id));
  finds.candidates+=unseen.length;
  const predicted=new Map();
  if(unseen.length)for(const row of await adapter.all(predictionSql,[list(unseen.map(item=>item.id))]))predicted.set(row.film,row);
  for(const {id,kind} of unseen){
   const found=predicted.get(id);
   if(!found||!(found.rating>=rules.findRating||(found.rating>=rules.findHighRating&&found.confidence==='high')))continue;
   finds.likely++;finds[kind==='FirstKnown'?'firstKnown':'returned']++;
  }
 }
 const history=(await adapter.all(UNATTACHED_SQL,[dayStartMs(from)]))[0];
 const share=slice=>({...slice,unknownShare:slice.films?Math.round(slice.unknown/slice.films*1000)/1000:0});
 return {today,coveredDays:covered,coverageEnough:covered>=RARITY_MIN_COVERED_DAYS,gapDays:rules.gapDays,windowSlots:Number(history.slots),windowUnattached:Number(history.unattached??0),
  catalogue:share(catalogue),watchlist:share(watch),likelyRareFinds:{...finds,findRating:rules.findRating,findHighRating:rules.findHighRating}};
}

// Recomputed from the raw rows of one Film: the pinned started row wins its slot, a slot counts when its references are trusted claims of the survivor.
export async function independentDays(adapter,filmId,{redirects,pinned,today}){
 const next=new Map(redirects.map(row=>[row.from_id,row.to_film_id]));
 const survivor=id=>{for(let hop=0;hop<RARITY_REDIRECT_HOPS&&next.has(id);hop++)id=next.get(id);return id;};
 const family=new Set([filmId,...[...next.keys()].filter(id=>survivor(id)===filmId)]);
 const claims=new Set((await adapter.all(CHECK_CLAIMS_SQL,[filmId])).map(row=>row.scheme+':'+row.value));
 const accepted=row=>(row.lid==null||claims.has('letterboxd:'+row.lid))&&(row.tmdb==null||claims.has('tmdb:'+row.tmdb));
 const slots=new Set(pinned.map(row=>row.c+'|'+row.s)),starts=[];
 for(const row of pinned)if(family.has(row.f)&&accepted(row))starts.push(Number(row.s));
 for(const id of family)for(const row of await adapter.all(CHECK_HISTORY_SQL,[id]))if(!slots.has(row.c+'|'+row.s)&&accepted(row))starts.push(Number(row.s));
 const format=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'});
 const days=[...new Set(starts.map(start=>format.format(start)))].sort().reverse(),from=windowFirstDay(today);
 // What the writer stores: the days of the window and only the latest one before it, newest first, at most 6.
 return [...days.filter(day=>day>=from),...days.filter(day=>day<from).slice(0,1)].slice(0,RARITY_KEPT_DAYS);
}

const sameDays=(a,b)=>a.length===b.length&&a.every((day,at)=>day===b[at]);
// The sample: the threshold cases (5 and 6 stored days), Films that absorbed a merge, the Watchlist, then an even spread of the rest.
function sampleOf(stored,{merged,watchlist,size}){
 const ids=[...stored.keys()].sort(),take=new Set();
 const add=(chosen,limit)=>{for(const id of chosen){if(take.size>=size||limit--<=0)break;take.add(id);}};
 const part=Math.max(1,Math.floor(size/5));
 add(ids.filter(id=>stored.get(id).length===RARITY_MAX_DAYS),part);
 add(ids.filter(id=>stored.get(id).length===RARITY_KEPT_DAYS),part);
 add(ids.filter(id=>merged.has(id)),part);
 add(ids.filter(id=>watchlist.has(id)),part);
 const stride=Math.max(1,Math.floor(ids.length/Math.max(1,size-take.size)));
 add(ids.filter((_,at)=>at%stride===0),size);
 add(ids,size);
 return [...take];
}

// Every catalogue Film's stored days against the facts, plus the independent sample. A difference is recomputed once (it can be a publication that arrived during the check) and checked again.
export async function verify(adapter,{state,page=DEFAULT_PAGE,now=Date.now(),sample=DEFAULT_SAMPLE}){
 const db=fillBinding(adapter),today=madridDayKey(now),redirects=await adapter.all(CHECK_REDIRECTS_SQL,[]);
 let pin=await pinOf(adapter);
 const stored=new Map(),wrong=[];
 let films=0;
 for await(const part of filmPages(db,adapter,{page})){
  if(!part.films.length)continue;
  const days=await daysOfFilms(db,part.films,pin,today,redirects);
  const rows=new Map((await adapter.all(ROWS_SQL,[list(part.films)])).map(row=>[row.film_id,parseDays(row.recent_days)]));
  for(const id of part.films){
   films++;
   if(rows.has(id))stored.set(id,rows.get(id));
   if(!sameDays(rows.get(id)??[],days.get(id)))wrong.push(id);
  }
 }
 let recomputed=0;
 if(wrong.length){
  // A publication may have arrived during the walk: recompute and check again against the run pinned now, never with the older one.
  pin=await pinOf(adapter);
  const coverage=await coverageOf(adapter,state);
  recomputed=(await recomputeRarity(db,wrong,{state,pin,nowMs:now,coverage})).written;
 }
 let differences=0;
 for(const part of chunks(wrong,page)){
  const days=await daysOfFilms(db,part,pin,today,redirects);
  const rows=new Map((await adapter.all(ROWS_SQL,[list(part)])).map(row=>[row.film_id,parseDays(row.recent_days)]));
  for(const id of part){stored.set(id,rows.get(id)??[]);if(!sameDays(rows.get(id)??[],days.get(id)))differences++;}
 }
 pin=await pinOf(adapter);
 const pinned=await adapter.all(CHECK_PINNED_SQL,[pin.run,pin.publishedMs]);
 const merged=new Set(redirects.map(row=>row.to_film_id));
 const watchlist=new Set((await adapter.all(WATCHLIST_SQL,[])).map(row=>row.film));
 const chosen=sampleOf(stored,{merged,watchlist,size:sample}),mismatched=[];
 // The rows as stored now: the hourly pass may have written since the walk.
 for(const part of chunks(chosen,page))for(const row of await adapter.all(ROWS_SQL,[list(part)]))stored.set(row.film_id,parseDays(row.recent_days));
 for(const id of chosen)if(!sameDays(stored.get(id),await independentDays(adapter,id,{redirects,pinned,today})))mismatched.push(id);
 if(mismatched.length)await run(db,STALE_SQL,[list(mismatched)]);
 const leftover=(await adapter.all(LEFTOVER_SQL,[]))[0];
 const report={films,rows:stored.size,different:wrong.length,recomputed,stillDifferent:differences,sampled:chosen.length,sampleAt5:chosen.filter(id=>stored.get(id).length===RARITY_MAX_DAYS).length,
  sampleAt6:chosen.filter(id=>stored.get(id).length===RARITY_KEPT_DAYS).length,sampleMerged:chosen.filter(id=>merged.has(id)).length,sampleMismatched:mismatched.length,mismatchedExamples:mismatched.slice(0,10),
  stale:Number(leftover.stale),retired:Number(leftover.retired)};
 report.ok=!differences&&!mismatched.length&&!report.stale&&!report.retired;
 return report;
}

// Starts or resumes the fill, pages the catalogue, runs maintenance passes, verifies and only then marks the fill complete.
export async function fill(adapter,{page=DEFAULT_PAGE,maxPages=Infinity,restart=false,sample=DEFAULT_SAMPLE,clock=()=>Date.now(),log=()=>{}}={}){
 if(!Number.isInteger(page)||page<1||page>MAX_PAGE)throw stop('page_invalid');
 const db=fillBinding(adapter);
 if(!(await rarityTablesPresent(db)))throw stop('schema_absent');
 const read=async()=>(await adapter.all(STATE_SQL,[]))[0]??null;
 let state=await read();
 if(state?.repair_run!=null)throw stop('repair_in_progress');
 const marks=[state?.maintained_published_at,state?.fill_started_at].filter(Boolean).sort();
 const expired=!!marks.length&&clock()-Date.parse(marks[marks.length-1])>RARITY_REFILL_AFTER_MS;
 const again=restart||!state?.fill_started_at||expired||(Number(state.needs_refill)&&!!state.fill_completed_at);
 const report={apply:true,started:false,pages:0,written:0,lost:0};
 if(!again&&state.fill_completed_at)return {...report,outcome:'already_complete',readiness:await readiness(db,clock())};
 if(again){
  const epoch=Number(state?.repair_epoch??0);
  const found=await boundary(adapter);
  if(!(await run(db,START_SQL,[new Date(clock()).toISOString(),found.strictFromDay,list(found.earlyCoveredDays),found.historySince,epoch])))throw stop('state_moved');
  report.started=true;
  state=await read();
  log({step:'started',strictFromDay:found.strictFromDay,historySince:found.historySince,earlyCoveredDays:found.earlyCoveredDays.length});
 }
 const started=state.fill_started_at;
 if(!state.fill_paged_at){
  const coverage=await coverageOf(adapter,state);
  let cursor=state.fill_cursor??'',retries=0;
  for(;;){
   if(report.pages>=maxPages)return {...report,outcome:'partial',cursor};
   state=await read();
   if(state.repair_run!=null)throw stop('repair_in_progress');
   if(state.fill_started_at!==started)throw stop('state_moved');
   const {value}=await filmPages(db,adapter,{after:cursor,page}).next();
   const out=await recomputeRarity(db,value.films,{state,pin:await pinOf(adapter),nowMs:clock(),coverage});
   report.written+=out.written;report.lost+=out.lost;
   // A row another writer moved: the same page again, from the facts now stored.
   if(out.lost){if(++retries>PAGE_RETRIES)return {...report,outcome:'partial',reason:'page_contended',cursor};continue;}
   retries=0;
   if(!(await run(db,CURSOR_SQL,[value.after,value.last?new Date(clock()).toISOString():null,state.repair_epoch,started])))throw stop('state_moved');
   cursor=value.after;report.pages++;
   log({step:'page',pages:report.pages,written:report.written,cursor});
   if(value.last)break;
  }
 }
 // The maintenance writer folds merges, takes the owed episode snapshots and covers every publication since the start.
 let covered=false;
 for(let pass=0;pass<MAX_PASSES&&!covered;pass++){
  const out=await maintainAiringRarity({DB:db},{now:clock(),log:line=>log({step:'maintenance',...line})});
  if(out.outcome==='ok'){state=await read();covered=state.maintained_published_at===new Date((await pinOf(adapter)).publishedMs).toISOString()&&state.last_success_at>=state.fill_paged_at;}
  else if(out.outcome!=='partial')return {...report,outcome:'not_complete',reason:'maintenance_'+out.outcome+(out.reason?': '+out.reason:'')};
 }
 if(!covered)return {...report,outcome:'not_complete',reason:'publication_not_covered'};
 state=await read();
 const verification=await verify(adapter,{state,page,now:clock(),sample});
 if(!verification.ok)return {...report,outcome:'not_complete',reason:'verification_failed',verification};
 if(!(await run(db,COMPLETE_SQL,[new Date(clock()).toISOString(),state.repair_epoch,started])))throw stop('state_moved');
 return {...report,outcome:'complete',verification,readiness:await readiness(db,clock())};
}

const readiness=async(db,nowMs)=>{const {reliable,reason,coveredDays}=await readRarityReliability(db,{nowMs});return {reliable,reason,coveredDays:coveredDays??null};};

export async function close(adapter,{clock=()=>Date.now()}={}){
 const db=fillBinding(adapter);
 if(!(await rarityTablesPresent(db)))throw stop('schema_absent');
 const changed=await run(db,CLOSE_SQL,[]);
 return {closed:changed===1,readiness:await readiness(db,clock())};
}

export async function dryRun(adapter,{page=DEFAULT_PAGE,now=Date.now()}={}){
 if(!Number.isInteger(page)||page<1||page>MAX_PAGE)throw stop('page_invalid');
 const db=fillBinding(adapter),present=await rarityTablesPresent(db);
 const state=present?(await adapter.all(STATE_SQL,[]))[0]??null:null;
 return {apply:false,schema:present,state,readiness:await readiness(db,now),calibration:await calibrate(adapter,{page,now})};
}

export function parseArgs(argv){
 const out={apply:false,close:false,restart:false,page:DEFAULT_PAGE,maxPages:Infinity,sample:DEFAULT_SAMPLE};
 let confirm=null;
 const numbers={'--page':'page','--max-pages':'maxPages','--sample':'sample'};
 for(let at=0;at<argv.length;at++){
  const flag=argv[at],value=argv[at+1];
  if(flag==='--apply')out.apply=true;
  else if(flag==='--close')out.close=true;
  else if(flag==='--restart')out.restart=true;
  else if(numbers[flag]&&value&&Number.isInteger(Number(value))&&Number(value)>0){out[numbers[flag]]=Number(value);at++;}
  else if(flag==='--confirm'&&value){confirm=value;at++;}
  else throw new Error('usage');
 }
 if(out.apply&&out.close)throw new Error('usage');
 if((out.apply&&confirm!==CONFIRMATION)||(out.close&&confirm!==CLOSE_CONFIRMATION))throw new Error('confirm');
 return out;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const options=parseArgs(process.argv.slice(2));
 const cost={rowsRead:0,rowsWritten:0};
 const adapter=createD1Adapter({target:productionTarget(process.env),databaseId:PRODUCTION_DATABASE_ID,fetchImpl:meteredFetch(fetch,cost)});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new Error('target_identity_mismatch');
 const log=line=>console.error(JSON.stringify({...line,cost}));
 let report;
 try{
  if(options.close)report=await close(adapter);
  else if(options.apply){
   report=await fill(adapter,{...options,log});
   if(report.outcome==='complete')report.calibration=await calibrate(adapter,{page:options.page,state:(await adapter.all(STATE_SQL,[]))[0]});
   if(report.outcome!=='complete'&&report.outcome!=='already_complete')process.exitCode=1;
  }else report=await dryRun(adapter,options);
 }catch(error){
  if(!error.reason&&!error.kind)throw error;
  report={stopped:error.reason??error.kind,message:error.message};process.exitCode=1;
 }
 console.log(JSON.stringify({...report,cost,requests:adapter.stats},null,1));
}
