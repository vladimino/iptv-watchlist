// AIR-605 (card C1; ADR 0219 decisions 2, 5 and 6). The RESOURCE-BOUNDED, WORK-CONSERVING QUEUE DRAINER of the Catalog Enrichment Producer. DORMANT: nothing in the Worker imports it; with no active control it answers
// `not_active` before any request. One call is ONE RUN (the body of a Workflow instance): it owns the `projection_run` lease, consumes the runnable signals of the inbox (guarded, exactly once), picks due Films live-first
// with a background share measured in COMMITTED units (about one in eight), processes each Film through the producer step, and stops only for a REASON:
//   idle       no runnable work and nothing deferred;     parked    every remaining item is deferred: `wakeAt` is the earliest due time;
//   handover   the statement budget: the caller creates the successor;   paused / generation_moved   the control;   lease_lost / lease_held   the lease;   yield   the EPG publication window (injected predicate).
// There are NO throughput quotas here (no 2-Film bound, no tick deadline): the only budgets are safety budgets: statements (failing and replayed calls included), steps and the lease. A local stop never counts toward the
// 72 h fallback and sets no cooldown: the producer step handles outcomes, this module only schedules.
import {createGateReuse,database,many,one} from './film-person-authority.js';
import {ANCHOR_WHERE,DISAGREES,FRONT_CAUSE,LOCKED_CORE,OCCUPANCY_PART_WHERE,RUNNABLE_PART_WHERE,UNIVERSAL_SQL,acquireLease,catchupMarkedPreference,catchupStep,consumeSignal,justifiedFilms,mootPending,mootPresent,readCatchup,readControl,readUniversal,releaseLease,renewLease,runnableSignals,seedAhead} from './catalog-enrichment-store.js';
import {anchorDigest,applicableSources,computeAnchors,nextClass,priorityClass,universalPriorityClass} from './catalog-enrichment-plan.js';
import {usableCoreField,usableCoreReadiness} from './film-readiness.js';
import {AVAILABILITY_PRIORITY_PAGE,availabilityPriorityFacts,openAvailabilityPriority} from './catalog-enrichment-availability.js';
import {reportTick,admissionOpen} from './catalog-enrichment-episode-d1.js';
import {processFilm,CODE_VERSION} from './catalog-enrichment-producer.js';
import {scopeOn as personScopeOn,consumeSignals as consumePersonSignals,consumeDemoted as consumeDemotedSignals,peekDue as peekPersonDue,settleNameReceipts as settlePersonReceipts,runUnit as runPersonUnit,unitKey as personUnitKey,aiPage as personAiPage,runAi as runPersonAi} from './person-enrichment-lane.js';
import {readAiCursor,writeAiCursor,AI_REST_MS,demotedIds,demotedWork,mootSignals as mootPersonSignals,rearmRechecks as rearmPersonRechecks,nextWake as nextPersonWake,hasRunnable as hasPersonRunnable,metrics as personMetrics,claimMetrics as claimPersonMetrics} from './person-enrichment-store.js';
import {nextLane,pickInLane} from './person-enrichment-plan.js';
import {priorityWork as priorityPersonWork} from './person-enrichment-priority.js';
import {initPersonTick,tallyPersonUnit,tallyPersonAi} from './person-enrichment-counters.js';
import {addCounts as addProvenance,emptyCounts as emptyProvenanceCounts} from './film-metadata-provenance.js';
import {filmFailure,logFilmFailure} from './catalog-enrichment-producer.js';

// Engineering-owned defaults (ADR 0219 decision 6), one module, reported in each run's outbox entry. The statement budget is the ADR 0094 guard, not a provider limit; a handover happens at HANDOVER_AT, half the documented
// 10,000; a step starts only when the remaining budget covers its own work plus the finalize-and-successor reserve.
// `requests` is the UPSTREAM subrequest budget of one drain (every fetch the sources actually send, redirect hops included): a Worker invocation has a fixed subrequest ceiling, and the drain hands over at `requestsHandoverAt`, which
// leaves headroom for the D1 and orchestration calls of the same invocation. It is a conservative engineering placeholder, not a product limit: a Film that needs more resumes from its persisted state in the next run.
export const BUDGET=Object.freeze({statements:6000,handoverAt:5000,reserve:1000,window:50,stepEstimate:150,unitEstimate:60,requests:400,requestsHandoverAt:350,
 // AIR-816: one drain step's Person signal admission stops at this share of the step's handover budget while Film work is due (ADR 0236 section 5: Person work takes a bounded share of a run). Not a quota: with no Film due it lapses.
 // AIR-1013: the floor follows the larger step slice (5 per 1,500 statements of handover, so 15 per 5,000).
 // AIR-1003: `personFloor` committed Person units run ahead of the Film pick while Person work is due (outside the ADR 0236 shares, which order every other pick); `demotedSignals` pending signals of demoted Persons are consumed ahead of the FIFO inbox.
 personSignalShare:1/3,personFloor:15,demotedSignals:10,demotedWindow:25,prioritySignals:10});
// A fixed vocabulary for a swallowed Person lane failure: never a message, a payload or an id.
const personFailureClass=error=>{const text=String(error?.message??'')+' '+String(error?.cause?.message??'');return /overloaded/i.test(text)?'d1_overloaded':/D1_|\bD1\b|SQLITE|database|no such/i.test(text)?'d1_error':'other';};
const SAFE_CODE=/^[a-z0-9_]{1,60}$/i;
function logPersonFailure(stage,error){
 try{console.warn(JSON.stringify({event:'catalog_enrichment_person_lane_failed',stage,code:SAFE_CODE.test(String(error?.code??''))?String(error.code):null,name:SAFE_CODE.test(String(error?.name??''))?String(error.name):null,class:personFailureClass(error)}));}catch{/* logging never changes the outcome */}
}

async function repairGuard(handle,leaseId,generation,now){
 const lease=`EXISTS (SELECT 1 FROM projection_run WHERE projection='catalog_enrichment' AND lease_id=? AND lease_until>?) AND EXISTS (SELECT 1 FROM catalog_enrichment_control WHERE id=1 AND state='active' AND generation=?)`;
 void handle;
 return {sql:lease,params:[leaseId,now,generation]};
}

// A D1 binding that counts every statement it issues, failing calls included.
export const rateOf=counter=>({d1Ms:Math.round(counter.ms),msPerStatement:counter.calls?Math.round(counter.ms/counter.calls):0});
export function countingEnv(env,{now=Date.now}={}){
 const base=database(env);
 // `ms` is the wall time of the D1 round trips (`calls`; a batch is one): their quotient is the rate the tick records
 const counter={statements:0,failed:0,ms:0,calls:0};
 const timed=async(n,call)=>{counter.statements+=n;counter.calls++;const from=now();try{return await call();}catch(error){counter.failed+=n;throw error;}finally{counter.ms+=Math.max(0,now()-from);}};
 const wrapStatement=statement=>new Proxy(statement,{get(target,prop){
  if(prop==='run'||prop==='first'||prop==='all')return (...args)=>timed(1,()=>target[prop](...args));
  return target[prop];
 }});
 const wrapped=new Proxy(base,{get(target,prop){
  if(prop==='prepare')return sql=>{const prepared=target.prepare(sql);return new Proxy(prepared,{get(inner,name){
   if(name==='bind')return(...params)=>wrapStatement(inner.bind(...params));
   if(name==='run'||name==='first'||name==='all')return (...args)=>timed(1,()=>inner[name](...args));
   return inner[name];
  }});};
  if(prop==='batch')return list=>timed(list.length,()=>target.batch(list));
  const value=target[prop];
  return typeof value==='function'?value.bind(target):value;
 }});
 return {env:{...(env&&env.DB?env:{}),DB:wrapped},counter};
}

