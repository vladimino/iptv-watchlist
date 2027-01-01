// AIR-605 (card C1; ADR 0219 decisions 2, 5 and 6). The RESOURCE-BOUNDED, WORK-CONSERVING QUEUE DRAINER of the Catalog Enrichment Producer. DORMANT: nothing in the Worker imports it; with no active control it answers
// `not_active` before any request. One call is ONE RUN (the body of a Workflow instance): it owns the `projection_run` lease, consumes the runnable signals of the inbox (guarded, exactly once), picks due Films live-first
// with a background share measured in COMMITTED units (about one in eight), processes each Film through the producer step, and stops only for a REASON:
//   idle       no runnable work and nothing deferred;     parked    every remaining item is deferred: `wakeAt` is the earliest due time;
//   handover   the statement budget: the caller creates the successor;   paused / generation_moved   the control;   lease_lost / lease_held   the lease;   yield   the publication hold: an EPG publication or the census window.
// There are NO throughput quotas here (no 2-Film bound, no tick deadline): the only budgets are safety budgets: statements (failing and replayed calls included), steps and the lease. A local stop never counts toward the
// 72 h fallback and sets no cooldown: the producer step handles outcomes, this module only schedules.
import {addD1Failure,addD1Meta,newD1Cost,withD1Cost} from './d1-cost.js';
import {createPacer,PACE_STEP_WAIT_MS} from './d1-pacing.js';
import {createGateReuse,database,many,one} from './film-person-authority.js';
import {ANCHOR_WHERE,DISAGREES,LOCKED_CORE,OCCUPANCY_PART_WHERE,RUNNABLE_PART_WHERE,ACTIVE_SQL,acquireLease,catchupMarkedPreference,catchupStep,consumeSignal,mootPending,mootSignals,readCatchup,readControl,releaseLease,renewLease,runnableSignals,seedAhead,dueTvFilms,markTvFilms} from './catalog-enrichment-store.js';
import {anchorDigest,applicableSources,computeAnchors,nextClass,priorityClass} from './catalog-enrichment-plan.js';
import {usableCoreField,usableCoreReadiness} from './film-readiness.js';
import {AVAILABILITY_PRIORITY_PAGE,availabilityPriorityFacts,openAvailabilityPriority} from './catalog-enrichment-availability.js';
import {reportTick,admissionOpen} from './catalog-enrichment-episode-d1.js';
import {processFilm,CODE_VERSION} from './catalog-enrichment-producer.js';
import {DEAD_IDS_PER_RUN} from './catalog-enrichment-dead-tmdb.js';
import {addCounts as addProvenance,emptyCounts as emptyProvenanceCounts} from './film-metadata-provenance.js';
import {filmFailure,logFilmFailure} from './catalog-enrichment-producer.js';
import {notRemoved} from './film-removal-sql.js';
import {deferRelease,dueReleaseRows,recheckRelease} from './film-release.js';
import {capped,clearPause,compareFilm,pauseRefresh,paused,refreshPauses,readFeedPage,refreshDue,refreshMode,refreshReport,refreshWake,reopenNotFound,runSafetyPass,FEED_PAGES_PER_RUN} from './film-source-refresh.js';
import {writeFilmTmdbDetail,writeFilmTvCountries,missingSchema} from './film-tmdb-detail.js';
import {fetchTmdb} from './catalog-enrichment-sources.js';
import {dueRussianFilms,reopenRussian,scheduleRussianRecheck} from './film-russian-recheck.js';

// Engineering-owned defaults (ADR 0219 decision 6), one module, reported in each run's outbox entry. The statement budget is the ADR 0094 guard, not a provider limit; a handover happens at HANDOVER_AT, half the documented
// 10,000; a step starts only when the remaining budget covers its own work plus the finalize-and-successor reserve.
// `requests` is the UPSTREAM subrequest budget of one drain (every fetch the sources actually send, redirect hops included): a Worker invocation has a fixed subrequest ceiling, and the drain hands over at `requestsHandoverAt`, which
// leaves headroom for the D1 and orchestration calls of the same invocation. It is a conservative engineering placeholder, not a product limit: a Film that needs more resumes from its persisted state in the next run.
// `personUnits` (AIR-1194): Person units of one Film chunk in flight at once. A paced run, or one that has seen a D1 `overloaded` answer, is sequential.
export const PERSON_UNIT_WIDTH=4;
export const BUDGET=Object.freeze({personUnits:PERSON_UNIT_WIDTH,statements:6000,handoverAt:5000,reserve:1000,window:50,stepEstimate:150,unitEstimate:60,requests:400,requestsHandoverAt:350});
async function repairGuard(handle,leaseId,generation,now){
 const lease=`EXISTS (SELECT 1 FROM projection_run WHERE projection='catalog_enrichment' AND lease_id=? AND lease_until>?) AND EXISTS (SELECT 1 FROM catalog_enrichment_control WHERE id=1 AND state='active' AND generation=?)`;
 void handle;
 return {sql:lease,params:[leaseId,now,generation]};
}

// A D1 binding that counts every statement it issues, failing calls included.
export const rateOf=counter=>({d1Ms:Math.round(counter.ms),msPerStatement:counter.calls?Math.round(counter.ms/counter.calls):0});
export function countingEnv(env,{now=Date.now}={}){
 const base=database(env);
 // `ms` is the wall time of the D1 round trips (`calls`; a batch is one): their quotient is the rate the tick records. The rest is what the `d1_cost` line reports (`d1-cost.js`).
 const counter={statements:0,failed:0,ms:0,calls:0,overloaded:0,...newD1Cost()};
 const timed=async(n,call)=>{counter.statements+=n;counter.calls++;const from=now();try{return await call();}catch(error){counter.failed+=n;if(/overloaded/i.test(String(error?.message)+' '+String(error?.cause?.message)))counter.overloaded++;addD1Failure(counter,error);throw error;}finally{counter.ms+=Math.max(0,now()-from);}};
 // wrapper -> {statement, sql}: a batch is sent the real statements, and each of its results is attributed to its own statement
 const real=new WeakMap();
 const measured=(sql,method,call)=>timed(1,call).then(result=>{addD1Meta(counter,sql,method==='run'||method==='all'?result:null);return result;});
 const wrapStatement=(statement,sql)=>{
  const proxy=new Proxy(statement,{get(target,prop){
   if(prop==='run'||prop==='first'||prop==='all')return (...args)=>measured(sql,prop,()=>target[prop](...args));
   return target[prop];
  }});
  real.set(proxy,{statement,sql});return proxy;
 };
 const wrap=target=>new Proxy(target,{get(inner,prop){
  if(prop===Symbol.for('iptv.d1.binding'))return inner[prop]??inner;
  if(prop==='prepare')return sql=>{const prepared=inner.prepare(sql);const proxy=new Proxy(prepared,{get(statement,name){
   if(name==='bind')return(...params)=>wrapStatement(statement.bind(...params),sql);
   if(name==='run'||name==='first'||name==='all')return (...args)=>measured(sql,name,()=>statement[name](...args));
   return statement[name];
  }});real.set(proxy,{statement:prepared,sql});return proxy;};
  if(prop==='batch')return list=>{
   const known=list.map(item=>real.get(item));
   return timed(list.length,()=>inner.batch(list.map((item,at)=>known[at]?known[at].statement:item))).then(results=>{if(Array.isArray(results))results.forEach((result,at)=>addD1Meta(counter,known[at]?.sql,result));return results;});
  };
  const value=inner[prop];
  if(prop==='withSession'&&typeof value==='function')return (...args)=>wrap(value.apply(inner,args));
  return typeof value==='function'?value.bind(inner):value;
 }});
 return {env:{...(env&&env.DB?env:{}),DB:wrap(base)},counter};
}

// The same counting binding for a user read; null where the request has no D1 binding.
export const countingRequestEnv=env=>env?.DB&&typeof env.DB==='object'?countingEnv(env):null;

