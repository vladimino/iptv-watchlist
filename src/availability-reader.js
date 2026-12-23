// AIR-849 / ADR 0248 decisions 6 to 10 (E1c): the coherent by-film availability reader, the whole-window read (`readAvailabilityWindow`, which has its own header below; the next paragraphs describe the by-film read). The page read of decision 10 (`openAvailabilityPage`, AIR-856) is DORMANT. Consumers: the Person catalog, through `src/person-film-facts.js`: the by-film read for the marks of a page, the window read for the programme filter.
// Every other surface still uses the legacy bridges
// (the FilmAggregate storage-id bridge, the Worker TMDB map). It only reads D1: no write, no repair, no R2, no network.
//
// One read is: (1) the inert-schema probe and the published-EPG marker (one statement each), (2) the shared identity resolver's verdicts for the requested Films
// (`resolveFilmIdentityBatch` with the pair veto, the one identity contract of decision 3, with its captured read-sets and digests), (3) ONE snapshot statement returning
// the marker, the show rows of the survivors and their redirect ancestors (bounded reverse walk: at most IDENTITY_MAX_REDIRECT_HOPS deep and at most
// IDENTITY_MAX_FILMS Films per root, the walk itself stopped by a SQL LIMIT), the per-Film runtimes from canonical metadata, the indexed probes of decision 7
// (unbound rows per Film from its authorized claims, the run-level reference-less probe), per-root row totals, and the in-snapshot revalidation of every captured
// identity read-set (`captureGuardSql`, the SQL twin of `identityDigest`, evaluated over the captured payloads inside the same statement), and (4) the
// published-generation fence re-read. The resolver's own capture is several statements by its design (ADR 0216); the snapshot re-checks each capture against the
// rows it returns, so a claim or ledger-only movement between capture and snapshot fails that Film's guard in the same statement and its rows are withheld
// (`identity_moved`), never accepted from a mixed read. The revalidation token binds the two: the digest is over the marker, rows, ancestors, runtimes, resolver
// digests, guard results and probe results, so a late bind, a correction, a redirect or a claim change moves the token and the consumer re-reads.
//
// Validation is decision 6, never a weaker second verdict: a Film's rows count only when the resolver verdict for its stored Film is found/redirected AND every typed
// reference of the row is among that survivor's authorized claims in the same result. Anything else is stale: excluded for every consumer, coverage `incomplete`
// (`stale_binding`), never shown on another Film and never re-attached here. A read never returns a Film-level "absent" and is never the ADR 0232 proof: an empty
// valid show set is the ADR 0114 `unavailable` state computed from known shows, with coverage `known_only` or `incomplete` beside it.
//
// Caps: a per-Film cap and a request cap, rows ordered by (start_ms, channel_id). An exhausted cap
// returns the shown prefix with typed `partial` (`cap_exhausted`) and the affected Films `incomplete`; nothing is truncated silently. The values below are
// provisional tuning defaults, not product constraints: a caller may pass smaller ones (tests do), and a larger need is a measured change, not a gate.
import {database,many,one,readAuthority,readBatch} from './film-person-authority.js';
import {resolveFilmIdentityBatch,createStatementBudget,parseTypedFilmId,IDENTITY_MAX_FILMS,IDENTITY_MAX_REDIRECT_HOPS,IDENTITY_MAX_ROUNDS,captureGuardPayload,captureGuardSql,heldIdentityRead,identityOfSet,identitySetSpecs,IDENTITY_GATE_STATEMENTS,IDENTITY_SET_STATEMENTS} from './film-aggregate-resolver.js';
import {sha256Hex} from './sha256-sync.js';
import {carryRunSql,effectiveRowsOf} from './published-epg.js';
import {filmAvailability,AVAILABILITY_ARCHIVE_MS,AVAILABILITY_SOON_MS} from './domain/film-availability.js';

export const AVAILABILITY_READ_PER_FILM_MAX=50;
export const AVAILABILITY_READ_REQUEST_MAX=500;
// The window read (ADR 0248, amendment of 22 December 2026): the most rows any one of its statements may return. A production window holds about 14 200 rows; above the cap the read is unavailable.
export const AVAILABILITY_WINDOW_ROW_MAX=40000;
export const AVAILABILITY_READ_STATEMENT_BUDGET=40;
export const AVAILABILITY_COVERAGE_KNOWN_ONLY='known_only';
export const AVAILABILITY_COVERAGE_INCOMPLETE='incomplete';

// The inert-schema probe (the E1a predicate text, kept with the other copies in published-epg.js and discovery-authority.js): columns present on both show tables.
export const AVAILABILITY_COLUMNS_PROBE_SQL="SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_show' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%' AND sql LIKE '%canonical_film_id%')+(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_stage_row' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%') AS n";
const MARKER_SQL="SELECT (SELECT json_object('rows',COUNT(*),'mode',MAX(mode),'cutover',MAX(cutover),'programmeRunId',MAX(programme_run_id),'generation',MAX(generation)) FROM published_epg_authority WHERE id=1) AS marker";
const markerOf=row=>{
 const marker=typeof row?.marker==='string'?JSON.parse(row.marker):row?.marker;
 if(!marker||marker.rows!==1)return null;
 return {mode:marker.mode??null,cutover:marker.cutover??null,programmeRunId:marker.programmeRunId??null,generation:marker.generation==null?null:Number(marker.generation)};
};
const markerUsable=marker=>marker&&marker.mode==='d1'&&marker.cutover==='open'&&typeof marker.programmeRunId==='string'&&marker.programmeRunId.length>0;
const sameMarker=(a,b)=>!!a&&!!b&&a.mode===b.mode&&a.cutover===b.cutover&&a.programmeRunId===b.programmeRunId&&a.generation===b.generation;
const unavailable=(reason,extra={})=>({status:'unavailable',http:503,reason,films:[],...extra});