// The AUTHORITATIVE relevance facts of ADR 0219 decision 5, read for the Films one pick examined. UNKNOWN IS NOT FALSE: a fact that cannot be established is null, and a Film with a null fact is live.
//  personal   true: an authoritative Watchlist member or a verified rated admission. false: a Film held ONLY by the Discovery scope that has neither. A missing Watchlist projection row is never read as a negative for a Film
//             any other scope holds (the projection lags its authority by design).
//  available  `availabilityPriorityFacts` (catalog-enrichment-availability.js), by `film.id`. true: a known show in the pinned generation; false: none, with complete coverage and a finished Discovery replay; null: unknown, or not asked
//             because the class does not depend on it.
// AIR-811 (ADR 0244 decision 5, owner choice O-1b): with `universal` on, the facts are THREE-VALUED and scope-independent.
//  personal   true: a `watchlist_film` row, a `film_rated_admission` row, a KNOWN unsettled ADR 0232 occurrence of the Film, or (ADR 0264 option A) a Watchlist add observation while core is not yet usable.
//             false only when every table that could hold those facts was readable and holds none, or when (1)–(3) are absent and the only remaining add observation is for a Film whose core is already usable.
//             An unreadable add-observation source is unknown. Otherwise null (unknown).
//  available  the same three-valued fact as above.
//  `occurrences` is the outcome of the injected reader: {state:'absent'} | {state:'present', films:Set, complete} | {state:'unknown'} | null (no reader: unknown). Membership rows are not read and `cohorts` is empty: the cohort is a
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
   many(handle,"SELECT DISTINCT film_id FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND trusted=1 AND conflicting=0 AND scheme IN ('tmdb','letterboxd')",[json]),
   many(handle,"SELECT film_id,status FROM catalog_enrichment_state WHERE part='core' AND film_id IN (SELECT value FROM json_each(?))",[json]),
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
// The Films whose class the availability fact can change: a personal Film is live whatever it says, and so is a universal Film with an unknown personal fact.
const dependsOnAvailability=(universal,personal)=>universal?personal===false:personal!==true;
const classOf=(universal,fact)=>universal?universalPriorityClass({personal:fact.personal,available:fact.available}):priorityClass({cohorts:fact.cohorts,personal:fact.personal,available:fact.available});
// The first slice of dependent Films a head search asks for; later slices are a whole page of the reader. Engineering default: a small first slice finds both heads of a mixed pick.
export const HEAD_FIRST_SLICE=12;
// The entries a pick must classify to know, for every kind of Film (`kindOf`), its next live and its next background one. `ordered` (due order) is walked once, slice by slice: a kind whose two heads are known is passed over, and only
// the whole of a kind proves that one of its classes is empty. In each kind every entry before a head is classified, so the heads are those of a whole classification. A pin that moves leaves every Film unknown, as one read of the
// whole pick would. Nothing is kept between picks.
export async function classifyToHeads(env,ordered,facts,universal,kindOf=()=>'rest'){
 const read=openAvailabilityPriority(env),heads=new Map(ordered.map(entry=>[kindOf(entry),new Set()])),classified=[];
 const done=()=>[...heads.values()].every(found=>found.size===2);
 let at=0,size=HEAD_FIRST_SLICE;
 while(at<ordered.length&&!done()){
  const slice=[],asked=[];
  for(;at<ordered.length&&asked.length<size;at++){
   const entry=ordered[at];
   if(heads.get(kindOf(entry)).size===2)continue;
   slice.push(entry);
   if(dependsOnAvailability(universal,facts.get(entry.filmId).personal))asked.push(entry.filmId);
  }
  const known=await read(asked);
  if(!known){for(const fact of facts.values())fact.available=null;return ordered;}
  for(const [id,available] of known)facts.get(id).available=available;
  for(const entry of slice){heads.get(kindOf(entry)).add(classOf(universal,facts.get(entry.filmId)));classified.push(entry);}
  size=AVAILABILITY_PRIORITY_PAGE;
 }
 return classified;
}
export async function relevanceFacts(env,filmIds,{universal=false,occurrences=null,availability=true}={}){
 const handle=database(env);
 const facts=new Map(filmIds.map(id=>[id,{personal:null,available:null,cohorts:new Set()}]));
 if(!filmIds.length)return facts;
 const json=JSON.stringify(filmIds);
 // A READ THAT FAILS IS NOT AN ABSENCE: the result keeps `ok:false` and every fact derived from it stays unknown (null), so an unreadable Watchlist or admission table can never become proof that a Film is not personal.
 const read=async(sql,params)=>{try{return {ok:true,rows:await many(handle,sql,params)};}catch{return {ok:false,rows:[]};}};
 const [watch,rated,scopes]=await Promise.all([
  read('SELECT film_id FROM watchlist_film WHERE film_id IN (SELECT value FROM json_each(?))',[json]),
  read('SELECT film_id FROM film_rated_admission WHERE film_id IN (SELECT value FROM json_each(?))',[json]),
  universal?Promise.resolve({ok:true,rows:[]}):read('SELECT film_id,scope FROM catalog_enrichment_member WHERE film_id IN (SELECT value FROM json_each(?))',[json]),
 ]);
 // A list that was not read whole (longer than the bound, a page failed, an unresolved occurrence) is not the end of the evidence: the candidates' OWN verdict is looked up (`lookup`, one bounded call for the Films of this pick), so a
 // clean oversized list still proves absence for fact-less Films, and an unresolved identity or a materialization that is behind still leaves them unknown.
 let looked=null;
 if(universal&&occurrences?.state==='present'&&occurrences.complete!==true&&typeof occurrences.lookup==='function'){
  try{const got=await occurrences.lookup(filmIds);looked=got?.state==='present'?got:null;}catch{looked=null;}
 }
 const occurrenceFilms=occurrences?.state==='present'?new Set([...occurrences.films,...(looked?.films||[])]):new Set();
 const positive=new Set([...watch.rows,...rated.rows].map(row=>row.film_id));
 for(const id of filmIds)if(occurrenceFilms.has(id))positive.add(id);
 const occurrenceReadable=occurrences?.state==='absent'||(occurrences?.state==='present'&&(occurrences.complete===true||looked?.complete===true));
 let addObs={ok:true,films:new Set()},coreStates={ok:true,states:new Map()};
 if(universal){
  addObs=await watchlistAddObservation(handle,filmIds);
  const needCore=[...addObs.films].filter(id=>!positive.has(id));
  if(needCore.length)coreStates=await addObservationCoreStates(handle,needCore);
 }
 const clause4Readable=addObs.ok&&coreStates.ok;
 const negativeReadable=watch.ok&&rated.ok&&scopes.ok&&(!universal||(occurrenceReadable&&clause4Readable)); // a "not personal" claim needs every source of personal facts to have been readable
 const held=new Map();
 for(const row of scopes.rows){if(!held.has(row.film_id))held.set(row.film_id,new Set());held.get(row.film_id).add(row.scope);}
 for(const id of filmIds){
  const fact=facts.get(id),scopeSet=held.get(id)||new Set();
  if(universal){
   if(positive.has(id))fact.personal=true;
   else if(addObs.films.has(id)){
    const core=coreStates.states.get(id);
    fact.personal=core==='ready'?false:(core==='unsettled'||core==null?null:true);
    if(fact.personal===false&&!negativeReadable)fact.personal=null;
   }else fact.personal=negativeReadable?false:null;
  }else{
   for(const scope of scopeSet)fact.cohorts.add(scope==='c3a'?'history':'live');
   if(!scopeSet.size)fact.cohorts.add('live'); // an unreadable or empty membership is live by default
   fact.personal=positive.has(id)?true:(negativeReadable&&scopeSet.size&&[...scopeSet].every(scope=>scope==='discovery')?false:null);
  }
 }
 // The availability fact is read LAST, by `film.id` (AIR-855, ADR 0248), and only for the Films whose class depends on it. A Film that is not asked keeps `available:null`.
 const asked=availability?filmIds.filter(id=>dependsOnAvailability(universal,facts.get(id).personal)):[];
 for(const [id,available] of await availabilityPriorityFacts(handle,asked))facts.get(id).available=available;
 return facts;
}