// ADR 0335 decision 2: a part reopened by a refresh has already earned its terminal state, for readiness and for "lacks core".
const REFRESH=alias=>`COALESCE(json_extract(${alias}film_json,'$.refresh'),0)=1`;
const EARNED_STATUS=`CASE WHEN status<>'not_applicable' AND ${REFRESH('')} THEN 'complete' ELSE status END`;
// The AUTHORITATIVE relevance facts of ADR 0219 decision 5, read for the Films one pick examined. UNKNOWN IS NOT FALSE: a fact that cannot be established is null, and a Film with a null fact is live.
// AIR-811 (ADR 0244 decision 5, owner choice O-1b): the facts are THREE-VALUED and scope-independent. `available` is `availabilityPriorityFacts` (catalog-enrichment-availability.js) by `film.id`, unknown also when not asked.
//  personal   true: a `watchlist_film` row, a `film_rated_admission` row, a KNOWN unsettled ADR 0232 occurrence of the Film, or (ADR 0264 option A) a Watchlist add observation while core is not yet usable.
//             false only when every table that could hold those facts was readable and holds none, or when (1)–(3) are absent and the only remaining add observation is for a Film whose core is already usable.
//             An unreadable add-observation source is unknown. Otherwise null (unknown).
//  available  the same three-valued fact as above.
//  `occurrences` is the outcome of the injected reader: {state:'absent'} | {state:'present', films:Set, complete} | {state:'unknown'} | null (no reader: unknown). The cohort is a
//  retained index key and no input of the class.
const NO_SUCH_TABLE=/no such table/i;
async function optionalTable(handle,sql,params){
 try{return {ok:true,rows:await many(handle,sql,params)};}
 catch(error){return NO_SUCH_TABLE.test(String(error?.message||error?.cause?.message||error))?{ok:true,rows:[],absent:true}:{ok:false,rows:[]};}
}
// ADR 0264 clause (4): indexed Watchlist add observation of a Film (letterboxd claim ⋈ ledger first-seen or change-row `added`). I7 listing evidence stays on the G1 Worker probe allowlist and is not named here. An unreadable source is unknown, never absent.
async function watchlistAddObservation(handle,filmIds){
 const json=JSON.stringify(filmIds);
 let claims;
 try{claims=await many(handle,"SELECT film_id, value AS lid FROM film_external_id WHERE scheme='letterboxd' AND trusted=1 AND conflicting=0 AND film_id IN (SELECT value FROM json_each(?))",[json]);}
 catch{return {ok:false,films:new Set()};}
 if(!claims.length)return {ok:true,films:new Set()};
 const lids=JSON.stringify([...new Set(claims.map(row=>row.lid))]);
 const [ledger,changed]=await Promise.all([
  optionalTable(handle,"SELECT lid FROM watchlist_admission_pending WHERE lid IN (SELECT value FROM json_each(?))",[lids]),
  optionalTable(handle,"SELECT DISTINCT lid FROM watchlist_change WHERE kind='added' AND lid IN (SELECT value FROM json_each(?))",[lids]),
 ]);
 if(!ledger.ok||!changed.ok){
  const known=new Set();
  if(ledger.ok)for(const row of ledger.rows)known.add(row.lid);
  if(changed.ok)for(const row of changed.rows)known.add(row.lid);
  return {ok:false,films:new Set(claims.filter(row=>known.has(row.lid)).map(row=>row.film_id))};
 }
 const observed=new Set([...ledger.rows.map(row=>row.lid),...changed.rows.map(row=>row.lid)]);
 return {ok:true,films:new Set(claims.filter(row=>observed.has(row.lid)).map(row=>row.film_id))};
}
// Indexed usable-core states for clause (4). `ready` ends the add-observation live window; `unsettled` is unknown; anything else keeps personal true.
async function addObservationCoreStates(handle,filmIds){
 const states=new Map();
 if(!filmIds.length)return {ok:true,states};
 try{
  const json=JSON.stringify(filmIds);
  const [claims,coreRows,metadata]=await Promise.all([
   many(handle,"SELECT DISTINCT film_id FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND trusted=1 AND conflicting=0 AND scheme IN ('tmdb','tmdb_tv','letterboxd')",[json]),
   many(handle,"SELECT film_id,"+EARNED_STATUS+" AS status FROM catalog_enrichment_state WHERE part='core' AND film_id IN (SELECT value FROM json_each(?))",[json]),
   many(handle,"SELECT film_id,year,runtime,synopsis,poster,url,genres_json FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))",[json]),
  ]);
  const aliased=new Set(claims.map(row=>row.film_id));
  const coreOf=new Map();
  for(const row of coreRows){if(!coreOf.has(row.film_id))coreOf.set(row.film_id,[]);coreOf.get(row.film_id).push({status:row.status});}
  const metaOf=new Map(metadata.map(row=>[row.film_id,row]));
  const fieldsOf=meta=>{
   const out={};
   for(const name of ['year','runtime','synopsis','poster','url']){const value=meta?.[name];out[name]=value===null||value===undefined?{status:'unknown'}:{status:'present',value};}
   let genres;try{genres=meta?JSON.parse(meta.genres_json):undefined;}catch{genres=undefined;}
   out.genres=genres===undefined||genres===null?{status:'unknown'}:{status:'present',value:genres};
   return out;
  };
  for(const id of filmIds){
   const rows=coreOf.get(id)||[],fields=fieldsOf(metaOf.get(id));
   const usable=['year','runtime','synopsis','poster','url','genres'].some(name=>fields[name]?.status==='present'&&usableCoreField(name,fields[name].value));
   const terminal=rows.filter(row=>row.status==='complete'||row.status==='complete_with_gaps');
   states.set(id,usableCoreReadiness({stableAlias:aliased.has(id),core:{rows:usable&&terminal.length?terminal:rows},fields}).state);
  }
  return {ok:true,states};
 }catch{return {ok:false,states};}
}
// The Films whose class the availability fact can change: a personal Film is live whatever it says, and so is a Film with an unknown personal fact.
const dependsOnAvailability=personal=>personal===false;
const classOf=fact=>priorityClass({personal:fact.personal,available:fact.available});
// The first slice of dependent Films a head search asks for; later slices are a whole page of the reader. Engineering default: a small first slice finds both heads of a mixed pick.
export const HEAD_FIRST_SLICE=12;
// The entries a pick must classify to know, for every kind of Film (`kindOf`), its next live and its next background one. `ordered` (due order) is walked once, slice by slice: a kind whose two heads are known is passed over, and only
// the whole of a kind proves that one of its classes is empty. In each kind every entry before a head is classified, so the heads are those of a whole classification. A pin that moves leaves every Film unknown, as one read of the
// whole pick would. Nothing is kept between picks.
export async function classifyToHeads(env,ordered,facts,kindOf=()=>'rest'){
 const read=openAvailabilityPriority(env),heads=new Map(ordered.map(entry=>[kindOf(entry),new Set()])),classified=[];
 const done=()=>[...heads.values()].every(found=>found.size===2);
 let at=0,size=HEAD_FIRST_SLICE;
 while(at<ordered.length&&!done()){
  const slice=[],asked=[];
  for(;at<ordered.length&&asked.length<size;at++){
   const entry=ordered[at];
   if(heads.get(kindOf(entry)).size===2)continue;
   slice.push(entry);
   if(dependsOnAvailability(facts.get(entry.filmId).personal))asked.push(entry.filmId);
  }
  const known=await read(asked);
  if(!known){for(const fact of facts.values())fact.available=null;return ordered;}
  for(const [id,available] of known)facts.get(id).available=available;
  for(const entry of slice){heads.get(kindOf(entry)).add(classOf(facts.get(entry.filmId)));classified.push(entry);}
  size=AVAILABILITY_PRIORITY_PAGE;
 }
 return classified;
}
export async function relevanceFacts(env,filmIds,{occurrences=null,availability=true}={}){
 const handle=database(env);
 const facts=new Map(filmIds.map(id=>[id,{personal:null,available:null}]));
 if(!filmIds.length)return facts;
 const json=JSON.stringify(filmIds);
 // A READ THAT FAILS IS NOT AN ABSENCE: the result keeps `ok:false` and every fact derived from it stays unknown (null), so an unreadable Watchlist or admission table can never become proof that a Film is not personal.
 const read=async(sql,params)=>{try{return {ok:true,rows:await many(handle,sql,params)};}catch{return {ok:false,rows:[]};}};
 const [watch,rated]=await Promise.all([
  read('SELECT film_id FROM watchlist_film WHERE film_id IN (SELECT value FROM json_each(?))',[json]),
  read('SELECT film_id FROM film_rated_admission WHERE film_id IN (SELECT value FROM json_each(?))',[json]),
 ]);
 // A list that was not read whole (longer than the bound, a page failed, an unresolved occurrence) is not the end of the evidence: the candidates' OWN verdict is looked up (`lookup`, one bounded call for the Films of this pick), so a
 // clean oversized list still proves absence for fact-less Films, and an unresolved identity or a materialization that is behind still leaves them unknown.
 let looked=null;
 if(occurrences?.state==='present'&&occurrences.complete!==true&&typeof occurrences.lookup==='function'){
  try{const got=await occurrences.lookup(filmIds);looked=got?.state==='present'?got:null;}catch{looked=null;}
 }
 const occurrenceFilms=occurrences?.state==='present'?new Set([...occurrences.films,...(looked?.films||[])]):new Set();
 const positive=new Set([...watch.rows,...rated.rows].map(row=>row.film_id));
 for(const id of filmIds)if(occurrenceFilms.has(id))positive.add(id);
 const occurrenceReadable=occurrences?.state==='absent'||(occurrences?.state==='present'&&(occurrences.complete===true||looked?.complete===true));
 let coreStates={ok:true,states:new Map()};
 const addObs=await watchlistAddObservation(handle,filmIds);
 const needCore=[...addObs.films].filter(id=>!positive.has(id));
 if(needCore.length)coreStates=await addObservationCoreStates(handle,needCore);
 const clause4Readable=addObs.ok&&coreStates.ok;
 const negativeReadable=watch.ok&&rated.ok&&occurrenceReadable&&clause4Readable; // a "not personal" claim needs every source of personal facts to have been readable
 for(const id of filmIds){
  const fact=facts.get(id);
  if(positive.has(id))fact.personal=true;
  else if(addObs.films.has(id)){
   const core=coreStates.states.get(id);
   fact.personal=core==='ready'?false:(core==='unsettled'||core==null?null:true);
   if(fact.personal===false&&!negativeReadable)fact.personal=null;
  }else fact.personal=negativeReadable?false:null;
 }
 // The availability fact is read LAST, by `film.id` (AIR-855, ADR 0248), and only for the Films whose class depends on it. A Film that is not asked keeps `available:null`.
 const asked=availability?filmIds.filter(id=>dependsOnAvailability(facts.get(id).personal)):[];
 for(const [id,available] of await availabilityPriorityFacts(handle,asked))facts.get(id).available=available;
 return facts;
}