// The one snapshot of the by-film read. Binds, in order: roots JSON [[requestedId, survivorId], ...], the bound pinned run, perFilmCap+1 (ROW_NUMBER bound),
// requestCap+1 (LIMIT), lid claims [[requestedId, lid], ...], the run (lid probe), tmdb claims [[requestedId, tmdb], ...], the run (tmdb probe), the run
// (reference-less probe), guard payloads [[requestedId, capturePayload], ...], the run (per-root totals). The reverse ancestor walk stops at
// `ancLimit` rows inside the statement (the caller passes roots*(IDENTITY_MAX_FILMS+1)+1, so one extra row proves the walk itself overflowed) and at
// IDENTITY_MAX_REDIRECT_HOPS deep; `depthCut` names the roots whose walk was cut by depth. The unbound probes seek the partial indexes of decision 9 on
// (programme_run_id, source_lid) / (programme_run_id, source_tmdb); the reference-less probe seeks its partial index and stops at one row; the show rows seek
// ancestors through the recursive walk over film_redirect (from_id PK) joined CROSS to the by-film partial index on canonical_film_id, so the planner drives
// from the bounded ancestor set, never scans the run. `guardFailed` lists the roots whose captured read-set no longer guards inside this same statement.
//
// `held` (availabilityOfResolution) is the same statement for a caller that already holds the Film's resolution: the pinned run is read from the marker row inside the statement instead of a bind
// (so no earlier marker read and no race with it), and the identity read-set of that resolution is returned by the same snapshot (`held.columns`, binds last) instead of the captured guards.
//
// `windowed` (the page read of decision 10) restricts the show rows and the per-root totals to `start_ms>=? AND start_ms<?`, two more binds right after each of their runs. The probes stay run-wide.
//
// `carried` (the typed Film read of the permanent page, held form only) adds the ADR 0267 carry-over: the rows are the effective rows of the pinned run and its carry run, the same predicate as the Finds
// readers, picked inside this statement. Each show tuple then ends with its run, and the unbound probes cover the same rows.
const PINNED_RUN='(SELECT programme_run_id FROM published_epg_authority WHERE id=1)';
export function availabilityByFilmSnapshotSql(ancLimit,held=null,windowed=false,carried=false){
 const run=held?PINNED_RUN:'?',within=windowed?' AND s.start_ms>=? AND s.start_ms<?':'';
 const pinned='(SELECT run FROM pin)',inRun=carried?effectiveRowsOf('s',pinned,'(SELECT carry FROM pin)')+' AND (s.programme_run_id='+pinned+" OR s.basis='discovery')":'s.programme_run_id='+run;
 const limit=Number.isSafeInteger(ancLimit)&&ancLimit>0?ancLimit:129;
 return 'WITH RECURSIVE '+(carried?'pin(run,carry) AS MATERIALIZED (SELECT '+PINNED_RUN+','+carryRunSql(PINNED_RUN)+'),':'')+'roots(requested,survivor) AS (SELECT json_extract(v.value,\'$[0]\'),json_extract(v.value,\'$[1]\') FROM json_each(?) v),'
 +'anc(film_id,requested,depth) AS (SELECT survivor,requested,0 FROM roots UNION ALL SELECT r.from_id,a.requested,a.depth+1 FROM anc a CROSS JOIN film_redirect r ON r.to_film_id=a.film_id WHERE a.depth<'+IDENTITY_MAX_REDIRECT_HOPS+' LIMIT '+limit+'),'
 +'anc_ids AS (SELECT DISTINCT film_id,requested FROM anc),'
 +'capped AS (SELECT s.canonical_film_id,s.film_id,s.channel_id,s.channel,s.start_ms,s.end_ms,s.epg_title,s.basis,s.source_lid,s.source_tmdb,'+(carried?'s.programme_run_id AS run,':'')+'a.requested AS requested_id,ROW_NUMBER() OVER (PARTITION BY a.requested ORDER BY s.start_ms,s.channel_id,s.film_id) AS rn FROM anc_ids a CROSS JOIN published_epg_show s ON s.canonical_film_id=a.film_id WHERE '+inRun+within+' AND s.canonical_film_id IS NOT NULL) '
 +'SELECT '
 +'(SELECT json_object(\'rows\',COUNT(*),\'mode\',MAX(mode),\'cutover\',MAX(cutover),\'programmeRunId\',MAX(programme_run_id),\'generation\',MAX(generation)) FROM published_epg_authority WHERE id=1) AS marker,'
 +'(SELECT COUNT(*) FROM anc) AS ancRows,'
 +'(SELECT IFNULL(json_group_array(requested),\'[]\') FROM (SELECT DISTINCT a.requested FROM anc a WHERE a.depth='+IDENTITY_MAX_REDIRECT_HOPS+' AND EXISTS (SELECT 1 FROM film_redirect r WHERE r.to_film_id=a.film_id))) AS depthCut,'
 +'(SELECT json_group_array(json_array(film_id,requested)) FROM (SELECT film_id,requested FROM anc_ids ORDER BY requested,film_id LIMIT 129)) AS ancestors,'
 +'(SELECT json_group_array(json_array(requested,n)) FROM (SELECT requested,COUNT(DISTINCT film_id) AS n FROM anc_ids GROUP BY requested)) AS ancestorCounts,'
 +'(SELECT json_group_array(json_array(requested,survivor,runtime)) FROM roots r LEFT JOIN film_metadata m ON m.film_id=r.survivor) AS runtimes,'
 +'(SELECT json_group_array(json_array(requested_id,canonical_film_id,film_id,channel_id,channel,start_ms,end_ms,epg_title,basis,source_lid,source_tmdb'+(carried?',run':'')+')) FROM (SELECT * FROM capped WHERE rn<=? ORDER BY start_ms,channel_id,film_id,requested_id LIMIT ?)) AS shows,'
 +'(SELECT IFNULL(json_group_array(json_array(root,n)),\'[]\') FROM (SELECT root,COUNT(*) AS n FROM ('
 +'SELECT json_extract(c.value,\'$[0]\') AS root FROM json_each(?) c CROSS JOIN published_epg_show s ON '+inRun+' AND s.canonical_film_id IS NULL AND s.source_lid IS NOT NULL AND s.source_lid=json_extract(c.value,\'$[1]\')'
 +' UNION ALL '
 +'SELECT json_extract(c.value,\'$[0]\') AS root FROM json_each(?) c CROSS JOIN published_epg_show s ON '+inRun+' AND s.canonical_film_id IS NULL AND s.source_tmdb IS NOT NULL AND s.source_tmdb=json_extract(c.value,\'$[1]\')'
 +') GROUP BY root)) AS unbound,'
 +'(SELECT COUNT(*) FROM (SELECT 1 FROM published_epg_show WHERE programme_run_id='+run+' AND source_lid IS NULL AND source_tmdb IS NULL LIMIT 1)) AS referenceLess,'
 +(held?'':'(SELECT json_group_array(json_extract(g.value,\'$[0]\')) FROM json_each(?) g WHERE NOT '+captureGuardSql("json_extract(g.value,'$[1]')")+') AS guardFailed,')
 +'(SELECT json_group_array(json_array(requested,n)) FROM (SELECT a.requested,COUNT(*) AS n FROM anc_ids a CROSS JOIN published_epg_show s ON s.canonical_film_id=a.film_id WHERE '+inRun+within+' GROUP BY a.requested)) AS rootTotals'+(held?','+held.columns:'');
}

const parseJsonColumn=(value,fallback)=>{if(value==null)return fallback;try{const parsed=typeof value==='string'?JSON.parse(value):value;return parsed??fallback;}catch{return fallback;}};
const rowToShow=tuple=>({canonicalFilmId:String(tuple[1]),filmId:String(tuple[2]),channelId:String(tuple[3]),channel:tuple[4]??null,startMs:Number(tuple[5]),endMs:tuple[6]==null?null:Number(tuple[6]),epgTitle:tuple[7]??null,basis:tuple[8]??null,sourceLid:tuple[9]==null?null:String(tuple[9]),sourceTmdb:tuple[10]==null?null:String(tuple[10]),...(tuple.length>11?{programmeRunId:String(tuple[11])}:{})});
const authorizedRefs=(row,authorized)=>{
 const lids=new Set(authorized?.letterboxd_lid||[]),tmdbs=new Set((authorized?.tmdb_movie||[]).map(String));
 return (row.sourceLid===null||lids.has(row.sourceLid))&&(row.sourceTmdb===null||tmdbs.has(String(row.sourceTmdb)));
};
const tokenOf=body=>'sha256:'+sha256Hex(JSON.stringify(body));