// AIR-811 (ADR 0244 decision 6, owner choice O-2a; ADR 0281 adds the Diary Films behind them, ADR 0286 the recent adds): ADDRESSED selection of unfinished readiness obligations. The Films of KNOWN unsettled ADR 0232 occurrences are looked up BY `film_id` (not through the paged window). A Film is an
// OBLIGATION only while its FIRST readiness is outstanding (the canonical `usableCoreReadiness` derivation reads `not_ready`): due identity (`check_anchors`) or core work AND no terminal core with usable canonical fields. A Film that
// already earned a terminal core with usable fields is READY: a refresh, another source's due core row, credits and localization earn no precedence (the ordinary service still works them), and neither does an occurrence pending solely
// for availability. Backed-off rows, typed blockers (an identity disagreement, an owner lock) and redirected Films are not
// addressed either. Ordered by the occurrence's due time, then Film. Bounded by the page. -> [{filmId, personal:true, available:null, addressed:true}]
// `ignoreRetry`: Person-lane deferral (AIR-815 22:30) still treats a future `retry_at` as an outstanding Watchlist core obligation. The pick keeps `ignoreRetry` off, so a backed-off Film is not fetched.
// ADR 0281: the bounds of a Diary obligation. Only a viewing FIRST observed within a day (history and imports keep their original observation time), read from the newest `DIARY_TAIL` stored viewings only (rowid order,
// so the cost does not grow with history), at most `DIARY_WINDOW` Films, and only until the Film's core work has failed `DIARY_FAST_ATTEMPTS` times in a row (transport or throw), after which it is ordinary work.
export const DIARY_PERSON_HOLD_MS=10*60000;
export const DIARY_FRESH_MS=24*3600000;
export const DIARY_TAIL=100;
export const DIARY_WINDOW=10;
export const DIARY_FAST_ATTEMPTS=3;
// The Diary Films with first-core work, derived from the facts and nothing stored. Only a `due` core row or a pending anchor check counts: a core that failed and waits for repair goes back to the ordinary service.
// -> [{filmId, dueAt}], newest observation first. An unreadable source selects nothing (the ordinary service still works the Film).
async function diaryCoreWork(handle,{now,until,skip}){
 try{
  const rows=await many(handle,`SELECT v.film_id AS film_id,MAX(v.first_observed_at) AS seen FROM (SELECT film_id,first_observed_at FROM personal_viewing ORDER BY rowid DESC LIMIT ${DIARY_TAIL}) v WHERE v.first_observed_at>? AND v.film_id NOT IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM catalog_enrichment_state s WHERE s.film_id=v.film_id AND s.held=0 AND COALESCE(s.retry_at,'')<=? AND ((s.part='film' AND s.status='active' AND s.reason='check_anchors') OR (s.part='core' AND s.status='due' AND NOT ${LOCKED_CORE})) AND NOT ${DISAGREES}) AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_state t WHERE t.film_id=v.film_id AND t.part IN ('core','film') AND t.transport_streak>=${DIARY_FAST_ATTEMPTS} AND t.status IN ('due','deferred_repair','active')) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=v.film_id) GROUP BY v.film_id ORDER BY seen DESC,v.film_id`,[new Date(Date.parse(now)-DIARY_FRESH_MS).toISOString(),JSON.stringify([...skip]),until]);
  return rows.map(row=>({filmId:row.film_id,dueAt:row.seen}));
 }catch{return [];}
}
// AIR-1013 (ADR 0291, temporary): the Films at the FRONT of the Film queue, derived from the operator's signals and the state rows; nothing is stored. It reads every `source_changed` signal row by key (the cost grows with all of them,
// marked or not) and each marked one's `letterboxd` credits rows by primary key, never the state table as a whole. A row that is backed off, held, `owner_blocked`, in needs_attention or in identity disagreement gives no place, so
// the list empties by itself when the rows settle. An unreadable source selects nothing. -> [filmId], by Film id (a Film cut by a handover is resumed first).
export const FRONT_LIMIT=2000;
export async function frontFilms(env,{now,limit=FRONT_LIMIT}){
 try{
  return (await many(database(env),`SELECT g.subject AS film_id FROM enrichment_signal g INDEXED BY sqlite_autoindex_enrichment_signal_1 WHERE g.kind='source_changed' AND g.source='letterboxd' AND g.part='credits' AND g.cause_ref=? AND EXISTS (SELECT 1 FROM catalog_enrichment_state s WHERE s.film_id=g.subject AND s.part='credits' AND s.source='letterboxd' AND s.status IN ('due','deferred_repair') AND s.held=0 AND COALESCE(s.retry_at,'')<=? AND COALESCE(s.reason,'')<>'owner_blocked' AND NOT ${DISAGREES}) AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=g.subject) ORDER BY g.subject LIMIT ?`,[FRONT_CAUSE,now,limit])).map(row=>row.film_id);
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
   rows=await many(handle,`SELECT DISTINCT s.film_id AS film_id FROM catalog_enrichment_state s WHERE s.film_id IN (SELECT value FROM json_each(?)) AND s.held=0 ${retrySql} AND ((s.part='film' AND s.status='active' AND s.reason='check_anchors') OR (s.part='core' AND s.status IN ('due','deferred_repair') AND NOT ${LOCKED_CORE})) AND NOT ${DISAGREES} AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.film_id)`,ignoreRetry?[JSON.stringify(ids)]:[JSON.stringify(ids),now]);
  }catch{rows=[];}
 }
 // The Person lane defers for a Diary Film only while its next attempt is near, so a long backoff never holds Person work.
 const diary=await diaryCoreWork(handle,{now,until:ignoreRetry?new Date(Date.parse(now)+DIARY_PERSON_HOLD_MS).toISOString():now,skip});
 // Readiness is the ONE canonical derivation (ADR 0244 decision 7, `usableCoreReadiness`), evaluated per candidate from indexed facts keyed by `film.id`: a stable alias, the `core` rows across sources and the usable fields. A terminal
 // core row alone is not readiness: terminal-but-empty metadata with another core still due stays an obligation, while a ready Film with only a refresh or another source's due core row earns no precedence. An unreadable fact is unsettled
 // and never selects (the ordinary service still works the Film).
 const candidates=[...new Set([...rows.map(row=>row.film_id),...diary.map(item=>item.filmId)])];
 const due=new Set();
 if(candidates.length){
  try{
   const json=JSON.stringify(candidates);
   const [claims,coreRows,metadata,anchorRows]=await Promise.all([
    many(handle,"SELECT DISTINCT film_id FROM film_external_id WHERE film_id IN (SELECT value FROM json_each(?)) AND trusted=1 AND conflicting=0 AND scheme IN ('tmdb','letterboxd')",[json]),
    many(handle,"SELECT film_id,source,status,json_extract(film_json,'$.coverage.anchorDigest') AS coverage_digest,json_extract(film_json,'$.coverage.absent') AS coverage_absent FROM catalog_enrichment_state WHERE part='core' AND film_id IN (SELECT value FROM json_each(?))",[json]),
    many(handle,"SELECT film_id,year,runtime,synopsis,poster,url,genres_json FROM film_metadata WHERE film_id IN (SELECT value FROM json_each(?))",[json]),
    many(handle,"SELECT e.film_id,e.scheme,e.value,e.trusted,e.conflicting,EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme=e.scheme AND o.value=e.value AND o.trusted=1 AND o.film_id<>e.film_id) AS other_owner,EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE e.scheme='tmdb' AND r.film_id=e.film_id AND r.movie_id=e.value AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)) AS retired FROM film_external_id e WHERE e.film_id IN (SELECT value FROM json_each(?)) AND e.scheme IN ('tmdb','letterboxd') AND e.trusted=1",[json]),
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
 // ADR 0279: an unsettled occurrence whose TMDB or Wikidata title was never fetched is addressed too, behind every first-core obligation. Not for `ignoreRetry`: the Person lane defers for a first core only.
 const titles=new Set();
 if(!ignoreRetry&&ids.length){
  // ADR 0286: the credits of a recent add are addressed with its titles; a parked (future retry), held or needs_attention row is not
  try{for(const row of await many(handle,`SELECT DISTINCT s.film_id AS film_id FROM catalog_enrichment_state s WHERE s.film_id IN (SELECT value FROM json_each(?)) AND ((s.part='localization' AND s.source IN ('tmdb','wikidata') AND s.source_version IS NULL) OR (s.part='credits' AND s.film_id IN (SELECT value FROM json_each(?)))) AND s.status IN ('due','deferred_repair') AND s.held=0 AND COALESCE(s.retry_at,'')<=? AND NOT ${DISAGREES} AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=s.film_id)`,[JSON.stringify(ids),JSON.stringify([...recent]),now]))if(!due.has(row.film_id))titles.add(row.film_id);}catch{/* the ordinary service still fetches them */}
 }
 const wanted=item=>!skip.has(item.filmId);
 // Watchlist obligations first, whole; the Diary follows and never stands before a Watchlist Film.
 const watchlist=[...listed.filter(item=>due.has(item.filmId)&&wanted(item)),...listed.filter(item=>titles.has(item.filmId)&&wanted(item))];
 const taken=new Set(watchlist.map(item=>item.filmId));
 return [...watchlist,...diary.filter(item=>due.has(item.filmId)&&!taken.has(item.filmId)).slice(0,DIARY_WINDOW).map(item=>({...item,diary:true}))].slice(0,limit).map(item=>({filmId:item.filmId,dueSince:item.dueAt??now,personal:true,available:null,addressed:true,...(item.diary?{diary:true}:{}),...(recent.has(item.filmId)?{recent:true}:{})}));
}
// ADR 0281: a Diary Film's first core is outstanding in the same way (while its next attempt is within ten minutes).
// Person skip must hold while a Watchlist occurrence's FIRST core is outstanding, not only while that core is currently runnable. The pick used to key the skip on `addressedFilms` (`retry_at<=now`). After a `processFilm` error the
// Film is deferred; a future `retry_at` stays an obligation here so the Person inbox cannot take the step slice. Availability-only pending (usable core already present) does not. The pick still uses `addressedFilms` and will not
// fetch a backed-off row. A listed occurrence with no enrichment row is not treated as outstanding: that would hold Person and the idle proof over every pending ack that is not C1 work (the oversized occurrence walk).
// Watchlist first-core itself retries on the next tick (`deferFilm` `nextTick`, and a transport outcome with `immediate`); ordinary Films keep the 1/5/15 minute ladder. -> same shape as addressedFilms.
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
const CORE_WHERE=RUNNABLE_PART_WHERE+" AND +s.part='core' AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_state t WHERE t.film_id=s.film_id AND t.part='core' AND t.status IN ('complete','complete_with_gaps'))";
const STREAMS=Object.freeze({
 runnable:{where:RUNNABLE_PART_WHERE,key:'COALESCE(s.retry_at,\'\'),s.due_since,s.film_id,s.part,s.source,s.slot',cursor:['','','','','',0],extra:`, ${LOCKED_CORE} AS locked, ${DISAGREES} AS disagree`},
 occupancy:{where:OCCUPANCY_PART_WHERE,key:'COALESCE(s.retry_at,\'\'),s.due_since,s.film_id,s.part,s.source,s.slot',cursor:['','','','','',0],extra:`, ${LOCKED_CORE} AS locked, ${DISAGREES} AS disagree`},
 anchor:{where:ANCHOR_WHERE,key:'COALESCE(s.retry_at,\'\'),s.due_since,s.film_id',cursor:['','',''],extra:', 0 AS locked, 0 AS disagree'},
 // ADR 0280: the due core rows of Films that have no terminal core, read from the runnable index with its own window, so an old credits or translation backlog cannot hide them behind the runnable head. Universal mode only.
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
export async function dueFilms(env,{now,window=BUDGET.window,skip=new Set(),addressedSkip=new Set(),maxPages=MAX_PAGES,cursors=null,universal=false,occurrences=null,availability='all'}){
 const handle=database(env);
 const examined={live:0,history:0},picked=new Map(),coreOnly=new Map(),blocked=[]; // `coreOnly`: the heads of the core stream, never merged into the ordinary window
 const coreFull=new Set(); // the cohort ranges whose core window did not reach the end of the range
 let pages=0,incomplete=false;
 for(const cohort of ['live','history']){
  for(const stream of Object.values(STREAMS).filter(item=>universal||(item!==STREAMS.core&&item!==STREAMS.coreLive)))for(const rangeName of rangesOf(stream)){
   if(stream===STREAMS.coreLive&&!coreFull.has(cohort+':'+rangeName))continue;
   const corePreference=stream===STREAMS.core||stream===STREAMS.coreLive;
   const range=RANGES[rangeName],key=range.key(stream);
   const cursorKey=[cohort,streamName(stream),rangeName].join(':');
   const fromAnchor=stream===STREAMS.anchor;
   let cursor=cursors?.get(cursorKey)||range.start(stream),found=0,exhausted=false;
   for(let page=0;page<maxPages&&found<window;page++){
    const tuple=cursor.map(()=>'?').join(',');
    // AIR-811 (decision 4): the `enabled` predicate is the control predicate while the universal flag is on (no membership join); the scoped membership EXISTS is unchanged while it is off.
    const enabledSql=universal?UNIVERSAL_SQL:'EXISTS (SELECT 1 FROM catalog_enrichment_member m JOIN catalog_enrichment_scope c ON c.scope=m.scope AND c.enabled=1 WHERE m.film_id=r.film_id)';
    const rows=await many(handle,`SELECT r.*, ${enabledSql} AS enabled FROM (SELECT s.film_id AS film_id,s.part AS part,s.source AS source,s.slot AS slot,s.due_since AS due_since,s.retry_at AS retry_at,COALESCE(s.retry_at,'') AS ra${stream.extra} FROM catalog_enrichment_state s WHERE s.cohort=? AND ${stream.where} AND ${range.where} AND (${key})>(${tuple}) ORDER BY ${key} LIMIT ?) AS r ORDER BY r.ra,r.due_since,r.film_id,r.part,r.source,r.slot`,[cohort,...range.bounds(now,cursor),...cursor,window]);
    pages++;if(!corePreference)examined[cohort]+=rows.length;
    const into=corePreference?coreOnly:picked;
    for(const row of rows){
     if(!Number(row.enabled)||skip.has(row.film_id))continue; // a disabled scope holds its work; a Film skipped in this run stays out of the run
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
 const preferMarked=universal&&picked.size>0&&await catchupMarkedPreference(env);
 const facts=await relevanceFacts(handle,[...picked.keys(),...coreOnly.keys()],{universal,occurrences,availability:availability==='all'});
 // ADR 0280: "lacks core" is derived from the state rows: a due core row or a pending anchor check, and no terminal core of any source.
 if(universal){
  const candidates=[...picked.values()].filter(item=>item.core).map(item=>item.filmId); // the core stream excludes terminal cores itself
  if(candidates.length)for(const row of await many(handle,"SELECT DISTINCT film_id FROM catalog_enrichment_state WHERE film_id IN (SELECT value FROM json_each(?)) AND part='core' AND status IN ('complete','complete_with_gaps')",[JSON.stringify(candidates)]))picked.get(row.film_id).core=false;
 }
 const out={live:[],background:[],blocked,examined,pages,incomplete,addressed:[],preferMarked,core:{live:[],background:[]}};
 const ordered=orderDueEntries([...picked.values(),...coreOnly.values()],preferMarked);
 // The three kinds of Film the drain takes a separate head from in each class (ADR 0280): the core stream's own, the window's Films that lack core, and the others.
 const kindOf=entry=>coreOnly.has(entry.filmId)?'stream':universal&&entry.core?'lacking':'rest';
 for(const entry of availability==='heads'?await classifyToHeads(handle,ordered,facts,universal,kindOf):ordered){
  const fact=facts.get(entry.filmId);
  (coreOnly.has(entry.filmId)?out.core:out)[classOf(universal,fact)].push({filmId:entry.filmId,dueSince:entry.dueSince,personal:fact.personal,available:fact.available,...(universal&&entry.core?{core:true}:{})});
 }
 // AIR-811 (O-2a): addressed obligations are selected by film_id AHEAD of the window; the caller works them first and then continues with the ordinary classes in the same pick (work-conserving).
 if(universal)out.addressed=await addressedFilms(handle,{now,occurrences,skip:new Set([...skip,...addressedSkip]),limit:window});
 return out;
}
// A new code version is a repair event: deferred repairable items of an OLDER version are pending a wake even while their retry is in the future. The reconcile counts this as runnable work, so a deploy alone starts the
// drainer that performs the wake; an item attempted by the running version records that version and is no longer pending.
export async function repairPending(env){
 return !!await one(database(env),"SELECT 1 FROM catalog_enrichment_state WHERE status='deferred_repair' AND failure_class='repairable' AND retry_at IS NOT NULL AND COALESCE(code_version,'')<>? LIMIT 1",[CODE_VERSION]);
}
// The narrow EPG yield (ADR 0219 decision 6, P4 = B). The evidence that an EPG publication or seal phase is ACTIVE AND PROGRESSING comes from the publication's OWN durable claim, read at the write boundary:
//   - a stage of the published EPG (`published_epg_stage`) that is `loading` or `validated` and whose publisher claim is still live (`claim_expires_at` ahead; the publisher renews it with every chunk, so a publisher that stopped
//     renewing stops holding enrichment within the contract's own claim TTL);
//   - the EPG-held resolver lease (`discovery_lease` with `holder_kind = 'epg'` and an expiry ahead).
// The `held` cutover marker of the published EPG authority is NOT a hold: it is an owner-gated authority state with no publisher and no heartbeat, so it could hold enrichment forever; the authority fences of the canonical writers still
// apply to every write. A stage whose claim expired (a stalled publisher), a published stage, a Discovery-held lease, no row and an unreadable row are NOT a hold: a failed or stalled EPG never holds enrichment and no timeout is
// invented. The hold ends the moment that state changes, so the caller re-checks on a SHORT interval (EPG_RECHECK_MS) instead of waiting for a lease expiry. -> {until: ms, evidence} or null.
export const EPG_RECHECK_MS=15000;
export const HOLD_CACHE_MS=5000;
export async function epgPublicationWindow(env,nowMs){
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
export async function deferFilm(env,{filmId,leaseId,generation,now,nextTick=false}){
 const row=await one(database(env),"SELECT MAX(transport_streak) AS streak FROM catalog_enrichment_state WHERE film_id=? AND ((status IN ('due','deferred_repair') AND part<>'film') OR (part='film' AND reason='check_anchors'))",[filmId]);
 const streak=Number(row?.streak??0)+1;
 const delayMin=nextTick?0:DEFER_MINUTES[Math.min(streak-1,DEFER_MINUTES.length-1)];
 const retryAt=new Date(Date.parse(now)+delayMin*60000).toISOString();
 const guard=await repairGuard(null,leaseId,generation,now);
 await database(env).prepare(`UPDATE catalog_enrichment_state SET transport_streak=?,retry_at=?,updated_at=? WHERE film_id=? AND ((part<>'film' AND status IN ('due','deferred_repair')) OR (part='film' AND reason='check_anchors')) AND ${guard.sql}`).bind(streak,retryAt,now,filmId,...guard.params).run();
 return retryAt;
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
export async function earliestWake(env,{now,universal=false,strict=false,aiOn=typeof env?.AI?.run==='function',reader=undefined}){
 // AIR-811: the SAME eligibility as the pick, with the retry reversed: a due row (part or anchor-check) that is not held, not locked, not blocked and not redirected and whose retry is in the future, and a runnable signal that
 // is waiting for its retry. Nothing that can never run is a wake time (a held, locked, disagreeing or `owner_blocked` row, a signal of a merged-away Film or of a disabled scope).
 const justified=justifiedFilms(universal),handle=database(env);
 const part=await one(handle,`SELECT MIN(s.retry_at) AS at FROM catalog_enrichment_state s WHERE ${justified} AND ${RUNNABLE_PART_WHERE} AND COALESCE(s.reason,'')<>'owner_blocked' AND NOT ${LOCKED_CORE} AND NOT ${DISAGREES} AND s.retry_at>?`,[now]);
 const anchor=await one(handle,`SELECT MIN(s.retry_at) AS at FROM catalog_enrichment_state s WHERE ${justified} AND ${ANCHOR_WHERE} AND s.retry_at>?`,[now]);
 let signal=null;
 try{signal=(await runnableSignals(env,{now,limit:1,universal,backedOff:true}))[0]?.retryAt??null;}catch(error){if(strict)throw error;signal=null;}
 // an open catch-up that is waiting between passes is a due time too (the parked run wakes for it); an absent table or row is nothing.
 let pass=null;
 if(universal){try{pass=await one(handle,"SELECT next_at AS at FROM catalog_enrichment_catchup WHERE id=1 AND closed_at IS NULL AND next_at IS NOT NULL AND next_at>?",[now]);}catch(error){if(strict)throw error;pass=null;}}
 // the Person lane (AIR-756): a backed-off retry or a recheck of a finished unit; scope off or an absent table is nothing.
 // AIR-815 22:30: while a Watchlist first-core obligation is outstanding (including backoff), Person is not a wake reason — otherwise park recheck sees Person runnable, cancels the park, and the inbox eats the next slice.
 let personWake=null,deferPerson=false;
 if(universal){
  try{
   const occurrences=await readAllOccurrences(reader===undefined?registeredReader:reader,{limit:BUDGET.window,source:env});
   if((await outstandingWatchlistCore(env,{now,occurrences})).length)deferPerson=true;
  }catch(error){if(strict)throw error;}
 }
 try{if(!deferPerson)personWake=await nextPersonWake(env,{now,aiOn});}catch(error){if(strict)throw error;personWake=null;}
 const times=[part?.at,anchor?.at,signal,pass?.at,personWake].filter(Boolean).sort();
 return times[0]??null;
}

// RUNNABLE WORK for the wake, the reconcile cron and the park and retire re-checks: the SAME facts as the drain pick, in one function. A runnable signal (the universal predicate while the flag is on), a pending `present` of a
// merged-away Film (moot work), a code-version repair wake, a due open catch-up page, a due Film (the universal predicate while on, the scoped one while off) or an addressed obligation of a known occurrence, or a stream that
// stopped at its page budget (maybe runnable). An UNKNOWN capability (a partial schema, an unreadable control) is not runnable and never falls back to the scoped behaviour; the Monitor reports it. -> boolean
export async function hasRunnableWork(env,{now,reader=undefined,state=null,aiOn=typeof env?.AI?.run==='function'}){
 state=state||await readUniversal(env);
 if(state.schema==='malformed'||state.schema==='unavailable')return false;
 const universal=state.enabled;
 if((await runnableSignals(env,{now,limit:1,universal})).length)return true;
 if(universal){
  if(await mootPending(env)>0)return true;
  const catchup=await readCatchup(env);
  if(catchup.state==='open'&&(!catchup.nextAt||catchup.nextAt<=now))return true;
 }
 const occurrences=universal?await readAllOccurrences(reader===undefined?registeredReader:reader,{limit:BUDGET.window,source:env}):null;
 let outstanding=[];
 if(universal){
  try{outstanding=await outstandingWatchlistCore(env,{now,occurrences});}catch{outstanding=[];}
 }
 // Person is not a reason to stay runnable while a Watchlist first-core obligation exists (including backoff); otherwise park recheck cancels a backoff park and the inbox eats the next slice
 if(!outstanding.length&&await hasPersonRunnable(env,{now,aiOn}))return true; // scope off or a pre-0065 schema reads false inside the store; any other failure makes the proof unknown, as for the Film side
 const due=await dueFilms(env,{now,universal,occurrences,availability:'none'});
 // The leased drain always performs the version wake. Only probe it here if it could change the decision.
 return due.live.length+due.background.length+due.core.live.length+due.core.background.length+due.addressed.length>0||due.incomplete||repairPending(env);
}

// The PROVEN idle verdict of ADR 0247 decision 4: 'idle' only when the capability is known, nothing is runnable (the drain's own eligibility) AND nothing is deferred to a future retry (`earliestWake`).
// 'runnable' | 'held' (a retry, backoff or catch-up pass is due later) | 'unknown' (an unreadable or partial capability, or a failed read) are never idle, so an episode is never sealed over work still owed.
export async function idleProof(env,{now,reader=undefined,scheduling=false}){
 const state=await readUniversal(env);
 if(state.schema==='malformed'||state.schema==='unavailable')return 'unknown';
 try{
  if(await hasRunnableWork(env,{now,reader,state}))return 'runnable';
 }catch(error){
  // Scheduling used to do its own runnable check: keep its failure observable to the caller.
  if(scheduling)throw error;
  return 'unknown';
 }
 try{
  // STRICT: a failed future-retry read is unknown, never "nothing deferred" (the scheduling callers keep their best-effort reads)
  if(await earliestWake(env,{now,universal:state.enabled,strict:true,reader}))return 'held';
  return 'idle';
 }catch{return 'unknown';}
}

// One run. opts: {runId, clock:()=>iso, tools, fetchImpl, coordinator, budget, shouldYield?:async()=>boolean, maxFilms?}. -> {stop, wakeAt?, counts}
export async function drain(rawEnv,{runId,clock=()=>new Date().toISOString(),tools,fetchImpl:rawFetch,coordinator=null,budget=BUDGET,shouldYield=null,personAi=null,maxFilms=Infinity,gateReuse=true,handoff=null,occurrenceAfter=null,ownerInstance=null}){
 // every request the sources actually send, a redirect hop included, is counted at the fetch boundary (a cooldown skip sends none)
 const sent={n:0};
 const fetchImpl=rawFetch?(...args)=>{sent.n++;return rawFetch(...args);}:rawFetch;
 const {env,counter}=countingEnv(rawEnv);
 // AIR-688: ONE time-bounded gate scope per drain (see createGateReuse); `gateReuse:false` is the measured baseline. Every batch still asserts the marker in its own transaction.
 if(gateReuse)env.gateReuse=createGateReuse();
 // The background share is measured in COMMITTED units across runs (a handover must not reset it): the recent runs' outbox entries are the baseline.
 let baseLive=0,baseBackground=0,baseCore=0,baseRest=0;
 let holdSuspected=false,newest=true;
 try{for(const row of await many(database(rawEnv),"SELECT counts_json FROM catalog_enrichment_tick WHERE tick_id NOT LIKE 'person:%' ORDER BY started_at DESC LIMIT 20")){try{const c=JSON.parse(row.counts_json);if(newest){holdSuspected=c.stop==='yield';newest=false;}baseLive+=Number(c.committedLive)||0;baseBackground+=Number(c.committedBackground)||0;baseCore+=Number(c.committedCore)||0;baseRest+=Number(c.committedRest)||0;}catch{/* a malformed entry counts as nothing */}}}catch{/* no outbox: no baseline */}
 const counts={personUnits:0,personSignals:0,personRearmed:0,personSettled:0,personAi:0,personErrors:0,personAiTokens:0,personAiMicroUsd:0,personAiUnknown:0,personAiUnusable:0,personAiExhausted:0,personAiBrokenExhausted:0,films:0,signals:0,units:0,addressed:0,catchupPages:0,moot:0,committedLive:0,committedBackground:0,committedCore:0,committedRest:0,statements:0,failedStatements:0,requests:0,transport:0,failed:0,disagreements:0,steps:0,errors:0,yields:0,deferred:0,stepStates:{},gapSettled:0,zeroUnitSteps:0,provenance:emptyProvenanceCounts(),bySource:{}};
 const holdCache={at:null,value:null},cursors=new Map();
 // The occurrence list is read forward from a CURSOR that survives iterations, steps and handovers (the run record carries it): a head of ineligible, availability-only or backed-off occurrences is passed over, never re-read forever.
 let occAfter=typeof occurrenceAfter==='string'||(occurrenceAfter&&typeof occurrenceAfter==='object')?occurrenceAfter:null;
 const finish=(stop,extra={})=>({stop,occurrenceAfter:occAfter,...extra,counts:{...counts,statements:counter.statements,failedStatements:counter.failed,requests:sent.n,...rateOf(counter)}});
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
 let result;
 // Films this run processed without any progress (blocked, waiting, nothing due): not picked again in this run, so a deferred or blocked Film can never keep a run spinning.
 const personSkip=new Set();let aiCursor=null,aiSettled=false,receiptsSettled=false,personDown=false,personMeasured=false;
 // measured tokens and cost of a model batch are summed as they are; an unknown usage is counted as unknown, never as zero (ADR 0236: measured/unknown token and cost contract)
 // AIR-1003: `personAiWrittenByAttempt` {"1".."5": committed answers} appears only once one was written
 const addPersonAi=ran=>{
  if(ran.unusable)counts.personAiUnusable++;
  counts.personAiExhausted+=ran.exhausted||0;
  counts.personAiBrokenExhausted+=ran.brokenExhausted||0;
  for(const [attempt,n] of Object.entries(ran.writtenByAttempt||{})){const by=counts.personAiWrittenByAttempt||={};by[attempt]=(by[attempt]||0)+n;}
  addPersonCost(ran.cost);
 };
 const addPersonCost=cost=>{if(!cost)return;if(cost.known){counts.personAiTokens+=cost.inputTokens+cost.outputTokens;counts.personAiMicroUsd+=Math.round(cost.usd*1e6);}else counts.personAiUnknown++;};
 // AIR-1003: the step's Person floor and the demoted queue (read once per step).
 let floorUnits=0,floorAttempts=0,demoted=null,sparedErrors=0,aiThrows=0;
 // ADR 0287: the queue of the Persons of Watchlist and programme Films; `done` once a load found nothing (or failed) in this step
 let priority={queue:[],done:false};
 // a thrown AI unit leaves its row unchanged (no `retry_at`, no failure count): the first one of a step only skips that row or page, so one bad input does not hold back the others; the second turns AI off for the step
 const aiOn=()=>typeof personAi==='function'&&aiThrows<2;
 // AIR-1003: one step walks the AI page list at most once: from where this step began to the end, then from the head up to that place
 const walks={ordinary:{start:undefined,wrapped:false},demoted:{start:undefined,wrapped:false}};
 // only the ordinary walk rests: the demoted one is a small set whose Persons become askable as soon as their lookups recover
 const resting=()=>{const w=aiCursor.ordinary;return w.after===null&&w.restUntil!==null&&w.restUntil>clock();};
 const skip=new Set(),addressedSkip=new Set(); // `addressedSkip`: a core-only (addressed) pick that came back idle is not a reason to skip the Film's other runnable parts
 // AIR-816: what Person signal admission has spent in this step, and whether the last pick saw Film work (assumed until the first pick has looked)
 let signalStatements=0,filmWaiting=true;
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

 // AIR-1003: a failed demoted read or consume turns the priority off for this step; the ordinary Person picks go on and the failing read is not repeated. It is counted and logged, but it is not one of the failures that stop the lane.
 function demotedOff(error){
  demoted.ids=[];demoted.queue=[];sparedErrors++;
  counts.personErrors++;counts.lastError=String(error?.code||'person_demoted').slice(0,80);
  logPersonFailure('demoted',error);
 }

 // ONE Person pick. `klass` null is a floor unit: committed, but not charged to a class share. -> progressed
 async function runPersonPick(personPick,klass){
  let progressed=false;
  if(demoted?.queue&&!personPick.aiPage)demoted.queue=demoted.queue.filter(work=>personUnitKey(work)!==personUnitKey(personPick));
  priority.queue=priority.queue.filter(work=>work!==personPick&&(work.aiPage||personUnitKey(work)!==personUnitKey(personPick)));
  const commit=()=>{counts.personUnits++;if(klass==='live')counts.committedLive++;else if(klass)counts.committedBackground++;};
  try{
   if(personPick.priority&&personPick.aiPage){
    const ran=await runPersonAi(env,{persons:personPick.persons,aiRunner:personAi,generation,leaseId,now:clock()});
    if(ran.ran){counts.personAi+=ran.results.length;addPersonAi(ran);}
    tallyPersonAi(counts,{ran,at:clock()});
    progressed=ran.ran===true||ran.settled>0;
    counts.steps++;
    if(progressed)commit();
   }else if(personPick.aiPage){
    // one page of the AI fallback (historical Persons the lookups left without a name), as the unit of the historical share
    // the walk continues where the last step left it (stored before the model call, so a thrown page is passed by it too)
    const key=personPick.demoted?'demoted':'ordinary',w=aiCursor[key],walk=walks[key];
    if(walk.start===undefined)walk.start=w.after;
    const from=w.after;
    if(from===null)w.asked=false;
    const page=await personAiPage(env,{now:clock(),after:from,until:walk.wrapped?walk.start:null,...(personPick.demoted?{ids:demoted.ids}:{})});
    w.after=page.next??(walk.wrapped?walk.start:null);
    await writeAiCursor(env,aiCursor);
    let ran;
    try{ran=await runPersonAi(env,{persons:page.persons,aiRunner:personAi,generation,leaseId,now:clock()});}
    finally{
     const asked=w.asked;
     if(!ran||ran.ran)w.asked=true;
     if(page.next===null){
      // the end of the list: a whole pass that asked nothing rests; else a walk that began past the head goes on from the head
      if(key==='ordinary'&&!walk.wrapped&&!w.asked)w.restUntil=new Date(Date.parse(clock())+AI_REST_MS).toISOString();
      if(!walk.wrapped&&(w.asked||key==='demoted')&&walk.start!==null)walk.wrapped=true;
      else if(personPick.demoted)demoted.queue=demoted.queue.filter(work=>work!==personPick);
      else aiSettled=true;
     }
     if(asked!==w.asked||(page.next===null&&w.restUntil!==null))await writeAiCursor(env,aiCursor);
    }
    if(ran.ran){counts.personAi+=ran.results.length;addPersonAi(ran);progressed=true;}
    tallyPersonAi(counts,{ran,at:clock()});
    if(ran.settled>0)progressed=true;
    counts.steps++;
    if(progressed)commit();
   }else{
    const result=await runPersonUnit(env,{work:personPick,generation,leaseId,now:clock(),fetchImpl,coordinator,aiRunner:typeof personAi==='function'?personAi:null});
    counts.steps++;
    if(personPick.source==='ai'){if(result.ran){counts.personAi+=result.results?.length||0;addPersonAi(result);}tallyPersonAi(counts,{ran:result,at:clock()});}
    else tallyPersonUnit(counts,{work:personPick,result,at:clock()});
    progressed=personPick.source==='ai'?(result.ran===true&&result.results?.some(item=>item.status==='applied'))||result.settled>0:result.recorded===true||result.status==='applied';
    if(progressed)commit();
    else personSkip.add(personUnitKey(personPick));
   }
  }catch(error){
   // a Person failure is its own: the lane stops for this run after three, and the Film work (and the run) carry on; it never ends the drain through the Film error count
   counts.personErrors++;
   if(personPick.source==='ai'||personPick.aiPage){
    aiThrows++;sparedErrors++; // counted and logged, not one of the three that stop the lane
    if(!aiOn())priority.queue=priority.queue.filter(work=>work.source!=='ai'&&!work.aiPage);
    if(!personPick.aiPage)personSkip.add(personUnitKey(personPick)); // a thrown page is passed by its cursor
    if(!aiOn()&&demoted?.queue)demoted.queue=demoted.queue.filter(work=>work.source!=='ai'&&!work.aiPage);
   }else personSkip.add(personUnitKey(personPick));
   counts.lastError=String(error?.code||'person_unit').slice(0,80);
   logPersonFailure('unit',error);
   if(counts.personErrors-sparedErrors>=3)personDown=true;
  }
  return progressed;
 }

 async function loop(){
  // AIR-1013: the front list is read once per run, and again when this run consumed one of its signals. A Film gets one step per run; a Letterboxd transport outcome or cooldown ends the priority for the run.
  let front=null,frontOff=false;
  const frontDone=new Set();
  for(;;){
   // a step starts only when the remaining budget covers its own work plus the reserve (no whole-Film-fit rule: a Film spans as many steps and runs as it needs)
   if(counter.statements+budget.stepEstimate+budget.reserve>budget.statements||counter.statements>=budget.handoverAt||(budget.requestsHandoverAt&&sent.n>=budget.requestsHandoverAt))return finish('handover');
   const fresh=await readControl(env);
   if(fresh.state==='paused')return finish('paused');
   if(fresh.state!=='active')return finish('not_active');
   if(fresh.generation!==generation)return finish('generation_moved');
   if(!await renewLease(env,{leaseId,now:clock()}))return finish('lease_lost');
   // (the narrow yield is decided below, after the inbox: signal consumption and anchor planning write only the producer's own state, never canonical Film or Person state)
   // the inbox first: runnable signals are consumed exactly once, each by one guarded batch; one failing signal never blocks the others
   let consumed=0,caught=false;
   // AIR-811: the universal flag, once per iteration. Off (or an old schema): every branch below is the scoped behaviour that existed before. `handoff` is the injected ADR 0232 occurrence reader (the bundle cannot import it here);
   // no reader, a failed read and a partial schema are UNKNOWN, a proven absent capability is inert.
   const capability=await readUniversal(env);
   // An UNKNOWN capability (a partial staged schema, an unreadable control) never falls back to the scoped behaviour for active data: the run backs off (the parked wait of the error tiers) and the Monitor reports the schema.
   if(capability.schema==='malformed'||capability.schema==='unavailable'){counts.lastError='universal_'+capability.schema;return finish('error_backoff');}
   const universal=capability.enabled;
   let occurrences=null,occurrencesMore=false;
   if(universal){
    occurrences=await readAllOccurrences(handoff!==null?handoff:registeredReader,{limit:budget.window||BUDGET.window,source:env,after:occAfter});
    occurrencesMore=occurrences.state==='present'&&occurrences.next!==null;
   }
   for(const signal of await runnableSignals(env,{now:clock(),limit:50,universal})){
    // the inbox is budgeted like every other statement: what the budget cannot cover stays pending for the successor (it is durable and re-armed by nothing)
    if(counter.statements+budget.reserve>=budget.statements||counter.statements>=budget.handoverAt)break;
    const outcome=await consumeSignal(env,{signal,generation,leaseId,now:clock(),pick:capability});
    if(outcome.consumed){consumed++;counts.signals++;if(signal.cause===FRONT_CAUSE)front=null;}
   }
   if(universal&&counter.statements+budget.reserve<budget.statements&&counter.statements<budget.handoverAt){
    // the moot rule closes a `present` signal of a merged-away Film; the catch-up (when its row is open) first seeds the live tail AHEAD of the pass, then advances ONE page. Both are guarded batches that write only the
    // producer's own state; neither fetches upstream.
    try{counts.moot+=(await mootPresent(env,{generation,leaseId,now:clock(),pick:capability})).closed;}catch{/* a moot pass never blocks the run */}
    try{
     const cu=await readCatchup(env);
     if(cu.state==='open'){
      await seedAhead(env,{generation,leaseId,now:clock(),filmIds:occurrences?.state==='present'?occurrences.ordered.map(item=>item.filmId):[]});
      const step=await catchupStep(env,{generation,leaseId,now:clock()});
      if(step.progress){caught=true;counts.catchupPages++;}
     }
    }catch{/* the catch-up never blocks ordinary work: it resumes from its durable cursor */}
   }
   // AIR-815 / ADR 0244 O-2a: probe outstanding Watchlist first-core AFTER Film inbox/catch-up and BEFORE the Person inbox. `#1836` used currently-runnable `addressedFilms` (`retry_at<=now`); a deferred Watchlist Film then
   // opened the Person inbox (`g1369` personSignals=150 during backoff). Person signals stay durable. The pick still uses `addressedFilms` and will not fetch a backed-off row. Scope off is still ONE read; a lane failure never
   // blocks Film work. In-run skip/addressedSkip do not reopen Person: a failed pick must not donate the rest of the slice to the inbox.
   let outstanding=[];
   if(universal){
    try{outstanding=await outstandingWatchlistCore(handle,{now:clock(),occurrences,limit:budget.window||BUDGET.window});}catch{outstanding=[];}
   }
   let personPicks={live:null,background:null},personScope=null,personStage='scope',admissionCapped=false;
   const room=()=>counter.statements+budget.reserve<budget.statements&&counter.statements<budget.handoverAt;
   try{
    personScope=await personScopeOn(env);
    if(personScope?.executor)personScope=null; // ADR 0290: the Person executor is selected
    if(personScope&&!outstanding.length){
     initPersonTick(counts); // AIR-981: the proven Person counters exist only in a tick whose lane ran
     personStage='signals';
     // AIR-1003: the demoted Persons first (their inventory is read once per step), then the FIFO inbox inside the step's admission share
     if(!demoted){
      demoted={ids:[],queue:null};
      try{
       demoted.ids=await demotedIds(env);
       const early=await consumeDemotedSignals(env,{ids:demoted.ids,generation,leaseId,now:clock(),canStart:room,limit:budget.demotedSignals??BUDGET.demotedSignals});
       counts.personSignals+=early;consumed+=early;
      }catch(error){demotedOff(error);}
     }
     // AIR-816: admission is inside its share of the step while Film work waits; past it the inbox is not even read
     const share=budget.handoverAt*(budget.personSignalShare??BUDGET.personSignalShare),before=counter.statements;
     const inShare=()=>{if(filmWaiting&&signalStatements+counter.statements-before>=share){admissionCapped=true;return false;}return true;};
     const signals=inShare()?await consumePersonSignals(env,{scope:personScope,generation,leaseId,now:clock(),canStart:()=>room()&&inShare()}):0;
     signalStatements+=counter.statements-before;
     counts.personSignals+=signals;consumed+=signals;
     // one bounded settlement pass of the name receipts per run (a lost acknowledgment or a restart leaves them pending)
     personStage='maintenance';
     if(!receiptsSettled&&room()){receiptsSettled=true;try{await mootPersonSignals(env,{generation,leaseId,now:clock(),limit:50});}catch{counts.personErrors++;/* signals of merged-away Persons stay for the next run */}try{counts.personSettled+=await settlePersonReceipts(env,{now:clock()});}catch{counts.personErrors++;/* a settlement failure never blocks the units: they are re-driven by their own state */}}
     if(room()){const rearmed=await rearmPersonRechecks(env,{generation,leaseId,now:clock()});counts.personRearmed+=rearmed;consumed+=rearmed;}
     // coverage, retries and backlog of the Person state by the existing `metrics` read. It scans the whole state table, so it runs at most about once an hour across instances (`claimMetrics`). A tick without the keys was not measured: never 0.
     if(!personMeasured&&room()){personMeasured=true;try{if(await claimPersonMetrics(env,{now:clock()})){const m=await personMetrics(env);counts.personBacklog=m.backlog;counts.personComplete=m.complete;counts.personTotal=m.total;counts.personRetries=m.rows.reduce((sum,row)=>sum+row.retries,0);counts.personPortraitPresent=m.portrait?.present??0;counts.personPortraitAbsent=m.portrait?.absent??0;counts.personPortraitUnusable=m.portrait?.unusable??0;counts.personPortraitFailing=m.portrait?.failing??0;counts.personPortraitSourcesPresent=m.portraitSources?.present??0;counts.personPortraitSourcesAbsent=m.portraitSources?.absent??0;counts.personPortraitSourcesUnusable=m.portraitSources?.unusable??0;}}catch{/* a failed measurement is simply not reported */}}
     personStage='select';
     if(aiOn()&&!aiCursor)aiCursor=await readAiCursor(env);
     personPicks=await peekPersonDue(env,{now:clock(),skip:personSkip,aiOn:aiOn()});
     priority.queue=priority.queue.filter(work=>work.aiPage||!personSkip.has(personUnitKey(work)));
     // while Film work waits the selection follows the step's first Film: its reads must not cost that Film its unit (AIR-816)
     const spare=counts.films||!filmWaiting;
     if(!priority.queue.length&&!priority.done&&spare&&room())try{
      const loaded=await priorityPersonWork(env,{now:clock(),aiOn:aiOn(),skip:personSkip,key:personUnitKey,
       consume:async ids=>{const n=await consumeDemotedSignals(env,{ids,generation,leaseId,now:clock(),canStart:room,limit:budget.prioritySignals??BUDGET.prioritySignals});counts.personSignals+=n;consumed+=n;return n;},
       aiItem:async(ids,after)=>{const {persons,next}=await personAiPage(env,{now:clock(),ids,after,unnamed:false});return {next,item:persons.length?{source:'ai-page',personId:'',part:'name',dueSince:'',aiPage:true,priority:true,persons}:null};}});
      priority.queue=loaded.queue;priority.done=!loaded.queue.length;
     }catch(error){
      // a failed priority read turns the priority off for this step; the ordinary picks go on
      priority.done=true;sparedErrors++;counts.personErrors++;counts.lastError=String(error?.code||'person_priority').slice(0,80);
      logPersonFailure('priority',error);
     }
     if(priority.queue.length)personPicks.live=priority.queue[0];
     // AIR-1003: the floor below serves the demoted Persons without an external name first: their due external name lookups and (with a runner) AI retries, then (with a runner) their AI page. Their rows are reopened as `new`, so the ordinary picks already order them ahead of history.
     if(!demoted.queue)try{
      demoted.queue=await demotedWork(env,{ids:demoted.ids,now:clock(),limit:budget.demotedWindow??BUDGET.demotedWindow,aiOn:aiOn()});
      // the page follows due AI retries too: a retry that stays due must not keep the never-attempted demoted Persons off their page
      if(demoted.queue.every(work=>work.source==='ai')&&aiOn()&&demoted.ids.length)demoted.queue.push({source:'ai-page',personId:'',part:'name',dueSince:'',aiPage:true,demoted:true});
     }catch(error){demotedOff(error);}
     demoted.queue=demoted.queue.filter(work=>!personSkip.has(personUnitKey(work)));
     // the Workers AI fallback takes its turn through the SAME class pick, as a unit of the historical share (a Person the lookups left without a name; only with an injected runner, none while AI is off)
     if(aiOn()&&!aiSettled&&!personPicks.background&&room()&&!resting())personPicks.background={source:'ai-page',personId:'',part:'name',dueSince:'',aiPage:true};
    }
   }catch(error){counts.personErrors++;counts.lastError=String(error?.code||'person_lane').slice(0,80);logPersonFailure(personStage,error);personPicks={live:null,background:null};}
   if(personDown)personPicks={live:null,background:null};
   // AIR-1003: the Person floor of this step. It runs ahead of the Film pick (a long Film ends its step) and is charged to no class share; Watchlist first-core still defers Person altogether, and a lane that stopped stays stopped.
   const floorPick=personScope&&!outstanding.length?demoted?.queue?.[0]||personPicks.live||personPicks.background:null;
   // AIR-816: the Film keeps the head of the step. Ahead of the step's first Film only ONE floor unit runs; the rest of the floor follows it.
   const floor=Math.min(budget.personFloor??BUDGET.personFloor,counts.films?Infinity:1);
   // The request handover needs no check of its own here: it is taken at the top of the iteration and nothing between sends a request. The floor respects the EPG publication hold: without it a floor unit would write ahead of
   // the Film step that yields.
   if(floorPick&&!personDown&&floorUnits<floor&&floorAttempts<floor*2&&counts.films<maxFilms&&room()&&!await publicationHold()){
    floorAttempts++;
    if(await runPersonPick(floorPick,null))floorUnits++;
    continue;
   }
   const due=await dueFilms(env,{now:clock(),skip,addressedSkip,cursors,universal,occurrences,window:budget.window||BUDGET.window,availability:'heads'});
   // forward progress: a window with no addressed candidate is passed over (the cursor moves to the continuation; the end of the list wraps to the head), a window with one stays until it is worked
   if(universal&&occurrences?.state==='present'&&!due.addressed.some(item=>!item.diary))occAfter=occurrences.next;
   let cleared=0;
   if(due.blocked.length){try{cleared=await deferBlocked(env,{blocked:due.blocked,leaseId,generation,now:clock()});counts.deferred+=cleared;}catch{/* the in-run pass still excludes them: they are not picked */}}
   // O-2a: an addressed obligation (a due identity or core item of a known unsettled occurrence) is worked FIRST; a Film with a positive personal fact is `live`, so the background share is unchanged. The pick is work-conserving:
   // the next iteration continues with the ordinary classes.
   // The precedence lives INSIDE the live class: the class is chosen first by the committed-unit share (a due background Film keeps its guaranteed share however many obligations are added), and only a `live` pick takes the
   // addressed Film ahead of the paged live head. No hard quota is invented: with no background work due the live class runs as before.
   // ADR 0280: the other work keeps its share of committed units. A Diary obligation yields it (ADR 0281); a Watchlist one stays ahead.
   if(!frontOff&&front===null)front=await frontFilms(env,{now:clock()});
   const frontHead=(!frontOff&&front?.find(id=>!skip.has(id)&&!frontDone.has(id)))||null;
   const restTurn=(baseRest+counts.committedRest)*7<baseCore+counts.committedCore;
   const yieldDiary=restTurn&&due.live.some(item=>!item.core);
   const addressed=due.addressed.find(item=>!skip.has(item.filmId)&&!(item.diary&&yieldDiary))||null;
   const waiting=lane=>due[lane].length>0||due.core[lane].length>0;
   filmWaiting=waiting('live')||waiting('background')||!!addressed||!!frontHead;
   // ADR 0281: Films that lack core, of either class, go before any other Film work; while other work waits too, it keeps about one committed unit (or attempt) in eight. The tier is chosen before the class, so the
   // live/background share applies inside the tier and a background Film that lacks core never waits on live credits or translations. The addressed obligation stays ahead of both.
   const lackingOf=lane=>{const lacking=[...due[lane].filter(item=>item.core),...due.core[lane]];if(!due.preferMarked)lacking.sort(byDueSince);return lacking[0]||null;};
   const restOf=lane=>due[lane].find(item=>!item.core)||null;
   const restTier=!(lackingOf('live')||lackingOf('background'))||(restTurn&&!!(frontHead||restOf('live')||restOf('background')));
   // AIR-1013: in the other work's tier the front Film stands for both classes (offered as `background`), ahead of every other Film there, live ones included
   const frontPick=frontHead&&{filmId:frontHead,front:true};
   const ordinaryHead=lane=>!restTier?lackingOf(lane):frontPick?(lane==='background'?frontPick:null):restOf(lane);
   const headOf=lane=>(lane==='live'&&addressed)||ordinaryHead(lane);
   const klass=nextLane({filmLive:!!headOf('live'),filmBackground:!!headOf('background'),personLive:!!personPicks.live,personHistory:!!personPicks.background,committedLive:baseLive+counts.committedLive,committedBackground:baseBackground+counts.committedBackground});
   if(!klass){
    if(consumed||caught||admissionCapped)continue; // new work may have become due by the signals just consumed, or by the catch-up page just written; a capped inbox is admitted now that no Film waits
    // progress without a pick is still progress: rows were deferred out of the head, or a stream stopped at its page budget and continues from its cursor; both are bounded by the statement budget, which hands over
    if(cleared>0||due.incomplete||occurrencesMore)continue;
    const wakeAt=await earliestWake(env,{now:clock(),universal,aiOn:typeof personAi==='function',reader:handoff!==null?handoff:undefined});
    return wakeAt?finish('parked',{wakeAt}):finish('idle');
   }
   if(counts.films>=maxFilms)return finish('handover');
   const personPick=personPicks[klass];
   // AIR-816: Person units never hold due Films (ADR 0236 section 5). The class may be chosen for a Person alone while the only due Films are of the OTHER class; the Person bound is then measured against those Films too.
   const filmClass=headOf(klass)?klass:headOf(klass==='live'?'background':'live')?(klass==='live'?'background':'live'):klass;
   const filmPick=headOf(filmClass);
   // fairness: with Film work due in the class the Person lane takes at most one unit in four (pickInLane); a Person unit never waits behind Films that are not there
   // AIR-1013: while front Films wait, the Person lane keeps its floor only, not its share of the picks
   if(personPick&&!frontHead&&!personDown&&pickInLane({filmDue:!!filmPick,personDue:true,committedFilm:counts.units,committedPerson:counts.personUnits-floorUnits})==='person'){
    await runPersonPick(personPick,klass);
    continue;
   }
   const pickAddressed=filmClass==='live'&&addressed?addressed:null;
   const pick=pickAddressed||ordinaryHead(filmClass);
   // a Film that lacks core gets core only (its credits and translations wait their turn as ordinary work)
   const coreTurn=!pickAddressed&&!!pick.core;
   const firstCore=outstanding.some(item=>item.filmId===pick.filmId);
   if(pickAddressed)counts.addressed++;
   let step;
   // the unit-group gate: before EVERY group of units of a Film the producer asks whether the remaining budget covers it plus the finalize-and-successor reserve (no whole-Film-fit rule: a Film resumes from its persisted state)
   let held=null;
   const gate={canStart:()=>counter.statements+(budget.unitEstimate||60)+budget.reserve<=budget.statements&&counter.statements<budget.handoverAt&&(!budget.requestsHandoverAt||sent.n<budget.requestsHandoverAt),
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
   try{step=await processFilm(env,{progress,filmId:pick.filmId,leaseId,generation,now:clock(),tools,fetchImpl,coordinator,budget:gate,universal,firstCore,...(pickAddressed?{parts:pickAddressed.recent?RECENT_ADD_PARTS:ADDRESSED_PARTS}:coreTurn?{parts:['core'],coreTurn}:{})});}
   catch(error){
    // Reactive yield (ADR 0219 decision 6): a storage or authority failure defers THIS Film for the rest of the run and the independent work continues; repeated failures back the whole run off. Never a crash.
    // AIR-816: the tick keeps `<code or error name>@<stage>` and each throw is one log line, so a defect that repeats is not the bare word "error".
    const failure=filmFailure(error,progress.stage);
    logFilmFailure(pick.filmId,failure,{tick:tickId});
    counts.errors++;skip.add(pick.filmId);counts.lastError=((failure.code||failure.name||'error')+'@'+failure.stage).slice(0,80);
    try{await deferFilm(env,{filmId:pick.filmId,leaseId,generation,now:clock(),nextTick:firstCore});counts.deferred++;}catch{/* the in-run skip still holds */}
    if(counts.errors>=3)return finish('error_backoff');
    continue;
   }
   counts.steps++;
   if(pick.front){
    counts.front=(counts.front||0)+1;
    if(step.state!=='partial')frontDone.add(pick.filmId);
    if(step.report?.transport?.some(item=>item.source==='letterboxd'))frontOff=true;
   }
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
    // AIR-1013: a front Film is one turn in both shares, whatever its cast committed, so it does not push the other work away
    const turns=pick.front?1:committed;
    if(filmClass==='live')counts.committedLive+=turns;else counts.committedBackground+=turns;
    // an attempt counts as one, so a blocked head of either kind cannot hold the turn
    // ADR 0286: an addressed pick is one turn of the eighth, whatever it committed: a large cast must not hand the other work a long run ahead of the Films that lack core
    if(pickAddressed||coreTurn)counts.committedCore+=pickAddressed?1:Math.max(1,committed);else counts.committedRest+=Math.max(1,turns);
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