// AIR-811 (ADR 0244 decision 6, owner choice O-2a; ADR 0281 adds the Diary Films behind them, ADR 0286 the recent adds): ADDRESSED selection of unfinished readiness obligations. The Films of KNOWN unsettled ADR 0232 occurrences are looked up BY `film_id` (not through the paged window). A Film is an
// OBLIGATION only while its FIRST readiness is outstanding (the canonical `usableCoreReadiness` derivation reads `not_ready`): due identity (`check_anchors`) or core work AND no terminal core with usable canonical fields. A Film that
// already earned a terminal core with usable fields is READY: a refresh, another source's due core row, credits and localization earn no precedence (the ordinary service still works them), and neither does an occurrence pending solely
// for availability. Backed-off rows, typed blockers (an identity disagreement, an owner lock) and redirected Films are not
// addressed either. Ordered by the occurrence's due time, then Film. Bounded by the page. -> [{filmId, personal:true, available:null, addressed:true}]
// `ignoreRetry`: the outstanding list (`outstandingWatchlistCore`) still counts a future `retry_at` as a first-core obligation. The pick keeps `ignoreRetry` off, so a backed-off Film is not fetched.
// ADR 0281: the bounds of a Diary obligation. Only a viewing FIRST observed within a day (history and imports keep their original observation time), read from the newest `DIARY_TAIL` stored viewings only (rowid order,
// so the cost does not grow with history), at most `DIARY_WINDOW` Films, and only until the Film's core work has failed `DIARY_FAST_ATTEMPTS` times in a row (transport or throw), after which it is ordinary work.
export const DIARY_OUTSTANDING_MS=10*60000;
export const DIARY_FRESH_MS=24*3600000;
export const DIARY_TAIL=100;
export const DIARY_WINDOW=10;
export const DIARY_FAST_ATTEMPTS=3;
// The Diary Films with first-core work, derived from the facts and nothing stored. Only a `due` core row or a pending anchor check counts: a core that failed and waits for repair goes back to the ordinary service.
// -> [{filmId, dueAt}], newest observation first. An unreadable source selects nothing (the ordinary service still works the Film).
async function diaryCoreWork(handle,{now,until,skip}){
 try{
  const rows=await many(handle,`SELECT v.film_id AS film_id,MAX(v.first_observed_at) AS seen FROM (SELECT film_id,first_observed_at FROM personal_viewing ORDER BY rowid DESC LIMIT ${DIARY_TAIL}) v WHERE v.first_observed_at>? AND v.film_id NOT IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM catalog_enrichment_state s WHERE s.film_id=v.film_id AND s.held=0 AND COALESCE(s.retry_at,'')<=? AND ((s.part='film' AND s.status='active' AND s.reason='check_anchors') OR (s.part='core' AND s.status='due' AND NOT ${REFRESH('s.')} AND NOT ${LOCKED_CORE})) AND NOT ${DISAGREES}) AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_state t WHERE t.film_id=v.film_id AND t.part IN ('core','film') AND t.transport_streak>=${DIARY_FAST_ATTEMPTS} AND t.status IN ('due','deferred_repair','active')) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=v.film_id) GROUP BY v.film_id ORDER BY seen DESC,v.film_id`,[new Date(Date.parse(now)-DIARY_FRESH_MS).toISOString(),JSON.stringify([...skip]),until]);
  return rows.map(row=>({filmId:row.film_id,dueAt:row.seen}));
 }catch{return [];}
}
// ADR 0286: a recent Watchlist add stays addressed for its titles and credits after its showings receipt settled. Derived from the change facts and nothing stored: a `letterboxd` id `added` by a snapshot committed inside
// RECENT_ADD_MS (the 72 h of the source fallback, so every gate that fallback opens is behind it) that is still a member. Bounded: the newest RECENT_ADD_SNAPSHOTS versions, RECENT_ADD_CHANGES changes and the page of Films,
// newest first. An unreadable source selects nothing (the ordinary service still works the Film). -> [{filmId, dueAt}]
export const RECENT_ADD_MS=72*3600000;
export const RECENT_ADD_SNAPSHOTS=50;
export const RECENT_ADD_CHANGES=200;
async function recentAdds(handle,{now,limit}){
 try{
  const rows=await many(handle,`SELECT e.film_id AS film_id,MAX(a.seen) AS seen FROM (SELECT c.lid AS lid,s.committed_at AS seen FROM (SELECT snapshot_id,version,committed_at FROM watchlist_snapshot ORDER BY version DESC LIMIT ${RECENT_ADD_SNAPSHOTS}) s CROSS JOIN watchlist_change c ON c.snapshot_id=s.snapshot_id AND c.kind='added' WHERE s.committed_at>? ORDER BY s.version DESC,c.lid LIMIT ${RECENT_ADD_CHANGES}) a CROSS JOIN film_external_id e ON e.scheme='letterboxd' AND e.value=a.lid AND e.trusted=1 AND e.conflicting=0 WHERE EXISTS (SELECT 1 FROM watchlist_current cur JOIN watchlist_snapshot v ON v.version=cur.version JOIN watchlist_member m ON m.snapshot_id=v.snapshot_id WHERE cur.id=1 AND m.lid=a.lid) GROUP BY e.film_id ORDER BY seen DESC,e.film_id LIMIT ?`,[new Date(Date.parse(now)-RECENT_ADD_MS).toISOString(),limit]);
  return rows.map(row=>({filmId:row.film_id,dueAt:row.seen}));
 }catch{return [];}
}
export async function addressedFilms(env,{now,occurrences,skip=new Set(),limit=BUDGET.window,ignoreRetry=false}){
 const handle=database(env);
 const occurrenceItems=occurrences?.state==='present'?occurrences.ordered||[]:[];
 const added=await recentAdds(handle,{now,limit});
 const recent=new Set(added.map(item=>item.filmId)),known=new Set(occurrenceItems.map(item=>item.filmId));
 // unsettled occurrences first, in their own order; then the recent adds no occurrence lists any more, newest first
 const listed=[...occurrenceItems,...added.filter(item=>!known.has(item.filmId))];
 const ids=listed.map(item=>item.filmId).filter(id=>!skip.has(id));
 let rows=[];
 if(ids.length){
  try{
   const retrySql=ignoreRetry?'':'AND COALESCE(s.retry_at,\'\')<=?';
   rows=await many(handle,`SELECT DISTINCT s.film_id AS film_id FROM catalog_enrichment_state s WHERE s.film_id IN (SELECT value FROM json_each(?)) AND s.held=0 ${retrySql} AND ((s.part='film' AND s.status='active' AND s.reason='check_anchors') OR (s.part='core' AND s.status IN ('due','deferred_repair') AND NOT ${REFRESH('s.')} AND NOT ${LOCKED_CORE})) AND NOT ${DISAGREES} AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.film_id)`,ignoreRetry?[JSON.stringify(ids)]:[JSON.stringify(ids),now]);
  }catch{rows=[];}
 }
 // A Diary Film stays outstanding only while its next attempt is near.
 const diary=await diaryCoreWork(handle,{now,until:ignoreRetry?new Date(Date.parse(now)+DIARY_OUTSTANDING_MS).toISOString():now,skip});
 // Readiness is the ONE canonical derivation (ADR 0244 decision 7, `usableCoreReadiness`), evaluated per candidate from indexed facts keyed by `film.id`: a stable alias, the `core` rows across sources and the usable fields. A terminal
 // core row alone is not readiness: terminal-but-empty metadata with another core still due stays an obligation, while a ready Film with only a refresh or another source's due core row earns no precedence. An unreadable fact is unsettled
 // and never selects (the ordinary service still works the Film).
 const candidates=[...new Set([...rows.map(row=>row.film_id),...diary.map(item=>item.filmId)])];
 const due=new Set();
 if(candidates.length){
  try{
   const json=JSON.stringify(candidates);
   const [claims,coreRows,metadata,anchorRows]=await Promise.all([
    many(handle,"SELECT DISTINCT film_id FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND trusted=1 AND conflicting=0 AND scheme IN ('tmdb','tmdb_tv','letterboxd')",[json]),
    many(handle,"SELECT film_id,source,"+EARNED_STATUS+" AS status,json_extract(film_json,'$.coverage.anchorDigest') AS coverage_digest,json_extract(film_json,'$.coverage.absent') AS coverage_absent FROM catalog_enrichment_state WHERE part='core' AND film_id IN (SELECT value FROM json_each(?))",[json]),
    many(handle,"SELECT film_id,year,runtime,synopsis,poster,url,genres_json FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))",[json]),
    many(handle,"SELECT e.film_id,e.scheme,e.value,e.trusted,e.conflicting,EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme=e.scheme AND o.value=e.value AND o.trusted=1 AND o.film_id<>e.film_id) AS other_owner,EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE e.scheme='tmdb' AND r.film_id=e.film_id AND r.movie_id=e.value AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)) AS retired FROM film_external_id e WHERE e.film_id IN (SELECT value FROM json_each(?)) AND e.scheme IN ('tmdb','tmdb_tv','letterboxd') AND e.trusted=1",[json]),
   ]);
   const aliased=new Set(claims.map(row=>row.film_id)),metaOf=new Map(metadata.map(row=>[row.film_id,row]));
   const coreOf=new Map();
   for(const row of coreRows){if(!coreOf.has(row.film_id))coreOf.set(row.film_id,[]);coreOf.get(row.film_id).push({status:row.status,source:row.source,digest:row.coverage_digest,absent:row.coverage_absent});}
   const anchorsOf=new Map();
   for(const row of anchorRows){if(!anchorsOf.has(row.film_id))anchorsOf.set(row.film_id,[]);anchorsOf.get(row.film_id).push({scheme:row.scheme,value:row.value,trusted:row.trusted,conflicting:row.conflicting,otherOwner:!!row.other_owner,retired:!!row.retired});}
   // TYPED SOURCE ABSENCE (ADR 0244 decision 7) from the evidence the producer already persists: each settled core row carries `coverage:{anchorDigest, absent:[field]}` in its film_json. A raw NULL is typed absence of a field only when
   // EVERY applicable core source (the sources of the CURRENT anchors) settled terminally under the CURRENT anchor digest AND reported that field `absent`. A missing, stale (other digest), unsupported or unreadable note is unknown.
   const typedAbsent=async(rows,anchors)=>{
    try{
     const computed=computeAnchors(anchors||[]);
     const sources=applicableSources(computed).filter(source=>source!=='wikidata');
     if(!sources.length)return new Set();
     const digest=await anchorDigest(computed);
     let common=null;
     for(const source of sources){
      const row=rows.find(item=>item.source===source&&(item.status==='complete'||item.status==='complete_with_gaps'));
      if(!row||row.digest!==digest)return new Set();
      let absent;try{absent=typeof row.absent==='string'?JSON.parse(row.absent):row.absent;}catch{return new Set();}
      if(!Array.isArray(absent))return new Set();
      common=common===null?new Set(absent):new Set([...common].filter(name=>absent.includes(name)));
     }
     return common||new Set();
    }catch{return new Set();}
   };
   const fieldOf=(meta,absent)=>{
    const out={};
    const unproved=name=>absent.has(name)?{status:'absent',typedAbsence:true}:{status:'unknown'}; // a raw NULL is NOT explicit-null provenance (ADR 0214): unknown unless the producer's current-anchor coverage proves the absence
    for(const name of ['year','runtime','synopsis','poster','url']){const value=meta?.[name];out[name]=value===null||value===undefined?unproved(name):{status:'present',value};}
    let genres=null;try{genres=meta?JSON.parse(meta.genres_json):null;}catch{genres=undefined;}
    out.genres=genres===undefined?{status:'unknown'}:genres===null?unproved('genres'):{status:'present',value:genres};
    return out;
   };
   for(const id of candidates){
    const rows=coreOf.get(id)||[],fields=fieldOf(metaOf.get(id),await typedAbsent(rows,anchorsOf.get(id)));
    // FIRST readiness versus REFRESH: a Film that already earned a terminal core with usable canonical fields is ready; another due core row is a refresh and earns no precedence. An incomplete initial core (no terminal core, or
    // terminal but unusable fields with core still due) stays an obligation. The verdict is the canonical derivation's; the only choice here is which core rows speak for readiness.
    const terminal=rows.filter(row=>row.status==='complete'||row.status==='complete_with_gaps');
    const typedAll=['year','runtime','synopsis','poster','url','genres'].every(name=>fields[name]?.typedAbsence===true);
    const usable=['year','runtime','synopsis','poster','url','genres'].some(name=>fields[name]?.status==='present'&&usableCoreField(name,fields[name].value));
    const state=usableCoreReadiness({stableAlias:aliased.has(id),core:{rows:(usable||typedAll)&&terminal.length?terminal:rows},fields}).state;
    if(state==='not_ready')due.add(id);
   }
  }catch{return [];}
 }
 // ADR 0279: an unsettled occurrence whose TMDB or Wikidata title was never fetched is addressed too, behind every first-core obligation. Not for `ignoreRetry`: that list holds first cores only.
 const titles=new Set();
 if(!ignoreRetry&&ids.length){
  // ADR 0286: the credits of a recent add are addressed with its titles; a parked (future retry), held or needs_attention row is not
  try{for(const row of await many(handle,`SELECT DISTINCT s.film_id AS film_id FROM catalog_enrichment_state s WHERE s.film_id IN (SELECT value FROM json_each(?)) AND ((s.part='localization' AND s.source IN ('tmdb','wikidata') AND s.source_version IS NULL) OR (s.part='credits' AND s.film_id IN (SELECT value FROM json_each(?)))) AND s.status IN ('due','deferred_repair') AND NOT ${REFRESH('s.')} AND s.held=0 AND COALESCE(s.retry_at,'')<=? AND NOT ${DISAGREES} AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.film_id)`,[JSON.stringify(ids),JSON.stringify([...recent]),now]))if(!due.has(row.film_id))titles.add(row.film_id);}catch{/* the ordinary service still fetches them */}
 }
 const wanted=item=>!skip.has(item.filmId);
 // Watchlist obligations first, whole; the Diary follows and never stands before a Watchlist Film.
 const watchlist=[...listed.filter(item=>due.has(item.filmId)&&wanted(item)),...listed.filter(item=>titles.has(item.filmId)&&wanted(item))];
 const taken=new Set(watchlist.map(item=>item.filmId));
 return [...watchlist,...diary.filter(item=>due.has(item.filmId)&&!taken.has(item.filmId)).slice(0,DIARY_WINDOW).map(item=>({...item,diary:true}))].slice(0,limit).map(item=>({filmId:item.filmId,dueSince:item.dueAt??now,personal:true,available:null,addressed:true,...(item.diary?{diary:true}:{}),...(recent.has(item.filmId)?{recent:true}:{})}));
}
// The first-core obligations the drain retries on the next tick (`deferFilm` `nextTick`, and a transport outcome with `immediate`); ordinary Films keep the 1/5/15 minute ladder. A Watchlist first core stays outstanding
// while it is backed off; a Diary one (ADR 0281) only while its next attempt is within ten minutes. Availability-only pending (usable core already present) is not one, nor is a listed occurrence with no enrichment row.
// -> same shape as addressedFilms.
export async function outstandingWatchlistCore(env,{now,occurrences,limit=BUDGET.window}){
 try{return (await addressedFilms(env,{now,occurrences,skip:new Set(),limit,ignoreRetry:true})).map(item=>({...item,missing:false}));}catch{return [];}
}
// The occurrence reader is injected (the Worker bundle cannot import the ADR 0232 module here): `registerOccurrenceReader` is called ONCE by the Worker at load, so every caller (the drain, the wake, the safety net) reads
// the same capability; a drain option overrides it for a test. The reader receives the CALLER'S handle as its second argument, so a read made inside a run is charged to that run's statement accounting.
let registeredReader=null;
export function registerOccurrenceReader(reader){registeredReader=typeof reader==='function'?reader:null;}
export const occurrenceReader=()=>registeredReader;
// The reader's outcome, normalised: {state:'absent'} | {state:'present', films:Set, ordered:[{filmId,dueAt}], complete, next} | {state:'unknown'}. No reader, a failed reader or a thrown error is unknown. `complete` is true only when
// EVERY pending occurrence was read AND resolved to exactly one surviving Film AND the acknowledgement materialization is not behind (anything else leaves a Film that is not listed UNKNOWN, never absent). `next` is the keyset
// cursor of the next page of a long list (null on the last page).
export async function readOccurrences(reader,{limit=BUDGET.window,after=null,source=null,filmIds=null}={}){
 if(typeof reader!=='function')return {state:'unknown'};
 let out;
 try{out=await reader(filmIds?{limit,after,filmIds}:{limit,after},source);}catch{return {state:'unknown'};}
 if(!out||out.ok!==true)return {state:'unknown'};
 if(out.present===false)return {state:'absent'};
 if(!Array.isArray(out.films))return {state:'unknown'};
 return {state:'present',films:new Set(out.films.map(item=>item.filmId)),ordered:out.films,complete:out.complete===true,next:out.next??null,clean:out.unresolved===0&&out.materialized===true};
}
// The whole list, bounded: pages are read from the start until the list ends or `maxPages` pages were read (every page counted against the caller's handle). `complete` is true only when the list ENDED, every page was clean (nothing
// unresolved, materialization not behind) and the first page started at the head, so a multi-page list that is fully readable is complete too and its no-fact Films are proven absent, not unknown. A page that fails after the first
// makes the whole read unknown; a list longer than the bound stays incomplete (`next` is the continuation) and its unlisted Films stay unknown.
export async function readAllOccurrences(reader,{limit=BUDGET.window,source=null,maxPages=MAX_PAGES,after:start=null}={}){
 let after=start,clean=true,ended=false,failed=false;
 const ordered=[];
 const lookup=ids=>readOccurrences(reader,{filmIds:ids,source});
 for(let page=0;page<maxPages;page++){
  const got=await readOccurrences(reader,{limit,after,source});
  if(got.state!=='present'){
   if(page===0)return got;
   failed=true;break; // a later page failed: the positives already read are kept, absence stays unknown and the continuation is where it failed
  }
  if(page===0&&got.next===null)return {...got,lookup};
  ordered.push(...got.ordered);clean=clean&&got.clean;
  after=got.next;
  if(after===null){ended=true;break;}
 }
 return {state:'present',films:new Set(ordered.map(item=>item.filmId)),ordered,complete:ended&&clean&&start===null&&!failed,next:ended?null:after,clean:clean&&!failed,lookup};
}