async function readMarker(db,budget){
 if(budget&&!budget.take(1))return {budgetExceeded:true};
 try{return {marker:markerOf(await one(db,MARKER_SQL))};}
 catch{return {marker:null};}
}
// The prelude of the by-film read: inert probe, marker, budget. Returns {db,budget,marker} or a typed unavailable result.
async function prelude(env,options){
 const budget=options.budget||createStatementBudget(options.budgetLimit??AVAILABILITY_READ_STATEMENT_BUDGET);
 const db=database(env);
 if(!db)return unavailable('canonical_read_unavailable',{statements:budget.used});
 if(!budget.take(1))return unavailable('budget_exceeded',{statements:budget.used});
 let probe;
 try{probe=await one(db,AVAILABILITY_COLUMNS_PROBE_SQL);}
 catch{return unavailable('canonical_read_unavailable',{statements:budget.used});}
 if(Number(probe?.n)!==2)return unavailable('availability_schema_absent',{statements:budget.used});
 const {marker,budgetExceeded}=await readMarker(db,budget);
 if(budgetExceeded)return unavailable('budget_exceeded',{statements:budget.used});
 if(!markerUsable(marker))return unavailable('published_marker_invalid',{marker,statements:budget.used});
 return {db,budget,marker};
}
async function fenceMoved(db,budget,expected){
 if(!budget.take(1))return 'budget_exceeded';
 const {marker}=await readMarker(db,null);
 return sameMarker(marker,expected)?null:'generation_moved';
}

// The one evaluation of a by-film snapshot row (decisions 6 and 7), shared by every by-film read: which rows count, the coverage and its reasons, the ADR 0114 state and the revalidation token.
function evaluateByFilm({requested,rootInfo,guardBuildFailed,snap,marker,ancLimit,perFilmMax,requestMax,nowMs}){
 const ancestors=parseJsonColumn(snap.ancestors,[]);
 const ancestorCounts=new Map(parseJsonColumn(snap.ancestorCounts,[]).map(([root,n])=>[String(root),Number(n)]));
 const ancTruncated=Number(snap.ancRows)>=ancLimit;
 const depthCut=new Set(parseJsonColumn(snap.depthCut,[]).map(String));
 const guardFailed=new Set([...parseJsonColumn(snap.guardFailed,[]).map(String),...guardBuildFailed]);
 const rootTotals=new Map(parseJsonColumn(snap.rootTotals,[]).map(([root,n])=>[String(root),Number(n)]));
 const runtimes=new Map(parseJsonColumn(snap.runtimes,[]).map(([requestedId,,runtime])=>[String(requestedId),runtime==null?null:Number(runtime)]));
 const showTuples=parseJsonColumn(snap.shows,[]);
 const globalTruncated=showTuples.length>requestMax;
 const rowsByRoot=new Map(requested.map(id=>[id,[]]));
 for(const tuple of showTuples.slice(0,globalTruncated?requestMax:undefined))rowsByRoot.get(String(tuple[0]))?.push(rowToShow(tuple));
 const unbound=new Map(parseJsonColumn(snap.unbound,[]).map(([root,n])=>[String(root),Number(n)]));
 const referenceLess=Number(snap.referenceLess)>0;
 const films=requested.map(requestedId=>{
  const {result,survivor}=rootInfo.get(requestedId);
  const reasons=[];
  const rows=rowsByRoot.get(requestedId)||[];
  let valid=[];
  if(guardFailed.has(requestedId)){
   // The captured identity read-set moved between capture and this snapshot (claim, redirect,
   // retirement or ledger-only): nothing from this mixed read is accepted for the Film.
   reasons.push('identity_moved');
   if(rows.length)reasons.push('stale_binding');
   valid=[];
  }else if(!survivor){
   if(rows.length)reasons.push('stale_binding');
   else reasons.push(result?.verdict==='absent'?'identity_absent':result?.reason||'identity_'+(result?.verdict||'unavailable'));
   valid=[];
  }else if(ancTruncated||depthCut.has(requestedId)||(ancestorCounts.get(requestedId)??0)>IDENTITY_MAX_FILMS){
   reasons.push('identity_fanout');
  }else{
   valid=rows.filter(row=>authorizedRefs(row,result.authorized));
   if(valid.length!==rows.length)reasons.push('stale_binding');
  }
  if(survivor&&!guardFailed.has(requestedId)){
   const total=rootTotals.get(requestedId)??0;
   if(total>perFilmMax||rows.length<Math.min(total,perFilmMax))reasons.push('cap_exhausted');
   valid=valid.slice(0,perFilmMax);
  }
  if(survivor&&(unbound.get(requestedId)??0)>0)reasons.push('unbound_rows');
  // The resolver keeps a bounded number of aliases per scheme: rows naming one beyond it were neither probed nor accepted, so nothing about them is known.
  if(survivor&&result.aliasOverflow?.some(scheme=>scheme!=='tmdb_tv'))reasons.push('alias_overflow');
  if(referenceLess)reasons.push('reference_less_run');
  const runtimeMinutes=survivor?(runtimes.get(requestedId)??null):null;
  const availability=filmAvailability(valid.map(row=>({start:row.startMs,end:row.endMs})),nowMs,{runtimeMinutes});
  const coverage=reasons.length?AVAILABILITY_COVERAGE_INCOMPLETE:AVAILABILITY_COVERAGE_KNOWN_ONLY;
  return {filmId:requestedId,survivorFilmId:survivor,coverage,reasons,partial:coverage===AVAILABILITY_COVERAGE_INCOMPLETE,shows:valid,availability,runtimeMinutes};
 });
 const partial=films.some(film=>film.partial);
 const token=tokenOf({marker,requested,rows:showTuples,ancestors,ancRows:Number(snap.ancRows),depthCut:[...depthCut],guardFailed:[...guardFailed].sort(),rootTotals:[...rootTotals.entries()].sort(),runtimes:[...runtimes.entries()].sort(),unbound:[...unbound.entries()].sort(),referenceLess,directives:[perFilmMax,requestMax],
  digests:requested.map(id=>rootInfo.get(id).result?.capture?.digest??null)});
 return {films,partial,token,globalTruncated};
}

// Reads the known shows and the ADR 0114 availability of each requested canonical Film (`film:…` ids), grouped by its resolved survivor. See the header for validation, caps and coverage.
export async function readAvailabilityByFilm(env,filmIds,{nowMs,budgetLimit,perFilmMax=AVAILABILITY_READ_PER_FILM_MAX,requestMax=AVAILABILITY_READ_REQUEST_MAX,budget:givenBudget}={}){
 if(!Number.isFinite(nowMs))return {status:'invalid',http:400,reason:'invalid_now',films:[]};
 const requested=[];
 for(const id of Array.isArray(filmIds)?filmIds:[]){
  let parsed=null;try{parsed=parseTypedFilmId(String(id));}catch{parsed=null;}
  if(!parsed||parsed.scheme!=='film')return {status:'invalid',http:400,reason:'invalid_film_id',films:[]};
  if(!requested.includes(parsed.value))requested.push(parsed.value);
 }
 if(!requested.length)return {status:'ok',http:200,films:[],token:null,statements:0};
 const pre=await prelude(env,{budget:givenBudget,budgetLimit});
 if(pre.status)return pre;
 const {db,budget,marker}=pre;
 const {results}=await resolveFilmIdentityBatch(env,requested,{budget,pairVeto:true});
 if(results.some(result=>result?.verdict==='unavailable'))return unavailable(results.find(result=>result?.verdict==='unavailable')?.reason||'canonical_read_unavailable',{marker,statements:budget.used});
 const rootsJson=[],lidClaims=[],tmdbClaims=[],guardsJson=[],guardBuildFailed=new Set(),rootInfo=new Map();
 requested.forEach((requestedId,index)=>{
  const result=results[index];
  const survivor=result&&result.filmId?result.filmId:null;
  rootInfo.set(requestedId,{result,survivor});
  rootsJson.push([requestedId,survivor??requestedId]);
  for(const lid of result?.authorized?.letterboxd_lid||[])lidClaims.push([requestedId,String(lid)]);
  for(const tmdb of result?.authorized?.tmdb_movie||[])tmdbClaims.push([requestedId,String(tmdb)]);
  try{guardsJson.push([requestedId,captureGuardPayload(result.capture)]);}
  catch{guardBuildFailed.add(requestedId);}
 });
 if(!budget.take(1))return unavailable('budget_exceeded',{marker,statements:budget.used});
 const ancLimit=requested.length*(IDENTITY_MAX_FILMS+1)+1;
 let snap;
 try{snap=await one(db,availabilityByFilmSnapshotSql(ancLimit),[JSON.stringify(rootsJson),marker.programmeRunId,perFilmMax+1,requestMax+1,JSON.stringify(lidClaims),marker.programmeRunId,JSON.stringify(tmdbClaims),marker.programmeRunId,marker.programmeRunId,JSON.stringify(guardsJson),marker.programmeRunId]);}
 catch{return unavailable('canonical_read_unavailable',{marker,statements:budget.used});}
 const snapMarker=markerOf(snap);
 if(!sameMarker(snapMarker,marker))return unavailable('generation_moved',{marker:snapMarker,statements:budget.used});
 const moved=await fenceMoved(db,budget,marker);
 if(moved)return unavailable(moved,{marker,statements:budget.used});
 const read=evaluateByFilm({requested,rootInfo,guardBuildFailed,snap,marker,ancLimit,perFilmMax,requestMax,nowMs});
 return {status:read.partial?'partial':'ok',http:200,marker,films:read.films,token:read.token,statements:budget.used,caps:{perFilmMax,requestMax,globalTruncated:read.globalTruncated}};
}

// The held-resolution form of the by-film read, for a request that already resolved the Film (the aggregate): ONE statement, no probe, no gate, no second resolution and no closing marker read.
// It returns the statement, not an answer: the caller runs {sql, params} on its own counted binding, passes the one row to `read(row, nowMs)`, and AFTER its other reads runs the same statement
// again and compares `token` (the before/after fence of decision 8, which also covers the marker and the generation). `read` answers like readAvailabilityByFilm for one Film: {status:'ok'|'partial',
// film, token, marker} or a typed `unavailable`. Validation, caps, coverage and token are the shared evaluation above. Absent columns make the statement itself fail (`no such column`).
export function availabilityOfResolution(resolution,{perFilmMax=AVAILABILITY_READ_PER_FILM_MAX,carry=false}={}){
 const filmId=resolution.filmId,held=heldIdentityRead(resolution),ancLimit=IDENTITY_MAX_FILMS+2,requestMax=perFilmMax+1;
 const claims=list=>JSON.stringify((list||[]).map(value=>[filmId,String(value)]));
 return {
  sql:availabilityByFilmSnapshotSql(ancLimit,held,false,carry),
  params:[JSON.stringify([[filmId,filmId]]),perFilmMax+1,requestMax+1,claims(resolution.authorized?.letterboxd_lid),claims(resolution.authorized?.tmdb_movie),...held.params],
  read(row,nowMs){
   const marker=markerOf(row);
   if(!marker||marker.mode!=='d1'||marker.cutover!=='open')return unavailable('published_marker_invalid',{marker});
   if(!markerUsable(marker))return unavailable('no_published_generation',{marker});
   const result=held.read(row);
   if(result.verdict==='unavailable')return unavailable(result.reason,{marker});
   const {films,token}=evaluateByFilm({requested:[filmId],rootInfo:new Map([[filmId,{result,survivor:result.filmId??null}]]),guardBuildFailed:new Set(),snap:row,marker,ancLimit,perFilmMax,requestMax,nowMs});
   return {status:films[0].partial?'partial':'ok',http:200,marker,film:films[0],token};
  },
 };
}

// ---- Decision 10: list, filter and sort over the pinned run's product window, one PAGE at a time ----
//
// The window of a production generation holds thousands of Films, and the resolver captures at most IDENTITY_MAX_FILMS Films per statement, so the identity of the whole window is never resolved. The work is split:
// - CANDIDATES (one statement, no identity verdict): the start and end of the window's attached rows, grouped by the stored Film and its forward redirect chain, or of the given Films only. The ADR 0114 function
//   computes from ALL of a Film's rows the state and the sort key it would have if nothing about it were refused.
// - READ (the resolver with the pair veto and the by-film snapshot above): the decisive answer, only for the Films a page needs, in page order.
// The candidates only order and prune; they are never an answer. That is exact because validation can remove rows or make a Film `incomplete`, and it can do nothing else:
// - a Film read `known_only` had none of its rows removed, so its key IS the candidate key, and a Film read `incomplete` has no value: the valued order is the candidate order without the refused Films;
// - removing rows never makes a recording, so a Film with no candidate recording is not `available`, and a Film whose candidate state is `unavailable` stays so. Only `soon` can appear by refusing a recording.
// Whatever differs beyond that moved while the request was running: the request ends typed and is repeated, it never skips or repeats a Film on a mixed read.