// Due Films, by INDEXED PAGING. Per cohort a pick pages the two partial indexes of migration 0047 (runnable part rows, and Films that still need their anchor check), each as a fresh and a ripe range (AIR-816, see RANGES), plus the occupancy-gap credits stream of ADR 0269 Decision 4 (not in those indexes; 405 terminals at the 21 Dec 2026 census, no new migration in this slice) in index/keyset order over (run-after time, due since, Film, part, source, slot). A page reads at most `window` index rows; the rows read ARE the examined work (reported exactly), whatever the filters then do to them, so a head of blocked rows, of
// repeated slots of one Film or of Films skipped in this run can neither hide the rows behind it nor make the work unbounded: paging goes on (at most MAX_PAGES pages per range) until `window` distinct runnable Films are found.
// A backed-off item has its run-after time in the future, so it is not in the scanned range at all. The authoritative facts are read only for the Films found. Rows held back by an owner lock or an identity disagreement are
// returned in `blocked` so the drainer can defer them DURABLY (they then leave the head). -> {live, background, blocked, examined:{live,history}, pages, preferMarked}, oldest first within a class except the temporary catch-up marked preference.
export const MAX_PAGES=4;
// The units an addressed pick may run: identity (the anchor check), the required core and, right after it, the titles (ADR 0279: showings are not judged absent before the TMDB and Wikidata titles are known). Credits and every other due row stay due for the ordinary service.
export const ADDRESSED_PARTS=Object.freeze(['core','localization']);
// ADR 0286: a recent Watchlist add runs its credits in the addressed pick too, so nothing of it waits behind the backlog.
export const RECENT_ADD_PARTS=Object.freeze(['core','localization','credits']);
// AIR-816: the live-class facts that can be stated in SQL (Watchlist member, rated admission, a show attached to the Film in the pinned published generation).
const LIVE_FACT="(EXISTS (SELECT 1 FROM watchlist_film w WHERE w.film_id=s.film_id) OR EXISTS (SELECT 1 FROM film_rated_admission a WHERE a.film_id=s.film_id) OR EXISTS (SELECT 1 FROM published_epg_show h WHERE h.canonical_film_id=s.film_id AND h.programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open')))";
const CORE_WHERE=RUNNABLE_PART_WHERE+" AND +s.part='core' AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_state t WHERE t.film_id=s.film_id AND t.part='core' AND (t.status IN ('complete','complete_with_gaps') OR (t.status<>'not_applicable' AND "+REFRESH('t.')+")))";
const STREAMS=Object.freeze({
 runnable:{where:RUNNABLE_PART_WHERE,key:'COALESCE(s.retry_at,\'\'),s.due_since,s.film_id,s.part,s.source,s.slot',cursor:['','','','','',0],extra:`, ${LOCKED_CORE} AS locked, ${DISAGREES} AS disagree`},
 occupancy:{where:OCCUPANCY_PART_WHERE+" AND "+notRemoved('s.film_id'),key:'COALESCE(s.retry_at,\'\'),s.due_since,s.film_id,s.part,s.source,s.slot',cursor:['','','','','',0],extra:`, ${LOCKED_CORE} AS locked, ${DISAGREES} AS disagree`},
 anchor:{where:ANCHOR_WHERE,key:'COALESCE(s.retry_at,\'\'),s.due_since,s.film_id',cursor:['','',''],extra:', 0 AS locked, 0 AS disagree'},
 // ADR 0280: the due core rows of Films that have no terminal core, read from the runnable index with its own window, so an old credits or translation backlog cannot hide them behind the runnable head.
 core:{where:CORE_WHERE,key:'COALESCE(s.retry_at,\'\'),s.due_since,s.film_id,s.part,s.source,s.slot',cursor:['','','','','',0],extra:`, ${LOCKED_CORE} AS locked, ${DISAGREES} AS disagree`},
 // AIR-816: the core window holds rows of both classes, and the class is chosen after the read, so a long background head hid every live Film that lacks core. Read only when the core window of that range came back full.
 coreLive:{where:CORE_WHERE+' AND '+LIVE_FACT,key:'COALESCE(s.retry_at,\'\'),s.due_since,s.film_id,s.part,s.source,s.slot',cursor:['','','','','',0],extra:`, ${LOCKED_CORE} AS locked, ${DISAGREES} AS disagree`},
});
// AIR-816 (ADR 0244 decision 5 as amended 2026-12-22): `retry_at` decides WHEN a deferred item is eligible again, never its place. Both partial indexes start with COALESCE(retry_at,''), so one scan from the head serves every
// never-deferred row before any row that was deferred once, however long ago its retry passed: with more never-deferred Films than the window, a deferred Film was never read. Each indexed stream is therefore read as two ranges of the
// same index, each with its own window, page budget and cursor, and the merge by `due_since` below places them in one order:
//   fresh  no retry time: the oldest `due_since` first. The retry column is a constant here, so the key and the cursor drop it (with it the planner sorts the whole range);
//   ripe   a retry time that has passed: the earliest retry first. The cursor starts at '0', above the empty key and below every ISO time. The planner takes no lower bound from a row value that starts with an indexed
//          expression, so the bound on the retry column is stated on its own; without it every page would walk the whole fresh range first.
// The occupancy stream's terminal rows carry no retry time (`deferFilm` and the source outcomes write it only on due rows), so it stays one range; its partial index is migration 0100 (AIR-946), without it the pick scans the table.
const RETRY_KEY="COALESCE(s.retry_at,'')";
const RANGES=Object.freeze({
 fresh:{where:RETRY_KEY+"=''",bounds:()=>[],key:stream=>stream.key.slice(RETRY_KEY.length+1),start:stream=>stream.cursor.slice(1),at:cursor=>cursor.slice(1)},
 ripe:{where:RETRY_KEY+'<=? AND '+RETRY_KEY+'>=?',bounds:(now,cursor)=>[now,cursor[0]],key:stream=>stream.key,start:stream=>['0',...stream.cursor.slice(1)],at:cursor=>cursor},
 all:{where:RETRY_KEY+'<=?',bounds:now=>[now],key:stream=>stream.key,start:stream=>stream.cursor,at:cursor=>cursor},
});
const rangesOf=stream=>stream===STREAMS.occupancy?['all']:['fresh','ripe'];
const streamName=stream=>stream===STREAMS.anchor?'anchor':stream===STREAMS.occupancy?'occupancy':stream===STREAMS.core?'core':stream===STREAMS.coreLive?'core_live':'runnable';
const byDueSince=(a,b)=>a.dueSince<b.dueSince?-1:a.dueSince>b.dueSince?1:a.filmId<b.filmId?-1:1;
function orderDueEntries(entries,preferMarked){
 if(!preferMarked)return [...entries].sort(byDueSince);
 return [...entries].sort((a,b)=>(b.marked?1:0)-(a.marked?1:0)||byDueSince(a,b));
}
// `availability` says how much of the by-film fact a caller needs (AIR-855). 'all' (the default): every Film is classified. 'heads' (the drain's pick): `live`, `background` and the two `core` lists hold the Films classified until the heads the
// drain takes are known, so each has the head and the emptiness of the whole classification, per kind of Film, and nothing else is promised. 'none' (the runnable check): nothing is read and only the total of the lists means anything.
// RANGE EXHAUSTED is distinguished from PAGE BUDGET EXHAUSTED: `incomplete` is true when a stream stopped at its page budget with more of its range unread and found nothing, so "nothing found" is not "nothing there". The caller keeps a
// `cursors` map for the run: an incomplete stream continues from its cursor at the next pick (real forward progress past a head of rows that are not runnable), and a stream that found work or exhausted its range starts again at its head.
export async function dueFilms(env,{now,window=BUDGET.window,skip=new Set(),addressedSkip=new Set(),maxPages=MAX_PAGES,cursors=null,occurrences=null,availability='all'}){
 const handle=database(env);
 const examined={live:0,history:0},picked=new Map(),coreOnly=new Map(),blocked=[]; // `coreOnly`: the heads of the core stream, never merged into the ordinary window
 const coreFull=new Set(); // the cohort ranges whose core window did not reach the end of the range
 let pages=0,incomplete=false;
 for(const cohort of ['live','history']){
  for(const stream of Object.values(STREAMS))for(const rangeName of rangesOf(stream)){
   if(stream===STREAMS.coreLive&&!coreFull.has(cohort+':'+rangeName))continue;
   const corePreference=stream===STREAMS.core||stream===STREAMS.coreLive;
   const range=RANGES[rangeName],key=range.key(stream);
   const cursorKey=[cohort,streamName(stream),rangeName].join(':');
   const fromAnchor=stream===STREAMS.anchor;
   let cursor=cursors?.get(cursorKey)||range.start(stream),found=0,exhausted=false;
   for(let page=0;page<maxPages&&found<window;page++){
    const tuple=cursor.map(()=>'?').join(',');
    const rows=await many(handle,`SELECT r.*, ${ACTIVE_SQL} AS enabled FROM (SELECT s.film_id AS film_id,s.part AS part,s.source AS source,s.slot AS slot,s.due_since AS due_since,s.retry_at AS retry_at,COALESCE(s.retry_at,'') AS ra${stream.extra} FROM catalog_enrichment_state s WHERE s.cohort=? AND ${stream.where} AND ${range.where} AND (${key})>(${tuple}) ORDER BY ${key} LIMIT ?) AS r ORDER BY r.ra,r.due_since,r.film_id,r.part,r.source,r.slot`,[cohort,...range.bounds(now,cursor),...cursor,window]);
    pages++;if(!corePreference)examined[cohort]+=rows.length;
    const into=corePreference?coreOnly:picked;
    for(const row of rows){
     if(!Number(row.enabled)||skip.has(row.film_id))continue; // an inactive control holds the work; a Film skipped in this run stays out of the run
     if(Number(row.disagree)||Number(row.locked)){blocked.push({filmId:row.film_id,part:row.part,why:Number(row.disagree)?'identity_disagreement':'owner_locked'});continue;}
     const known=into.get(row.film_id);
     if(!known){ // DISTINCT Films: the repeated slots of one Film are one Film
      found++;
      into.set(row.film_id,{filmId:row.film_id,dueSince:row.due_since,marked:fromAnchor,core:fromAnchor||row.part==='core'});
     }else{
      if(row.due_since<known.dueSince)known.dueSince=row.due_since;
      if(fromAnchor)known.marked=true;
      if(fromAnchor||row.part==='core')known.core=true;
     }
    }
    if(rows.length<window){exhausted=true;break;} // the index range is exhausted
    const last=rows[rows.length-1];
    cursor=range.at(stream===STREAMS.anchor?[last.ra,last.due_since,last.film_id]:[last.ra,last.due_since,last.film_id,last.part,last.source,Number(last.slot)]);
   }
   // the core stream is a preference over rows the runnable stream also reads: it keeps no cursor and never makes a pick `incomplete`
   if(corePreference){if(stream===STREAMS.core&&!exhausted)coreFull.add(cohort+':'+rangeName);continue;}
   if(!exhausted&&found===0){incomplete=true;cursors?.set(cursorKey,cursor);}else cursors?.delete(cursorKey);
  }
 }
 // a Film of the ordinary window whose core row lies outside that window still lacks core
 for(const [filmId] of coreOnly)if(picked.has(filmId)){picked.get(filmId).core=true;coreOnly.delete(filmId);}
 const preferMarked=picked.size>0&&await catchupMarkedPreference(env);
 const facts=await relevanceFacts(handle,[...picked.keys(),...coreOnly.keys()],{occurrences,availability:availability==='all'});
 // ADR 0280: "lacks core" is derived from the state rows: a due core row or a pending anchor check, and no terminal core of any source.
 {
  const candidates=[...picked.values()].filter(item=>item.core).map(item=>item.filmId); // the core stream excludes terminal cores itself
  if(candidates.length)for(const row of await many(handle,"SELECT DISTINCT film_id FROM catalog_enrichment_state WHERE film_id IN (SELECT value FROM json_each(?)) AND part='core' AND (status IN ('complete','complete_with_gaps') OR (status<>'not_applicable' AND "+REFRESH('')+"))",[JSON.stringify(candidates)]))picked.get(row.film_id).core=false;
 }
 const out={live:[],background:[],blocked,examined,pages,incomplete,addressed:[],preferMarked,core:{live:[],background:[]}};
 const ordered=orderDueEntries([...picked.values(),...coreOnly.values()],preferMarked);
 // The three kinds of Film the drain takes a separate head from in each class (ADR 0280): the core stream's own, the window's Films that lack core, and the others.
 const kindOf=entry=>coreOnly.has(entry.filmId)?'stream':entry.core?'lacking':'rest';
 for(const entry of availability==='heads'?await classifyToHeads(handle,ordered,facts,kindOf):ordered){
  const fact=facts.get(entry.filmId);
  (coreOnly.has(entry.filmId)?out.core:out)[classOf(fact)].push({filmId:entry.filmId,dueSince:entry.dueSince,personal:fact.personal,available:fact.available,...(entry.core?{core:true}:{})});
 }
 // AIR-811 (O-2a): addressed obligations are selected by film_id AHEAD of the window; the caller works them first and then continues with the ordinary classes in the same pick (work-conserving).
 out.addressed=await addressedFilms(handle,{now,occurrences,skip:new Set([...skip,...addressedSkip]),limit:window});
 return out;
}
// A new code version is a repair event: deferred repairable items of an OLDER version are pending a wake even while their retry is in the future. The reconcile counts this as runnable work, so a deploy alone starts the
// drainer that performs the wake; an item attempted by the running version records that version and is no longer pending.
export async function repairPending(env){
 return !!await one(database(env),"SELECT 1 FROM catalog_enrichment_state WHERE status='deferred_repair' AND failure_class='repairable' AND retry_at IS NOT NULL AND COALESCE(code_version,'')<>? LIMIT 1",[CODE_VERSION]);
}
// The publication hold, which every caller of `epgPublicationWindow` obeys, has two sources: an EPG publication and the census window. First the narrow EPG yield (ADR 0219 decision 6, P4 = B). The evidence that an EPG publication or seal phase is ACTIVE AND PROGRESSING comes from the publication's OWN durable claim, read at the write boundary:
//   - a stage of the published EPG (`published_epg_stage`) that is `loading` or `validated` and whose publisher claim is still live (`claim_expires_at` ahead; the publisher renews it with every chunk, so a publisher that stopped
//     renewing stops holding enrichment within the contract's own claim TTL);
//   - the EPG-held resolver lease (`discovery_lease` with `holder_kind = 'epg'` and an expiry ahead).
// The `held` cutover marker of the published EPG authority is NOT a hold: it is an owner-gated authority state with no publisher and no heartbeat, so it could hold enrichment forever; the authority fences of the canonical writers still
// apply to every write. A stage whose claim expired (a stalled publisher), a published stage, a Discovery-held lease, no row and an unreadable row are NOT a hold: a failed or stalled EPG never holds enrichment and no timeout is
// invented. The EPG hold ends the moment that state changes: its `until` is only the claim or lease expiry, the latest it can last. -> {until: ms, evidence} or null.
// The second source is the CENSUS WINDOW (ADR 0219 amendment of 2026-12-27, temporary: remove it once the hourly census is cheap): UTC minutes 08:00-11:59 of every hour, when the hourly tick (cron `8 * * * *`) runs its prediction queue census, about a million rows read, which D1 could not serve beside the drains
// (production, 2026-12-27: 5 census failures in 11 ticks). Clock only: no read and no state. Its end is known, so `until` is that end and not a recheck interval. `CENSUS_WINDOW` moves with that cron.
export const CENSUS_WINDOW=Object.freeze({fromMs:8*60000,toMs:12*60000});
function censusWindow(nowMs){
 const into=nowMs%3600000;
 return into>=CENSUS_WINDOW.fromMs&&into<CENSUS_WINDOW.toMs?{until:nowMs-into+CENSUS_WINDOW.toMs,evidence:'census_window'}:null;
}
export const EPG_RECHECK_MS=15000;
export const HOLD_CACHE_MS=5000;
export async function epgPublicationWindow(env,nowMs){
 const census=censusWindow(nowMs);
 if(census)return census;
 const handle=database(env);
 const probe=async(sql,params=[])=>{try{return await one(handle,sql,params);}catch{return null;}};
 const stage=await probe("SELECT MAX(claim_expires_at) AS expiresAt FROM published_epg_stage WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL AND claim_expires_at>?",[nowMs]);
 if(Number.isFinite(Number(stage?.expiresAt))&&Number(stage.expiresAt)>nowMs)return {until:Math.min(Number(stage.expiresAt),nowMs+EPG_RECHECK_MS),evidence:'epg_stage'};
 const lease=await probe("SELECT expires_at AS expiresAt FROM discovery_lease WHERE id=1 AND lease_id IS NOT NULL AND holder_kind='epg'");
 const until=Number(lease?.expiresAt);
 return Number.isFinite(until)&&until>nowMs?{until:Math.min(until,nowMs+EPG_RECHECK_MS),evidence:'epg_lease'}:null;
}
// Durable per-item deferral after a contention or authority-fence failure: a SHORT bounded backoff on the Film's due rows (1, 5, 15 minutes, then hourly; ADR 0098 tiers), guarded by the lease and the control generation. It sets no
// pending_since, consumes no failure and sets no cooldown: the 72 h fallback never counts a local failure. The Film resumes by itself when the retry is due.
// `nextTick` (Watchlist first-core): retry_at is now, so the next C1 tick can fetch again inside the ten-minute Sync ceiling. Ordinary Films keep the ladder.
export const DEFER_MINUTES=Object.freeze([1,5,15,60]);
export async function deferFilm(env,{filmId,leaseId,generation,now,nextTick=false,priorStreak=0,memo={}}){
 // `memo` keeps the streak of the first successful read, so a retry after a write whose answer was lost does not count the same failure twice.
 const row=memo.row??=await one(database(env),"SELECT MAX(transport_streak) AS streak FROM catalog_enrichment_state WHERE film_id=? AND ((status IN ('due','deferred_repair') AND part<>'film') OR (part='film' AND reason='check_anchors'))",[filmId]);
 const streak=Math.max(Number(row?.streak??0),priorStreak)+1;
 const delayMin=nextTick?0:DEFER_MINUTES[Math.min(streak-1,DEFER_MINUTES.length-1)];
 const retryAt=new Date(Date.parse(now)+delayMin*60000).toISOString();
 const guard=await repairGuard(null,leaseId,generation,now);
 await database(env).prepare(`UPDATE catalog_enrichment_state SET transport_streak=?,retry_at=?,updated_at=? WHERE film_id=? AND ((part<>'film' AND status IN ('due','deferred_repair')) OR (part='film' AND reason='check_anchors')) AND ${guard.sql}`).bind(streak,retryAt,now,filmId,...guard.params).run();
 return retryAt;
}
// AIR-1290: the storage that failed the Film usually refuses the deferral too, and an unwritten backoff lets the next instance pick the same Film again. The write is retried after growing waits under the same lease and control guards.
// Engineering default. Bounded: an outage longer than these waits still leaves the Film undeferred, and that is logged. -> boolean
export const DEFER_RETRY_MS=Object.freeze([2000,8000,20000]);
async function deferFilmDurably(env,{clock,sleep,tick,...args}){
 const memo={};
 for(let attempt=0;;attempt++){
  try{await deferFilm(env,{...args,now:clock(),memo});return true;}
  catch(error){
   if(attempt>=DEFER_RETRY_MS.length){
    console.warn(JSON.stringify({event:'catalog_enrichment_defer_failed',filmId:args.filmId,class:filmFailure(error).class,attempts:attempt+1,tick}));
    return false;
   }
  }
  await sleep(DEFER_RETRY_MS[attempt]);
  try{await renewLease(env,{leaseId:args.leaseId,now:clock()});}catch{/* the write guard still requires a live lease */}
 }
}
// Rows held back by an owner lock on the metadata or by an identity disagreement are not due work for anyone but the owner: they are deferred DURABLY for an hour (guarded by the lease and the control generation) so they leave the head
// of the index. They carry `reason = 'owner_blocked'`, which keeps them out of the due-time wake: nothing is waiting for the clock, only for the owner. The release of the lock or the anchor change reopens them at once (the reopening effect clears the retry time and the reason). At most DEFER_BLOCKED_LIMIT Films per pick, so the cleanup itself is bounded.
export const BLOCKED_DEFER_MS=3600000,DEFER_BLOCKED_LIMIT=20;
export async function deferBlocked(env,{blocked,leaseId,generation,now}){
 const films=[...new Map(blocked.map(item=>[item.filmId,item])).values()].slice(0,DEFER_BLOCKED_LIMIT);
 if(!films.length)return 0;
 const retryAt=new Date(Date.parse(now)+BLOCKED_DEFER_MS).toISOString();
 const guard=await repairGuard(null,leaseId,generation,now);
 let deferred=0;
 for(const item of films){
  const part=item.why==='owner_locked'?"AND part='core'":"AND part<>'film'";
  await database(env).prepare(`UPDATE catalog_enrichment_state SET retry_at=?,reason='owner_blocked',updated_at=? WHERE film_id=? ${part} AND status IN ('due','deferred_repair') AND (retry_at IS NULL OR retry_at<?) AND ${guard.sql}`).bind(retryAt,now,item.filmId,retryAt,...guard.params).run();
  deferred++;
 }
 return deferred;
}
// The earliest time a deferred item becomes runnable again, or null: the due time of a parked run.
// `aiOn`: whether the AI step is configured (an injected runner, or the Worker's own `env.AI` binding by default); an AI retry row is only runnable then.
export async function earliestWake(env,{now,strict=false,reader=undefined}){
 // AIR-811: the SAME eligibility as the pick, with the retry reversed: a due row (part or anchor-check) that is not held, not locked, not blocked and not redirected and whose retry is in the future, and a runnable signal that
 // is waiting for its retry. Nothing that can never run is a wake time (a held, locked, disagreeing or `owner_blocked` row, a signal of a merged-away Film).
 const justified=ACTIVE_SQL,handle=database(env);
 const part=await one(handle,`SELECT MIN(s.retry_at) AS at FROM catalog_enrichment_state s WHERE ${justified} AND ${RUNNABLE_PART_WHERE} AND COALESCE(s.reason,'')<>'owner_blocked' AND NOT ${LOCKED_CORE} AND NOT ${DISAGREES} AND s.retry_at>?`,[now]);
 const anchor=await one(handle,`SELECT MIN(s.retry_at) AS at FROM catalog_enrichment_state s WHERE ${justified} AND ${ANCHOR_WHERE} AND s.retry_at>?`,[now]);
 let signal=null;
 try{signal=(await runnableSignals(env,{now,limit:1,backedOff:true}))[0]?.retryAt??null;}catch(error){if(strict)throw error;signal=null;}
 // an open catch-up that is waiting between passes is a due time too (the parked run wakes for it); an absent table or row is nothing.
 let pass=null;
 {try{pass=await one(handle,"SELECT next_at AS at FROM catalog_enrichment_catchup WHERE id=1 AND closed_at IS NULL AND next_at IS NOT NULL AND next_at>?",[now]);}catch(error){if(strict&&!/no such table/i.test(String(error?.message||error)))throw error;pass=null;}}
 const times=[part?.at,anchor?.at,signal,pass?.at].filter(Boolean).sort();
 return times[0]??null;
}