// The product window of the driver at an instant: rows whose start is in [asOf - 72 h, asOf + futureMs), 24 h unless a caller asks for more (only the «Программа» window does, ADR 0284).
export function availabilityWindowRange(asOfMs,{futureMs=AVAILABILITY_SOON_MS}={}){
 return {fromMs:asOfMs-AVAILABILITY_ARCHIVE_MS,toMs:asOfMs+futureMs,archiveMs:AVAILABILITY_ARCHIVE_MS,soonMs:AVAILABILITY_SOON_MS};
}
// The sort value of one read Film, or null when it has none: only a `known_only` Film in the ADR 0114 `available` or `soon` state carries a value (rank 0/1, then
// archiveUntil resp. appearsAt ascending; a `soon` with no known hour sorts after the known hours of its rank). Films with no known show, an `unavailable` state,
// or incomplete coverage have no value and sort in the missing phase.
export function availabilitySortKey(film){
 if(!film||film.coverage!==AVAILABILITY_COVERAGE_KNOWN_ONLY)return null;
 const availability=film.availability;
 if(availability?.state==='available')return {rank:0,valueMs:Number(availability.archiveUntil),filmId:String(film.filmId)};
 if(availability?.state==='soon')return {rank:1,valueMs:availability.appearsAt==null?null:Number(availability.appearsAt),filmId:String(film.filmId)};
 return null;
}
// The order of the valued part. `desc` reverses it; the missing phase (film_id order, both directions) is the consumer's second phase and never reverses.
export function compareAvailabilityKeys(a,b,direction='asc'){
 const sign=direction==='desc'?-1:1;
 if(a.rank!==b.rank)return sign*(a.rank-b.rank);
 const av=a.valueMs??Number.POSITIVE_INFINITY,bv=b.valueMs??Number.POSITIVE_INFINITY;
 if(av!==bv)return av<bv?-sign:sign;
 return a.filmId<b.filmId?-sign:a.filmId>b.filmId?sign:0;
}

// Provisional tuning, not a product constraint: the statements one request may spend on identity and snapshots. When it ends, `read` answers the Films it finished and the page ends typed and resumable.
export const AVAILABILITY_PAGE_STATEMENTS=160;
// The resolver advances all its groups together, so a budget too small for every Film finishes none. A read therefore asks for no more Films than this many for each statement left (measured: 2.5 to 4).
const FILMS_PER_STATEMENT=2;
// One Film alone never needs more: the resolver's gate, its rounds and the snapshot.
const LONE_FILM_STATEMENTS=IDENTITY_GATE_STATEMENTS+IDENTITY_MAX_ROUNDS+1;
// The domain cannot answer this request. `reason` is typed; the consumer refuses the availability facet for it, never its basic result.
export const availabilityUnavailable=reason=>Object.assign(new Error(reason),{code:'availability_unavailable',reason});

const PAGE_OPEN_SQL='SELECT (SELECT json_object(\'rows\',COUNT(*),\'mode\',MAX(mode),\'cutover\',MAX(cutover),\'programmeRunId\',MAX(programme_run_id),\'generation\',MAX(generation)) FROM published_epg_authority WHERE id=1) AS marker,'
 +'(SELECT COUNT(*) FROM (SELECT 1 FROM published_epg_show WHERE programme_run_id='+PINNED_RUN+' AND source_lid IS NULL AND source_tmdb IS NULL LIMIT 1)) AS referenceLess';
// One row per start instant: [film.id, end, runtime] of each show. The canonical runtime is read only for a show without a valid end of its own, the only case ADR 0114 uses it for.
const candidatesSql=shows=>'SELECT start_ms AS start,json_group_array(json_array(film,end_ms,CASE WHEN end_ms>start_ms THEN NULL ELSE (SELECT runtime FROM film_metadata WHERE film_id=film) END)) AS shows FROM ('+shows+') GROUP BY start_ms';
// Binds: run, fromMs, toMs. The driver of decision 10: bounded by the broadcasts of the window, never by the catalog, and read in the order of its index without a sort. Only a row stored under a redirected
// Film walks a chain. The index is named because without statistics the planner has two more indexes that begin with the run.
export const AVAILABILITY_WINDOW_CANDIDATES_SQL=candidatesSql('SELECT s.start_ms,s.end_ms,CASE WHEN r.from_id IS NULL THEN s.canonical_film_id ELSE '
 +'(WITH RECURSIVE hop(id,depth) AS (SELECT r.to_film_id,1 UNION ALL SELECT n.to_film_id,h.depth+1 FROM hop h CROSS JOIN film_redirect n ON n.from_id=h.id WHERE h.depth<'+IDENTITY_MAX_REDIRECT_HOPS+') SELECT id FROM hop ORDER BY depth DESC LIMIT 1) END AS film '
 +'FROM published_epg_show s INDEXED BY published_epg_show_by_generation LEFT JOIN film_redirect r ON r.from_id=s.canonical_film_id WHERE s.programme_run_id=? AND s.start_ms>=? AND s.start_ms<? AND s.canonical_film_id IS NOT NULL');
// Binds: the Film ids as JSON, run, fromMs, toMs. The same shows of the given Films and their redirect ancestors, by the by-film index.
export const AVAILABILITY_FILM_CANDIDATES_SQL='WITH RECURSIVE anc(film,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT a.film,r.from_id,a.depth+1 FROM anc a CROSS JOIN film_redirect r ON r.to_film_id=a.id WHERE a.depth<'+IDENTITY_MAX_REDIRECT_HOPS+') '
 +candidatesSql('SELECT s.start_ms,s.end_ms,a.film FROM anc a CROSS JOIN published_epg_show s INDEXED BY published_epg_show_by_film ON s.canonical_film_id=a.id AND s.programme_run_id=? AND s.start_ms>=? AND s.start_ms<?');

// Opens the availability of one page. `binding` is what the page cursor carries, {t: asOf of the first page, r: pinned run, g: generation}; a first page has none and is evaluated at `nowMs`.
// Answers {stale:true} when the pinned run or generation of the binding moved, throws availabilityUnavailable, or returns the page's reads. All of them answer at the one `asOf` and for the one pinned run.
export async function openAvailabilityPage(env,{nowMs,binding=null,statementLimit=AVAILABILITY_PAGE_STATEMENTS,perFilmMax=AVAILABILITY_READ_PER_FILM_MAX}={}){
 const refuse=reason=>{throw availabilityUnavailable(reason);};
 const asOf=binding?binding.t:nowMs,db=database(env),budget=createStatementBudget(statementLimit);
 if(!Number.isFinite(asOf))refuse('invalid_now');
 if(!db)refuse('canonical_read_unavailable');
 const {fromMs,toMs}=availabilityWindowRange(asOf),stats={statements:0,filmsRead:0};
 const sql=async(run,text,params)=>{
  stats.statements++;
  try{return await run(db,text,params);}
  catch(error){return refuse(/no such column/i.test(String(error?.message??error))?'availability_schema_absent':'canonical_read_unavailable');}
 };
 const opened=await sql(one,PAGE_OPEN_SQL,[]),marker=markerOf(opened);
 if(!marker||marker.mode!=='d1'||marker.cutover!=='open')refuse('published_marker_invalid');
 if(!markerUsable(marker))refuse('no_published_generation');
 if(binding&&(binding.r!==marker.programmeRunId||binding.g!==marker.generation))return {stale:true};
 const referenceLess=Number(opened.referenceLess)>0,run=marker.programmeRunId;

 // Map of film.id to {state, key} over the known rows as stored. A Film without a window row is absent from it.
 const candidatesOf=rows=>{
  const films=new Map();
  for(const row of rows)for(const [filmId,end,runtime] of parseJsonColumn(row.shows,[])){
   if(!films.has(filmId))films.set(filmId,{shows:[],runtime:null});
   const film=films.get(filmId);
   film.shows.push({start:row.start,end});
   film.runtime??=runtime;
  }
  for(const [filmId,{shows,runtime}] of films){
   const availability=filmAvailability(shows,asOf,{runtimeMinutes:runtime});
   films.set(filmId,{state:availability.state,key:availabilitySortKey({filmId,coverage:AVAILABILITY_COVERAGE_KNOWN_ONLY,availability})});
  }
  return films;
 };

 // The by-film snapshot of `ids` with their verdicts. One guard per distinct capture: the Films of one resolver group share their read-set. A Film with more ancestors than the walk may return is that
 // Film's fan-out only, so an overflowing statement is repeated for each half. Answers the Films it could pay for, in order.
 const snapshotOf=async(ids,results,own)=>{
  if(!own.take(1))return [];
  const rootInfo=new Map(),roots=[],lids=[],tmdbs=[],guards=new Map(),ancLimit=ids.length*(IDENTITY_MAX_FILMS+1)+1,requestMax=ids.length*(perFilmMax+1);
  ids.forEach((id,index)=>{
   const result=results[index],survivor=result.filmId??null;
   rootInfo.set(id,{result,survivor});roots.push([id,survivor??id]);
   for(const lid of result.authorized?.letterboxd_lid||[])lids.push([id,String(lid)]);
   for(const tmdb of result.authorized?.tmdb_movie||[])tmdbs.push([id,String(tmdb)]);
   if(result.capture&&!guards.has(result.capture.digest))guards.set(result.capture.digest,captureGuardPayload(result.capture));
  });
  const snap=await sql(one,availabilityByFilmSnapshotSql(ancLimit,null,true),[JSON.stringify(roots),run,fromMs,toMs,perFilmMax+1,requestMax+1,JSON.stringify(lids),run,JSON.stringify(tmdbs),run,run,JSON.stringify([...guards]),run,fromMs,toMs]);
  if(!sameMarker(markerOf(snap),marker))refuse('generation_moved');
  if(parseJsonColumn(snap.guardFailed,[]).length)refuse('identity_moved');
  if(Number(snap.ancRows)>=ancLimit&&ids.length>1){
   const half=Math.ceil(ids.length/2),first=await snapshotOf(ids.slice(0,half),results.slice(0,half),own);
   return first.length<half?first:[...first,...await snapshotOf(ids.slice(half),results.slice(half),own)];
  }
  return evaluateByFilm({requested:ids,rootInfo,guardBuildFailed:new Set(),snap,marker,ancLimit,perFilmMax,requestMax,nowMs:asOf}).films;
 };
 // Verdicts, then the snapshot, inside one budget: the Films whose verdict the budget did not reach are left out from the first of them on.
 const readWithin=async(ids,own)=>{
  if(!own.reserve(1))return [];
  const before=own.used,{results}=await resolveFilmIdentityBatch(db,ids,{budget:own,pairVeto:true});
  stats.statements+=own.used-before;
  own.release(1);
  const spent=results.findIndex(result=>result.reason==='budget_exceeded'),answered=spent<0?results:results.slice(0,spent);
  const failed=answered.find(result=>result.verdict==='unavailable');
  if(failed)refuse(failed.reason);
  return answered.length?snapshotOf(ids.slice(0,answered.length),answered,own):[];
 };

 return {
  asOf,referenceLess,stats,binding:{t:asOf,r:run,g:marker.generation},
  compare:compareAvailabilityKeys,moved:()=>availabilityUnavailable('availability_moved'),
  // The candidates of the whole window, and of the given Films.
  windowCandidates:async()=>candidatesOf(await sql(many,AVAILABILITY_WINDOW_CANDIDATES_SQL,[run,fromMs,toMs])),
  filmCandidates:async ids=>ids.length?candidatesOf(await sql(many,AVAILABILITY_FILM_CANDIDATES_SQL,[JSON.stringify(ids),run,fromMs,toMs])):new Map(),
  // The decisive answers of the first Films of `ids`, in order: all of them, or fewer when the statements of the request ended. The first Film of a request is always answered, so a page always advances.
  async read(ids){
   if(!ids.length)return [];
   let films=await readWithin(ids.slice(0,Math.max(1,FILMS_PER_STATEMENT*(budget.available-IDENTITY_GATE_STATEMENTS-1))),budget);
   if(!films.length&&!stats.filmsRead)films=await readWithin(ids.slice(0,1),createStatementBudget(LONE_FILM_STATEMENTS));
   if(!films.length&&!stats.filmsRead)refuse('budget_exceeded');
   stats.filmsRead+=films.length;
   return films.map(film=>({...film,key:availabilitySortKey(film)}));
  },
  // The closing half of the before/after generation fence (decision 8).
  async close(){if(!sameMarker(markerOf(await sql(one,MARKER_SQL,[])),marker))refuse('generation_moved');},
 };
}

// ---- The whole window in one answer (decision 10, as amended) ----
// The negation contract: the Films of `filmIds` that are NOT known to be in the positive set, each with its coverage. A Film is a known positive when its known
// shows compute to the ADR 0114 `available` or `soon` state, whatever its coverage: an incomplete Film with a known available show is still a known positive
// (it has no sort value, but negation is about known shows, not sortability). A Film that was not read at all (unprobed or beyond the budget) reports
// `incomplete`; no coverage is manufactured for it. It never claims proof of absence: an item says `knownPositive:false`, nothing stronger.
export function negateAvailability(films,filmIds){
 const byId=new Map((films||[]).map(film=>[String(film.filmId),film]));
 const result=[];
 for(const id of filmIds||[]){
  const film=byId.get(String(id));
  const state=film?.availability?.state;
  if(state==='available'||state==='soon')continue;
  result.push({filmId:String(id),knownPositive:false,coverage:film?film.coverage:AVAILABILITY_COVERAGE_INCOMPLETE});
 }
 return result;
}
// Valued Films first, then the others by film_id.
const byValueThenId=(a,b)=>{
 const ka=availabilitySortKey(a),kb=availabilitySortKey(b);
 if(ka&&kb)return compareAvailabilityKeys(ka,kb);
 if(ka||kb)return ka?-1:1;
 return a.filmId<b.filmId?-1:a.filmId>b.filmId?1:0;
};