// RUNNABLE WORK for the wake, the reconcile cron and the park and retire re-checks: the SAME facts as the drain pick, in one function. A runnable signal, moot work (a pending `present` of a
// merged-away Film or an `admitted` signal), a code-version repair wake, a due open catch-up page, a due Film or an addressed obligation of a known occurrence, or a stream that
// stopped at its page budget (maybe runnable). -> boolean
export async function hasRunnableWork(env,{now,reader=undefined}){
 if((await runnableSignals(env,{now,limit:1})).length)return true;
 const mode=await refreshMode(env);
 if(!(mode==='on'&&(await capped(env,{now})||paused(await refreshPauses(env),'lane',now)))&&(await dueReleaseRows(env,{now,limit:1})).length)return true;
 if(await refreshDue(env,{mode,now}))return true;
 if((await dueRussianFilms(env,{now,limit:1})).length)return true;
 if((await dueTvFilms(env,{limit:1})).length)return true;
 if(await mootPending(env)>0)return true;
 const catchup=await readCatchup(env);
 if(catchup.state==='open'&&(!catchup.nextAt||catchup.nextAt<=now))return true;
 const occurrences=await readAllOccurrences(reader===undefined?registeredReader:reader,{limit:BUDGET.window,source:env});
 const due=await dueFilms(env,{now,occurrences,availability:'none'});
 // The leased drain always performs the version wake. Only probe it here if it could change the decision.
 return due.live.length+due.background.length+due.core.live.length+due.core.background.length+due.addressed.length>0||due.incomplete||repairPending(env);
}