// Reads the pinned run's whole product window grouped by resolved survivor (decision 10, as amended on 22 December 2026): for a list, a filter or a sort over the programme.
//
// The shared Film/Person gate first, then ONE D1 batch. A batch is one transaction, so its statements are one snapshot: the EPG marker, the replay mark and the reference-less probe, the window rows, the runtimes
// and the identity read-set of every stored Film (`identitySetSpecs`). Nothing is bound but the two instants and the row cap, and nothing is re-read, guarded or fenced afterwards. The verdict of a stored Film is
// `identityOfSet`: the resolver's `evaluate` with the pair veto and its unchanged per-Film caps. The state of a survivor is `filmAvailability` over ALL its rows that count; there is no SQL copy of either.
//
// `status:'ok'` (complete) means that a Film outside `films`, or in it with the `unavailable` state, is proven to be outside the programme. It needs a run that completed its Discovery replay (ADR 0267), no row of the
// run without a source reference, and every window row attached and accepted. Anything else is `partial`, with the typed `reasons` of the set: the known states stay true, the rest is not proven.
//   replay_not_complete, reference_less_run, unbound_rows (an unattached window row), stale_binding (a refused window row, decision 6), identity_fanout (window rows refused because their survivor is over the by-film ancestor caps)
// The coverage of one Film stays the by-film coverage of decision 7: it is also `incomplete` for an unattached row anywhere in the run that names its accepted claim (`unbound_rows`) and past the alias cap (`alias_overflow`). These
// two withhold no window row, so they do not change the status of the set; a refused stored Film is listed in `incompleteFilms`. Above `rowMax` rows in any statement the read is `unavailable` (`window_truncated`): never a cut list.
const WINDOW_ROWS='FROM published_epg_show s WHERE s.programme_run_id='+PINNED_RUN+' AND s.start_ms>=? AND s.start_ms<?';
const WINDOW_STORED='SELECT DISTINCT s.canonical_film_id '+WINDOW_ROWS+' AND s.canonical_film_id IS NOT NULL';
const WINDOW_HEAD_SQL=MARKER_SQL+','
 +'EXISTS (SELECT 1 FROM published_epg_show WHERE programme_run_id='+PINNED_RUN+' AND source_lid IS NULL AND source_tmdb IS NULL) AS referenceLess,'
 +'EXISTS (SELECT 1 FROM published_epg_generation WHERE programme_run_id='+PINNED_RUN+' AND discovery_replayed_at IS NOT NULL) AS replayed';
const WINDOW_RUNTIME={columns:',m.runtime AS runtime',join:' LEFT JOIN film_metadata m ON m.film_id=f.id'};
// The accepted keys of every unattached row of the run, each branch covered by its partial index of decision 9.
const RUN_UNATTACHED_SQL=['lid','tmdb'].map(name=>"SELECT '"+(name==='lid'?'letterboxd_lid':'tmdb_movie')+"' AS scheme,source_"+name+' AS value FROM published_epg_show WHERE programme_run_id='+PINNED_RUN+' AND canonical_film_id IS NULL AND source_'+name+' IS NOT NULL').join(' UNION ')+' LIMIT ?';
// The ancestor caps of the by-film read: more Films than IDENTITY_MAX_FILMS behind one survivor (itself included), or an ancestor past IDENTITY_MAX_REDIRECT_HOPS.
function ancestorsOverflow(filmId,sources){
 let level=[filmId],count=1;
 for(let depth=0;level.length;depth++){
  level=level.flatMap(id=>sources.get(id)||[]);count+=level.length;
  if(count>IDENTITY_MAX_FILMS||(level.length&&depth>=IDENTITY_MAX_REDIRECT_HOPS))return true;
 }
 return false;
}
// ---- The «Программа» window (AIR-1041, ADR 0284): the same batch over the effective rows of ADR 0267, answering the accepted shows ----
// The window reaches the stored future (EPG_RETAIN_FUTURE_MS of src/sources.js; a test pins the two). The carry run is the ADR 0267 pick written over the pin subquery inside each statement, never a bound run id.
export const GUIDE_WINDOW_FUTURE_MS=7*24*3600000;
const CARRY_RUN=carryRunSql(PINNED_RUN);
// Every row of the pinned run and, while it is not marked replayed, the carried discovery rows. The index is named for the same reason as in the candidates statement.
const GUIDE_ROWS='FROM published_epg_show s INDEXED BY published_epg_show_by_generation WHERE '+effectiveRowsOf('s',PINNED_RUN,CARRY_RUN)+' AND (s.programme_run_id='+PINNED_RUN+" OR s.basis='discovery') AND s.start_ms>=? AND s.start_ms<?";
// The identity superset: the stored Films of both runs in the window, without the carry predicate. Verdicts are used only for returned rows.
const GUIDE_STORED='SELECT DISTINCT s.canonical_film_id FROM published_epg_show s INDEXED BY published_epg_show_by_generation WHERE s.programme_run_id IN ('+PINNED_RUN+','+CARRY_RUN+') AND s.start_ms>=? AND s.start_ms<? AND s.canonical_film_id IS NOT NULL';
const GUIDE_HEAD_SQL=WINDOW_HEAD_SQL+','+CARRY_RUN+' AS carry';
const ROW_COLUMNS='SELECT s.canonical_film_id AS stored,s.start_ms AS start,s.end_ms AS end,s.source_lid AS sourceLid,s.source_tmdb AS sourceTmdb';
const GUIDE_ROWS_SQL=ROW_COLUMNS+',s.channel_id AS channelId,s.channel AS channel,s.match_reason AS matchReason,s.basis AS basis,s.film_id AS storageId '+GUIDE_ROWS+' LIMIT ?';
// The freshness hint of the section: pinned run, generation, carry run, replay mark. Compared as a whole by the client; not a correctness condition.
const epochOf=(marker,head)=>JSON.stringify([marker.programmeRunId,marker.generation,head.carry??null,!!head.replayed]);
// The epoch alone, one statement, for an answer that carries no show (the card route).
export async function readGuideEpoch(env){
 const db=database(env);
 if(!db)return {status:'unavailable',http:503,reason:'canonical_read_unavailable'};
 let head;
 try{head=await one(db,GUIDE_HEAD_SQL);}
 catch(error){return {status:'unavailable',http:503,reason:/no such column/i.test(String(error?.message))?'availability_schema_absent':'canonical_read_unavailable'};}
 const marker=markerOf(head);
 if(!markerUsable(marker))return {status:'unavailable',http:503,reason:marker?.mode==='d1'&&marker.cutover==='open'?'no_published_generation':'published_marker_invalid'};
 return {status:'ok',http:200,epoch:epochOf(marker,head)};
}
// One Show per (start, channel, survivor): rows that differ only by the storage key collapse, a non-discovery row first, as in the completed read; then the smaller key, so the pick is deterministic.
function guideShows(groups){
 const shows=[];
 for(const [filmId,group] of groups){
  const slots=new Map();
  const rank=row=>(row.basis==='discovery'?'1':'0')+row.storageId;
  for(const row of group.shows){
   const key=row.start+'\n'+row.channelId,held=slots.get(key);
   if(!held||rank(row)<rank(held))slots.set(key,row);
  }
  for(const row of slots.values())shows.push({filmId,channelId:String(row.channelId),channel:row.channel??null,startMs:Number(row.start),endMs:row.end==null?null:Number(row.end),matchReason:row.matchReason??null,basis:row.basis??null});
 }
 const text=(a,b)=>a<b?-1:a>b?1:0;
 return shows.sort((a,b)=>a.startMs-b.startMs||text(a.channelId,b.channelId)||text(a.filmId,b.filmId));
}
// The window index of «Программа». Answers like readAvailabilityWindow (same states, reasons, caps and unavailable reasons, plus `no_published_generation`), with in addition
// `epoch` (opaque string) and `shows`: [{filmId (survivor), channelId, channel (the name on the row), startMs, endMs|null, matchReason|null, basis|null}] ordered by (startMs, channelId, filmId);
// `films` holds only the Films that have a show. Channel names and categories of the catalog are the caller's join by channelId.
export async function readGuideWindow(env,options={}){
 return readAvailabilityWindow(env,{...options,futureMs:GUIDE_WINDOW_FUTURE_MS,guide:true});
}
export const AVAILABILITY_WINDOW_STATEMENTS=IDENTITY_GATE_STATEMENTS+3+IDENTITY_SET_STATEMENTS;
export async function readAvailabilityWindow(env,{nowMs,asOfMs,rowMax=AVAILABILITY_WINDOW_ROW_MAX,budgetLimit,budget:givenBudget,futureMs,guide=false}={}){
 const asOf=asOfMs??nowMs;
 if(!Number.isFinite(asOf))return {status:'invalid',http:400,reason:'invalid_now',films:[],incompleteFilms:[]};
 const {fromMs,toMs}=availabilityWindowRange(asOf,{futureMs});
 const budget=givenBudget||createStatementBudget(budgetLimit??AVAILABILITY_READ_STATEMENT_BUDGET),db=database(env);
 const refuse=(reason,extra={})=>unavailable(reason,{incompleteFilms:[],statements:budget.used,...extra});
 if(!db)return refuse('canonical_read_unavailable');
 if(!budget.take(AVAILABILITY_WINDOW_STATEMENTS))return refuse('budget_exceeded');
 let gate,answers;
 try{gate=await readAuthority(env);}catch(error){return refuse(error?.code==='film_person_held'?'film_person_held':'film_person_unavailable');}
 if(gate.state!=='open')return refuse(gate.state==='held'?'film_person_held':'film_person_unavailable');
 const range=[fromMs,toMs];
 try{
  answers=await readBatch(db,[
   [guide?GUIDE_HEAD_SQL:WINDOW_HEAD_SQL,[],'one'],
   [guide?GUIDE_ROWS_SQL:ROW_COLUMNS+' '+WINDOW_ROWS+' LIMIT ?',[...range,rowMax+1],'many'],
   [RUN_UNATTACHED_SQL,[rowMax+1],'many'],
   ...identitySetSpecs(guide?GUIDE_STORED:WINDOW_STORED,range,rowMax,WINDOW_RUNTIME),
  ]);
 }catch(error){return refuse(/no such column/i.test(String(error?.message))?'availability_schema_absent':'canonical_read_unavailable');}
 const [head,rows,runUnattached,...identity]=answers,marker=markerOf(head);
 if(guide&&marker&&marker.mode==='d1'&&marker.cutover==='open'&&!marker.programmeRunId)return refuse('no_published_generation',{marker});
 if(!markerUsable(marker))return refuse('published_marker_invalid',{marker});
 if(answers.some(answer=>Array.isArray(answer)&&answer.length>rowMax))return refuse('window_truncated',{marker,caps:{rowMax}});
 const [,films,redirects]=identity;
 let identityOf;
 try{identityOf=identityOfSet(identity,gate.generation);}catch{return refuse('canonical_read_unavailable',{marker});}
 const runtimes=new Map(films.map(row=>[row.film,row.runtime])),targets=new Map(redirects.map(row=>[row.source,row.target]));
 const sources=new Map();
 for(const row of redirects)sources.set(row.target,[...(sources.get(row.target)||[]),row.source]);
 const verdicts=new Map(),groups=new Map(),owners=new Map(),refused=new Map();let unattached=false;
 const groupOf=filmId=>{if(!groups.has(filmId))groups.set(filmId,{storedFilmIds:new Set(),shows:[],reasons:new Set()});return groups.get(filmId);};
 for(const row of rows){
  if(row.stored===null){unattached=true;continue;}
  let verdict=verdicts.get(row.stored);
  if(!verdict){
   verdict=identityOf(row.stored);
   if(verdict.verdict==='unavailable')return refuse(verdict.reason,{marker});
   verdicts.set(row.stored,verdict);
   if(!verdict.filmId)refused.set(row.stored,['stale_binding',verdict.reason||'identity_'+verdict.verdict]);
   else for(const scheme of ['letterboxd_lid','tmdb_movie'])for(const value of verdict.authorized[scheme])owners.set(scheme+':'+value,verdict.filmId);
  }
  if(!verdict.filmId)continue;
  const group=groupOf(verdict.filmId);
  if(!group.storedFilmIds.size){
   if(verdict.aliasOverflow.some(scheme=>scheme!=='tmdb_tv'))group.reasons.add('alias_overflow');
   if(ancestorsOverflow(verdict.filmId,sources))group.reasons.add('identity_fanout');
  }
  group.storedFilmIds.add(row.stored);
  if(group.reasons.has('identity_fanout'))continue;
  if(authorizedRefs(row,verdict.authorized))group.shows.push(row);
  else group.reasons.add('stale_binding');
 }
 // A refused stored Film whose redirect chain reaches a returned survivor, and an unattached row of the run that names an accepted claim of one, make that survivor incomplete too.
 for(const stored of refused.keys())for(let id=targets.get(stored),hop=0;id!==undefined&&hop<=IDENTITY_MAX_REDIRECT_HOPS;id=targets.get(id),hop++)groups.get(id)?.reasons.add('stale_binding');
 for(const row of runUnattached)groups.get(owners.get(row.scheme+':'+row.value))?.reasons.add('unbound_rows');
 const reasons=[],some=reason=>[...groups.values()].some(group=>group.reasons.has(reason));
 if(!head.replayed)reasons.push('replay_not_complete');
 if(head.referenceLess)reasons.push('reference_less_run');
 if(unattached)reasons.push('unbound_rows');
 if(refused.size||some('stale_binding'))reasons.push('stale_binding');
 if(some('identity_fanout'))reasons.push('identity_fanout');
 const read=[...groups].map(([filmId,group])=>{
  if(head.referenceLess)group.reasons.add('reference_less_run');
  const runtimeMinutes=runtimes.get(filmId)??null,partial=group.reasons.size>0;
  return {filmId,storedFilmIds:[...group.storedFilmIds].sort(),coverage:partial?AVAILABILITY_COVERAGE_INCOMPLETE:AVAILABILITY_COVERAGE_KNOWN_ONLY,reasons:[...group.reasons],partial,availability:filmAvailability(group.shows,asOf,{runtimeMinutes}),runtimeMinutes};
 });
 const shows=guide?guideShows(groups):null,shown=guide?new Set(shows.map(show=>show.filmId)):null;
 return {status:reasons.length?'partial':'ok',http:200,marker,asOf,window:{fromMs,toMs},reasons,...(guide?{epoch:epochOf(marker,head),shows}:{}),films:(guide?read.filter(film=>shown.has(film.filmId)):read).sort(byValueThenId),incompleteFilms:[...refused].map(([filmId,why])=>({filmId,reasons:why})),statements:budget.used,caps:{rowMax}};
}