// The PROVEN idle verdict of ADR 0247 decision 4: 'idle' only when nothing is runnable (the drain's own eligibility) AND nothing is deferred to a future retry (`earliestWake`).
// 'runnable' | 'held' (a retry, backoff or catch-up pass is due later) | 'unknown' (a failed read) are never idle, so an episode is never sealed over work still owed.
export async function idleProof(env,{now,reader=undefined,scheduling=false}){
 try{
  if(await hasRunnableWork(env,{now,reader}))return 'runnable';
 }catch(error){
  // Scheduling used to do its own runnable check: keep its failure observable to the caller.
  if(scheduling)throw error;
  return 'unknown';
 }
 try{
  // STRICT: a failed future-retry read is unknown, never "nothing deferred" (the scheduling callers keep their best-effort reads)
  if(await earliestWake(env,{now,strict:true,reader}))return 'held';
  return 'idle';
 }catch{return 'unknown';}
}

// One run. opts: {runId, clock:()=>iso, tools, fetchImpl, coordinator, budget, shouldYield?:async()=>boolean, maxFilms?}. -> {stop, wakeAt?, counts}
export async function drain(rawEnv,opts){
 const counted=countingEnv(rawEnv);
 return withD1Cost({scope:'film_slice'},counted.counter,()=>drainRun(rawEnv,opts,counted),result=>({stop:result?.stop}));
}
async function drainRun(rawEnv,{runId,clock=()=>new Date().toISOString(),tools,fetchImpl:rawFetch,coordinator=null,budget=BUDGET,shouldYield=null,maxFilms=Infinity,gateReuse=true,handoff=null,occurrenceAfter=null,ownerInstance=null,paceMs=0,paceSleep=null},{env,counter}){
 // every request the sources actually send, a redirect hop included, is counted at the fetch boundary (a cooldown skip sends none)
 const sent={n:0};
 const fetchImpl=rawFetch?(...args)=>{sent.n++;return rawFetch(...args);}:rawFetch;
 const pace=createPacer({lane:'film',counter,delayMs:paceMs,sleep:paceSleep});
 let looped=false,waitedMs=0;
 // AIR-688: ONE time-bounded gate scope per drain (see createGateReuse); `gateReuse:false` is the measured baseline. Every batch still asserts the marker in its own transaction.
 if(gateReuse)env.gateReuse=createGateReuse();
 // The background share is measured in COMMITTED units across runs (a handover must not reset it): the recent runs' outbox entries are the baseline.
 let baseLive=0,baseBackground=0,baseCore=0,baseRest=0;
 let holdSuspected=false,newest=true;
 try{for(const row of await many(database(rawEnv),"SELECT counts_json FROM catalog_enrichment_tick WHERE tick_id NOT LIKE 'person:%' ORDER BY started_at DESC LIMIT 20")){try{const c=JSON.parse(row.counts_json);if(newest){holdSuspected=c.stop==='yield';newest=false;}baseLive+=Number(c.committedLive)||0;baseBackground+=Number(c.committedBackground)||0;baseCore+=Number(c.committedCore)||0;baseRest+=Number(c.committedRest)||0;}catch{/* a malformed entry counts as nothing */}}}catch{/* no outbox: no baseline */}
 const counts={films:0,signals:0,units:0,addressed:0,catchupPages:0,moot:0,committedLive:0,committedBackground:0,committedCore:0,committedRest:0,statements:0,failedStatements:0,requests:0,transport:0,failed:0,disagreements:0,steps:0,errors:0,yields:0,deferred:0,stepStates:{},gapSettled:0,zeroUnitSteps:0,releaseChecks:0,russianRechecks:0,feedPages:0,refreshReopened:0,provenance:emptyProvenanceCounts(),bySource:{}};
 const holdCache={at:null,value:null},cursors=new Map();
 // ADR 0335: the refresh mode of this run; `laneEnded` after a failing answer of one Film, `prepared` once the safety pass and the first feed pages of the run are done
 let mode='off',laneEnded=false,prepared=false,pauses={};
 // The occurrence list is read forward from a CURSOR that survives iterations, steps and handovers (the run record carries it): a head of ineligible, availability-only or backed-off occurrences is passed over, never re-read forever.
 let occAfter=typeof occurrenceAfter==='string'||(occurrenceAfter&&typeof occurrenceAfter==='object')?occurrenceAfter:null;
 const finish=(stop,extra={})=>{
  if(looped)pace.observe(); // the last item is judged too: the delay is carried to the next step
  return {stop,occurrenceAfter:occAfter,...extra,...(pace.delayMs?{paceMs:pace.delayMs}:{}),counts:{...counts,statements:counter.statements,failedStatements:counter.failed,requests:sent.n,...rateOf(counter)}};
 };
 const control=await readControl(env);
 if(control.state!=='active')return finish(control.state==='paused'?'paused':'not_active');
 const generation=control.generation;
 const leaseId='lease-'+runId;
 const lease=await acquireLease(env,{leaseId,now:clock(),...(typeof ownerInstance==='string'&&Number.isInteger(generation)?{owner:{instance:ownerInstance,generation}}:{})});
 if(!lease.acquired)return finish(lease.reason==='not_owner'?'superseded':lease.reason==='generation_moved'?'generation_moved':'lease_held');
 // ADR 0247: the tick id carries the observed generation (`<runId>-g<gen>`) and the row stores it; without a generation (schema absent) the legacy id and row stay.
 const attemptGen=lease.attemptGen??null;
 // In admission mode (an open episode row) a run without an observed generation writes NO tick: a missing observation, never a legacy tick that would owe its own per-tick Event inside an episode.
 const tickId=attemptGen?`${runId}-g${attemptGen}`:(await admissionOpen(env))?null:runId;
 const handle=database(env);
 try{
  if(tickId===null)throw new Error('no tick');
  const cols=['tick_id','started_at','state','counts_json'],marks=['?','?',"'started'","'{}'"],params=[tickId,clock()];
  // AIR-927: no `pub_mode` is frozen on the tick any more; a tick publishes nothing (the episode report is the only Event)
  if(attemptGen){cols.push('attempt_gen');marks.push('?');params.push(attemptGen);}
  await handle.prepare(`INSERT INTO catalog_enrichment_tick (${cols.join(',')}) VALUES (${marks.join(',')}) ON CONFLICT(tick_id) DO NOTHING`).bind(...params).run();
 }catch{/* the outbox never blocks the work */}
 // A NEW CODE VERSION is a repair event (ADR 0219 decision 7): a deploy is not a causal change the Worker can hook, so the first run of a new version makes every deferred repairable item runnable at once, whatever its old retry_at.
 try{
  const lease=(await repairGuard(handle,leaseId,generation,clock()));
  await handle.prepare(`UPDATE catalog_enrichment_state SET retry_at=NULL,updated_at=? WHERE status='deferred_repair' AND failure_class='repairable' AND retry_at IS NOT NULL AND COALESCE(code_version,'')<>? AND ${lease.sql}`).bind(clock(),CODE_VERSION,...lease.params).run();
 }catch{/* a repair wake never blocks the run */}
 try{mode=await refreshMode(env);const report=await refreshReport(env,{mode,now:clock()});if(report)counts.refresh=report;if(mode!=='off')pauses=await refreshPauses(env);}catch{/* an unreadable refresh state leaves the lane as before */mode='off';}
 // ADR 0335: what the recheck does with the full detail: the countries and characters (the producer's own writers), then the comparison.
 const fullSource={
  fetch:fetchTmdb,
  notFound:({filmId,token})=>reopenNotFound(env,{filmId,token,leaseId,generation,now:clock()}),
  async apply({filmId,token,answer}){
   try{
    if(answer.detail){
     if(token.startsWith('tv:'))await writeFilmTvCountries(env,{filmId,tvToken:token,countries:answer.detail.countries,now:clock()});
     else await writeFilmTmdbDetail(env,{filmId,tmdbId:token,detail:answer.detail,now:clock()});
    }
   }catch(error){if(!missingSchema(error))logFilmFailure(filmId,filmFailure(error,'core'),{part:'tmdb_detail'});}
   if((await compareFilm(env,{filmId,token,answer,leaseId,generation,now:clock()})).reopened)counts.refreshReopened++;
  },
 };
 let result;
 // Films this run processed without any progress (blocked, waiting, nothing due): not picked again in this run, so a deferred or blocked Film can never keep a run spinning.
 const deadIds={left:DEAD_IDS_PER_RUN}; // ADR 0305: the successor lookups one run may make
 const skip=new Set(),addressedSkip=new Set(); // `addressedSkip`: a core-only (addressed) pick that came back idle is not a reason to skip the Film's other runnable parts
 try{
  result=await loop();
 }finally{
  // ADR 0247: the terminal tick and the first-positive pointer of the open episode are ONE best-effort reporting batch, separate from the effects (a failed batch is an honest partial observation).
  await reportTick(env,{tickId,attemptGen,state:result?.stop==='handover'||result?.stop==='idle'||result?.stop==='parked'?'finished':'stopped',finishedAt:clock(),counts:result?.counts||counts,stop:result?.stop||'error',budget:{statements:budget.statements,handoverAt:budget.handoverAt}}).catch(()=>false);
  try{await releaseLease(env,{leaseId,now:clock()});}catch{/* the lease expires */}
 }
 return result;

 // The EPG publication hold, asked at a write boundary: the answer is reused for HOLD_CACHE_MS of the run's own clock. -> the hold or null
 async function publicationHold(){
  const nowMs=Date.parse(clock());
  if(holdCache.at!==null&&nowMs-holdCache.at<HOLD_CACHE_MS&&!shouldYield)return holdCache.value;
  const hold=shouldYield?await shouldYield():await epgPublicationWindow(env,nowMs);
  holdCache.at=nowMs;holdCache.value=hold||null;
  return holdCache.value;
 }


 async function releaseLane(){
  if(laneEnded||(mode==='on'&&(await capped(env,{now:clock()})||paused(pauses,'lane',clock()))))return {done:0};
  const rows=await dueReleaseRows(env,{now:clock()});
  if(!rows.length)return {done:0};
  const held=await publicationHold();
  if(held){counts.yields++;return {held,done:0};}
  let done=0;
  for(const row of rows){
   if(counter.statements+budget.reserve>=budget.statements||counter.statements>=budget.handoverAt||(budget.requestsHandoverAt&&sent.n>=budget.requestsHandoverAt))break;
   done++;counts.releaseChecks++;
   if(mode==='on'&&await capped(env,{now:clock()}))break;
   let stalled=false;
   try{
    const outcome=await recheckRelease(env,{row,leaseId,generation,now:clock(),fetchImpl,coordinator,source:mode==='on'?fullSource:null});
    // ADR 0335 decision 6: a timeout or an upstream error of one Film pauses the whole lane, not only this step
    if(outcome==='stalled'){laneEnded=stalled=true;}
    if(outcome==='transport'){laneEnded=mode==='on';break;}
    if(outcome==='written'&&pauses.lane)await unpause('lane');
   }
   catch(error){logFilmFailure(row.film_id,filmFailure(error,'fetch'),{part:'release'});await deferRelease(env,{row,leaseId,generation,now:clock()});}
   // outside the try: a failed pause write fails the run, it is not that Film's failure
   if(stalled){await pause('lane');break;}
  }
  // a batch the budget cut to nothing is handed over by the loop head
  return {done:done||1};
 }

 // ADR 0335: a bounded number of feed pages per run, without waiting for an idle queue. A failed page keeps its cursor. -> true when a page moved
 async function feedLane(){
  if(mode==='off'||counts.feedPages>=FEED_PAGES_PER_RUN||counter.statements+budget.reserve+budget.stepEstimate>=budget.statements||counter.statements>=budget.handoverAt||(budget.requestsHandoverAt&&sent.n>=budget.requestsHandoverAt))return false;
  if(paused(pauses,'feed',clock())||await publicationHold())return false;
  try{
   const page=await readFeedPage(env,{mode,leaseId,generation,now:clock(),fetchImpl,coordinator});
   if(page.progress){counts.feedPages++;if(pauses.feed)await unpause('feed');}
   return page.progress;
  }catch(error){logFilmFailure(null,filmFailure(error,'fetch'),{part:'feed'});await pause('feed');return false;}
 }

 // A failure leaves a durable wait behind, so it is never retried at once. A pause that cannot be written fails the run, whose Workflow step backs off.
 async function pause(key){await pauseRefresh(env,key,{leaseId,generation,now:clock()});pauses=await refreshPauses(env);}
 async function unpause(key){await clearPause(env,key,{leaseId,generation,now:clock()});delete pauses[key];}

 // AIR-1292: the Russian title and synopsis rechecks rank below the release rechecks: a small batch is reopened only when those are done too, and the ordinary pick serves it.
 async function russianLane(){
  if(counter.statements+budget.reserve+budget.stepEstimate>=budget.statements||counter.statements>=budget.handoverAt)return 0;
  const films=await dueRussianFilms(env,{now:clock()});
  for(const row of films){await reopenRussian(env,{filmId:row.film_id,leaseId,generation,now:clock()});counts.russianRechecks++;}
  return films.length;
 }

 // ADR 0328: settled series that were never planned for TMDB are marked in small batches, when nothing else is runnable
 async function tvLane(){
  if(counter.statements+budget.reserve+budget.stepEstimate>=budget.statements||counter.statements>=budget.handoverAt)return 0;
  return markTvFilms(env,{now:clock(),leaseId,generation});
 }

 async function loop(){
  for(;;){
   // a step starts only when the remaining budget covers its own work plus the reserve (no whole-Film-fit rule: a Film spans as many steps and runs as it needs)
   if(counter.statements+budget.stepEstimate+budget.reserve>budget.statements||counter.statements>=budget.handoverAt||(budget.requestsHandoverAt&&sent.n>=budget.requestsHandoverAt))return finish('handover');
   // D1 pacing (`d1-pacing.js`), before the control read and the lease renewal, so both follow the wait
   if(looped)pace.observe();
   looped=true;
   if(waitedMs>=PACE_STEP_WAIT_MS)return finish('handover');
   waitedMs+=await pace.wait();
   const fresh=await readControl(env);
   if(fresh.state==='paused')return finish('paused');
   if(fresh.state!=='active')return finish('not_active');
   if(fresh.generation!==generation)return finish('generation_moved');
   if(!await renewLease(env,{leaseId,now:clock()}))return finish('lease_lost');
   // (the narrow yield is decided below, after the inbox: signal consumption and anchor planning write only the producer's own state, never canonical Film or Person state)
   // the inbox first: runnable signals are consumed exactly once, each by one guarded batch; one failing signal never blocks the others
   let consumed=0,caught=false;
   // `handoff` is the injected ADR 0232 occurrence reader (the bundle cannot import it here).
   let occurrences=null,occurrencesMore=false;
   occurrences=await readAllOccurrences(handoff!==null?handoff:registeredReader,{limit:budget.window||BUDGET.window,source:env,after:occAfter});
   occurrencesMore=occurrences.state==='present'&&occurrences.next!==null;
   for(const signal of await runnableSignals(env,{now:clock(),limit:50})){
    // the inbox is budgeted like every other statement: what the budget cannot cover stays pending for the successor (it is durable and re-armed by nothing)
    if(counter.statements+budget.reserve>=budget.statements||counter.statements>=budget.handoverAt)break;
    const outcome=await consumeSignal(env,{signal,generation,leaseId,now:clock()});
    if(outcome.consumed){consumed++;counts.signals++;}
   }
   if(counter.statements+budget.reserve<budget.statements&&counter.statements<budget.handoverAt){
    // the moot rule closes `admitted` signals and `present` signals of merged-away Films; the catch-up (when its row is open) first seeds the live tail AHEAD of the pass, then advances ONE page. Both are guarded batches that write only the
    // producer's own state; neither fetches upstream.
    try{counts.moot+=(await mootSignals(env,{generation,leaseId,now:clock()})).closed;}catch{/* a moot pass never blocks the run */}
    try{
     const cu=await readCatchup(env);
     if(cu.state==='open'){
      await seedAhead(env,{generation,leaseId,now:clock(),filmIds:occurrences?.state==='present'?occurrences.ordered.map(item=>item.filmId):[]});
      const step=await catchupStep(env,{generation,leaseId,now:clock()});
      if(step.progress){caught=true;counts.catchupPages++;}
     }
    }catch{/* the catch-up never blocks ordinary work: it resumes from its durable cursor */}
   }
   if(!prepared){
    prepared=true;
    if(mode==='on'&&!paused(pauses,'pass',clock())&&!await publicationHold())try{await runSafetyPass(env,{leaseId,generation,now:clock()});if(pauses.pass)await unpause('pass');}
    catch(error){logFilmFailure(null,filmFailure(error,'plan'),{part:'safety_pass'});await pause('pass');}
    await feedLane();
   }
   // ADR 0244 O-2a: the outstanding Watchlist first cores; a picked Film that is one retries on the next tick.
   let outstanding=[];
   {
    try{outstanding=await outstandingWatchlistCore(handle,{now:clock(),occurrences,limit:budget.window||BUDGET.window});}catch{outstanding=[];}
   }
   const due=await dueFilms(env,{now:clock(),skip,addressedSkip,cursors,occurrences,window:budget.window||BUDGET.window,availability:'heads'});
   // forward progress: a window with no addressed candidate is passed over (the cursor moves to the continuation; the end of the list wraps to the head), a window with one stays until it is worked
   if(occurrences?.state==='present'&&!due.addressed.some(item=>!item.diary))occAfter=occurrences.next;
   let cleared=0;
   if(due.blocked.length){try{cleared=await deferBlocked(env,{blocked:due.blocked,leaseId,generation,now:clock()});counts.deferred+=cleared;}catch{/* the in-run pass still excludes them: they are not picked */}}
   // O-2a: an addressed obligation (a due identity or core item of a known unsettled occurrence) is worked FIRST; a Film with a positive personal fact is `live`, so the background share is unchanged. The pick is work-conserving:
   // the next iteration continues with the ordinary classes.
   // The precedence lives INSIDE the live class: the class is chosen first by the committed-unit share (a due background Film keeps its guaranteed share however many obligations are added), and only a `live` pick takes the
   // addressed Film ahead of the paged live head. No hard quota is invented: with no background work due the live class runs as before.
   // ADR 0280: the other work keeps its share of committed units. A Diary obligation yields it (ADR 0281); a Watchlist one stays ahead.
   const restTurn=(baseRest+counts.committedRest)*7<baseCore+counts.committedCore;
   const yieldDiary=restTurn&&due.live.some(item=>!item.core);
   const addressed=due.addressed.find(item=>!skip.has(item.filmId)&&!(item.diary&&yieldDiary))||null;
   // ADR 0281: Films that lack core, of either class, go before any other Film work; while other work waits too, it keeps about one committed unit (or attempt) in eight. The tier is chosen before the class, so the
   // live/background share applies inside the tier and a background Film that lacks core never waits on live credits or translations. The addressed obligation stays ahead of both.
   const lackingOf=lane=>{const lacking=[...due[lane].filter(item=>item.core),...due.core[lane]];if(!due.preferMarked)lacking.sort(byDueSince);return lacking[0]||null;};
   const restOf=lane=>due[lane].find(item=>!item.core)||null;
   const restTier=!(lackingOf('live')||lackingOf('background'))||(restTurn&&!!(restOf('live')||restOf('background')));
   const ordinaryHead=lane=>restTier?restOf(lane):lackingOf(lane);
   const headOf=lane=>(lane==='live'&&addressed)||ordinaryHead(lane);
   const klass=nextClass({hasLive:!!headOf('live'),hasBackground:!!headOf('background'),committedLive:baseLive+counts.committedLive,committedBackground:baseBackground+counts.committedBackground});
   if(!klass){
    if(consumed||caught)continue; // new work may have become due by the signals just consumed, or by the catch-up page just written
    // progress without a pick is still progress: rows were deferred out of the head, or a stream stopped at its page budget and continues from its cursor; both are bounded by the statement budget, which hands over
    if(cleared>0||due.incomplete||occurrencesMore)continue;
    // ADR 0321 decision 5: release rechecks have the lowest priority: a small batch only when no other work is runnable.
    const releases=await releaseLane();
    if(releases.held)return finish('yield',{wakeAt:new Date(Math.max(releases.held.until??0,Date.parse(clock())+1000)).toISOString(),reason:releases.held.evidence??'epg_publication'});
    if(releases.done)continue;
    if(await feedLane())continue;
    if(await russianLane())continue;
    if(await tvLane())continue;
    // refresh work that only the EPG publication hold keeps back is a yield until the hold ends, never a park with runnable work
    if(mode!=='off'&&await refreshDue(env,{mode,now:clock()})){
     const hold=await publicationHold();
     if(hold)return finish('yield',{wakeAt:new Date(Math.max(hold.until??0,Date.parse(clock())+1000)).toISOString(),reason:hold.evidence??'epg_publication'});
    }
    const deferred=await earliestWake(env,{now:clock(),reader:handoff!==null?handoff:undefined});
    // the refresh wakes the parked run but is not deferred work: a park for it alone is `scheduled`, so an idle queue can still seal its episode
    let scheduled=null;
    try{scheduled=await refreshWake(env,{mode,now:clock()});}catch{/* the reconcile finds due refresh work */}
    const wakeAt=[deferred,scheduled].filter(Boolean).sort()[0];
    return wakeAt?finish('parked',{wakeAt,...(deferred?{}:{scheduled:true})}):finish('idle');
   }
   if(counts.films>=maxFilms)return finish('handover');
   const pickAddressed=klass==='live'&&addressed?addressed:null;
   const pick=pickAddressed||ordinaryHead(klass);
   // a Film that lacks core gets core only (its credits and translations wait their turn as ordinary work)
   const coreTurn=!pickAddressed&&!!pick.core;
   const firstCore=outstanding.some(item=>item.filmId===pick.filmId);
   if(pickAddressed)counts.addressed++;
   let step;
   // the unit-group gate: before EVERY group of units of a Film the producer asks whether the remaining budget covers it plus the finalize-and-successor reserve (no whole-Film-fit rule: a Film resumes from its persisted state)
   let held=null;
   const gate={unitWidth:()=>pace.delayMs||counter.overloaded?1:budget.personUnits??PERSON_UNIT_WIDTH,
    canStart:(units=1)=>counter.statements+(budget.unitEstimate||60)*units+budget.reserve<=budget.statements&&counter.statements<budget.handoverAt&&(!budget.requestsHandoverAt||sent.n<budget.requestsHandoverAt),
    // the narrow yield, asked at the WRITE boundary (see processFilm): an injected predicate for offline runs, the publication's own state otherwise
    // the answer is reused for HOLD_CACHE_MS of the run's own clock: every write boundary would otherwise repeat three reads. A publication that starts inside the window can see a few more enrichment writes, which the canonical
    // Film/Person authority fence in each write batch still serializes; the hold is a courtesy to the publication, not a correctness fence.
    // `holdSuspected`: the previous run ended in a yield, so the publication hold is rechecked BEFORE any upstream request of this run (one probe per hold episode, then cheap local checks)
    holdSuspected,
    writesHeld:async()=>{
     const hold=await publicationHold();
     if(hold){held=hold;return true;}
     gate.holdSuspected=false;return false;}};
   const progress={};
   try{step=await processFilm(env,{progress,deadIds,filmId:pick.filmId,leaseId,generation,now:clock(),tools,fetchImpl,coordinator,budget:gate,firstCore,...(pickAddressed?{parts:pickAddressed.recent?RECENT_ADD_PARTS:ADDRESSED_PARTS}:coreTurn?{parts:['core'],coreTurn}:{})});}
   catch(error){
    // Reactive yield (ADR 0219 decision 6): a storage or authority failure defers THIS Film for the rest of the run and the independent work continues; repeated failures back the whole run off. Never a crash.
    // AIR-816: the tick keeps `<code or error name>@<stage>` and each throw is one log line, so a defect that repeats is not the bare word "error".
    const failure=filmFailure(error,progress.stage);
    logFilmFailure(pick.filmId,failure,{tick:tickId});
    counts.errors++;skip.add(pick.filmId);counts.lastError=((failure.code||failure.name||'error')+'@'+failure.stage).slice(0,80);
    // a write that stays refused leaves only the in-run skip
    if(await deferFilmDurably(env,{filmId:pick.filmId,leaseId,generation,clock,sleep:paceSleep??(ms=>new Promise(resolve=>setTimeout(resolve,ms))),tick:tickId,nextTick:firstCore,priorStreak:progress.streak??0}))counts.deferred++;
    if(counts.errors>=3)return finish('error_backoff');
    continue;
   }
   counts.steps++;
   // ADR 0335: the parts a finished step did not process are compared with the answer it holds; never inside the step, whose plan-epoch fence a reopening breaks
   if(mode==='on'&&step.state==='done'&&step.tmdb){
    try{if((await compareFilm(env,{filmId:pick.filmId,...step.tmdb,leaseId,generation,now:clock()})).reopened)counts.refreshReopened++;}
    catch(error){logFilmFailure(pick.filmId,filmFailure(error,'outcomes'),{part:'refresh'});}
   }
   // AIR-1292: a served Film that still misses Russian data gets its recheck time
   if(step.report)await scheduleRussianRecheck(env,{filmId:pick.filmId,leaseId,generation,now:clock()});
   // AIR-814 observability (bounded: the producer's own step states, never a per-Film payload): how many steps ended in each state, how many credits rows were settled locally by the accepted credits outcome, and how many
   // steps made no unit at all, so a zero-unit slice is distinguishable from real work
   counts.stepStates[step.state]=(counts.stepStates[step.state]||0)+1;
   counts.gapSettled+=Number(step.gapSettled??step.report?.gapSettled)||0;
   if(!step.report||!step.report.units.some(unit=>unit.state==='applied'))counts.zeroUnitSteps++;
   if(step.state==='not_active')return finish('generation_moved');
   if(step.report){
    counts.films++;
    const committed=step.report.units.filter(unit=>['applied'].includes(unit.state)).length;
    counts.units+=committed;
    if(klass==='live')counts.committedLive+=committed;else counts.committedBackground+=committed;
    // an attempt counts as one, so a blocked head of either kind cannot hold the turn
    // ADR 0286: an addressed pick is one turn of the eighth, whatever it committed: a large cast must not hand the other work a long run ahead of the Films that lack core
    if(pickAddressed||coreTurn)counts.committedCore+=pickAddressed?1:Math.max(1,committed);else counts.committedRest+=Math.max(1,committed);
    addProvenance(counts.provenance,step.report.provenance);
    counts.transport+=step.report.transport.length;counts.failed+=step.report.failed.length;if(step.report.disagreement)counts.disagreements++;
    // per SOURCE: requests actually asked (a cooldown skip sends none), transport outcomes, definite failures and cooldown skips
    for(const source of step.report.fetched||[]){const entry=(counts.bySource[source]||={requests:0,transport:0,failed:0,cooldownSkips:0});const skipped=step.report.transport.some(item=>item.source===source&&item.cooldown);if(skipped)entry.cooldownSkips++;else entry.requests++;}
    for(const item of step.report.transport){const entry=(counts.bySource[item.source]||={requests:0,transport:0,failed:0,cooldownSkips:0});entry.transport++;}
    for(const item of step.report.failed){const entry=(counts.bySource[item.source]||={requests:0,transport:0,failed:0,cooldownSkips:0});entry.failed++;}
   }
   // Watchlist first-core transport: skip the Film for the rest of this run. addressedSkip alone lets production (maxFilms Infinity) re-pick it as ordinary live and clobber retry_at with the 15 min · 2^(streak−1) ladder.
   if(firstCore&&(step.report?.transport?.length||(step.state==='done'&&!(step.report?.units||[]).length)))skip.add(pick.filmId);
   else if(['idle','blocked','not_admitted','absent','redirected'].includes(step.state)||(step.state==='done'&&!step.report.units.length))(pickAddressed&&['idle','done'].includes(step.state)?addressedSkip:skip).add(pick.filmId);
   if(step.state==='partial'&&held){
    // the Film stopped at a held write boundary with its progress durable; no further Film is started in this run (each would stop at the same boundary), and the run parks for a SHORT re-check, not until a lease expiry
    counts.yields++;
    const until=typeof held==='object'&&Number.isFinite(held.until)?held.until:Date.parse(clock())+EPG_RECHECK_MS;
    return finish('yield',{wakeAt:new Date(Math.max(until,Date.parse(clock())+1000)).toISOString(),reason:typeof held==='object'&&held.evidence?held.evidence:'epg_publication'});
   }
   if(step.state==='partial')return finish('handover'); // progress is durable per unit: the successor resumes this Film from D1, without a new upstream request
   // a Film that made no progress (blocked, a parked source, a replan that only settled a marker) leaves the head by its own retry_at or state; a replan is cheap and continues at once
   if(step.state==='absent'||step.state==='redirected'||step.state==='not_admitted')await handle.prepare("UPDATE catalog_enrichment_state SET reason=NULL WHERE film_id=? AND part='film' AND reason='check_anchors'").bind(pick.filmId).run().catch(()=>{});
  }
 }
}
