// AIR-849 / ADR 0248 decisions 6 to 10 (E1c): the coherent by-film availability reader, the whole-window read (`readAvailabilityWindow`, which has its own header below; the next paragraphs describe the by-film read). Consumers: the Person catalog, through `src/person-film-facts.js`: the by-film read for the marks of a page, the window read for the programme filter; and, DORMANT, the availability filter and sort of the canonical Film search (`openAvailabilityWindow`, AIR-856), over the window read. Finds and the coverage counts read it through `readShowsByTmdb` (AIR-1155).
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
import {readSchemaFact} from './schema-fact.js';
import {database,many,one,readAuthority,readBatch} from './film-person-authority.js';
import {resolveFilmIdentityBatch,createStatementBudget,parseTypedFilmId,IDENTITY_MAX_FILMS,IDENTITY_MAX_REDIRECT_HOPS,IDENTITY_MAX_ROUNDS,captureGuardPayload,captureGuardSql,heldIdentityRead,identityOfSet,identitySetSpecs,identitySetCapture,IDENTITY_GATE_STATEMENTS,IDENTITY_SET_STATEMENTS} from './film-aggregate-resolver.js';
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
// `carried` (the typed Film read of the permanent page, held form only) adds the ADR 0267 carry-over: the rows are the effective rows of the pinned run and its carry run, the same predicate as the Finds
// readers, picked inside this statement. Each show tuple then ends with its run, and the unbound probes cover the same rows.
const PINNED_RUN='(SELECT programme_run_id FROM published_epg_authority WHERE id=1)';
export function availabilityByFilmSnapshotSql(ancLimit,held=null,carried=false){
 const run=held?PINNED_RUN:'?';
 const pinned='(SELECT run FROM pin)',inRun=carried?effectiveRowsOf('s',pinned,'(SELECT carry FROM pin)')+' AND (s.programme_run_id='+pinned+" OR s.basis='discovery')":'s.programme_run_id='+run;
 const limit=Number.isSafeInteger(ancLimit)&&ancLimit>0?ancLimit:129;
 return 'WITH RECURSIVE '+(carried?'pin(run,carry) AS MATERIALIZED (SELECT '+PINNED_RUN+','+carryRunSql(PINNED_RUN)+'),':'')+'roots(requested,survivor) AS (SELECT json_extract(v.value,\'$[0]\'),json_extract(v.value,\'$[1]\') FROM json_each(?) v),'
 +'anc(film_id,requested,depth) AS (SELECT survivor,requested,0 FROM roots UNION ALL SELECT r.from_id,a.requested,a.depth+1 FROM anc a CROSS JOIN film_redirect r ON r.to_film_id=a.film_id WHERE a.depth<'+IDENTITY_MAX_REDIRECT_HOPS+' LIMIT '+limit+'),'
 +'anc_ids AS (SELECT DISTINCT film_id,requested FROM anc),'
 +'capped AS (SELECT s.canonical_film_id,s.film_id,s.channel_id,s.channel,s.start_ms,s.end_ms,s.epg_title,s.basis,s.source_lid,s.source_tmdb,'+(carried?'s.programme_run_id AS run,s.match_reason,':'')+'a.requested AS requested_id,ROW_NUMBER() OVER (PARTITION BY a.requested ORDER BY s.start_ms,s.channel_id,s.film_id) AS rn FROM anc_ids a CROSS JOIN published_epg_show s ON s.canonical_film_id=a.film_id WHERE '+inRun+' AND s.canonical_film_id IS NOT NULL) '
 +'SELECT '
 +'(SELECT json_object(\'rows\',COUNT(*),\'mode\',MAX(mode),\'cutover\',MAX(cutover),\'programmeRunId\',MAX(programme_run_id),\'generation\',MAX(generation)) FROM published_epg_authority WHERE id=1) AS marker,'
 +'(SELECT COUNT(*) FROM anc) AS ancRows,'
 +'(SELECT IFNULL(json_group_array(requested),\'[]\') FROM (SELECT DISTINCT a.requested FROM anc a WHERE a.depth='+IDENTITY_MAX_REDIRECT_HOPS+' AND EXISTS (SELECT 1 FROM film_redirect r WHERE r.to_film_id=a.film_id))) AS depthCut,'
 +'(SELECT json_group_array(json_array(film_id,requested)) FROM (SELECT film_id,requested FROM anc_ids ORDER BY requested,film_id LIMIT 129)) AS ancestors,'
 +'(SELECT json_group_array(json_array(requested,n)) FROM (SELECT requested,COUNT(DISTINCT film_id) AS n FROM anc_ids GROUP BY requested)) AS ancestorCounts,'
 +'(SELECT json_group_array(json_array(requested,survivor,runtime)) FROM roots r LEFT JOIN film_metadata m ON m.film_id=r.survivor) AS runtimes,'
 +'(SELECT json_group_array(json_array(requested_id,canonical_film_id,film_id,channel_id,channel,start_ms,end_ms,epg_title,basis,source_lid,source_tmdb'+(carried?',run,match_reason':'')+')) FROM (SELECT * FROM capped WHERE rn<=? ORDER BY start_ms,channel_id,film_id,requested_id LIMIT ?)) AS shows,'
 +'(SELECT IFNULL(json_group_array(json_array(root,n)),\'[]\') FROM (SELECT root,COUNT(*) AS n FROM ('
 +'SELECT json_extract(c.value,\'$[0]\') AS root FROM json_each(?) c CROSS JOIN published_epg_show s ON '+inRun+' AND s.canonical_film_id IS NULL AND s.source_lid IS NOT NULL AND s.source_lid=json_extract(c.value,\'$[1]\')'
 +' UNION ALL '
 +'SELECT json_extract(c.value,\'$[0]\') AS root FROM json_each(?) c CROSS JOIN published_epg_show s ON '+inRun+' AND s.canonical_film_id IS NULL AND s.source_tmdb IS NOT NULL AND s.source_tmdb=json_extract(c.value,\'$[1]\')'
 +') GROUP BY root)) AS unbound,'
 +'(SELECT COUNT(*) FROM (SELECT 1 FROM published_epg_show WHERE programme_run_id='+run+' AND source_lid IS NULL AND source_tmdb IS NULL LIMIT 1)) AS referenceLess,'
 +(held?'':'(SELECT json_group_array(json_extract(g.value,\'$[0]\')) FROM json_each(?) g WHERE NOT '+captureGuardSql("json_extract(g.value,'$[1]')")+') AS guardFailed,')
 +'(SELECT json_group_array(json_array(requested,n)) FROM (SELECT a.requested,COUNT(*) AS n FROM anc_ids a CROSS JOIN published_epg_show s ON s.canonical_film_id=a.film_id WHERE '+inRun+' GROUP BY a.requested)) AS rootTotals'+(held?','+held.columns:'');
}

const parseJsonColumn=(value,fallback)=>{if(value==null)return fallback;try{const parsed=typeof value==='string'?JSON.parse(value):value;return parsed??fallback;}catch{return fallback;}};
const rowToShow=tuple=>({canonicalFilmId:String(tuple[1]),filmId:String(tuple[2]),channelId:String(tuple[3]),channel:tuple[4]??null,startMs:Number(tuple[5]),endMs:tuple[6]==null?null:Number(tuple[6]),epgTitle:tuple[7]??null,basis:tuple[8]??null,sourceLid:tuple[9]==null?null:String(tuple[9]),sourceTmdb:tuple[10]==null?null:String(tuple[10]),...(tuple.length>11?{programmeRunId:String(tuple[11])}:{}),
 // A row Discovery wrote names its observation key, the one record the owner can correct; a title match has none.
 ...(tuple[8]==='discovery'&&tuple[12]?{record:String(tuple[12])}:{})});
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
 try{probe=await readSchemaFact(db,'published_epg.source_refs',async()=>Number((await one(db,AVAILABILITY_COLUMNS_PROBE_SQL))?.n),n=>n===2);}
 catch{return unavailable('canonical_read_unavailable',{statements:budget.used});}
 if(probe!==2)return unavailable('availability_schema_absent',{statements:budget.used});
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
 // One captured read-set serves every requested Film of its resolver chunk and its guard covers the whole chunk, so it is bound and evaluated ONCE, under the first of those Films (`sharers`); its verdict is
 // every sharer's. Evaluating it once per Film read about `chunk` times more rows for the same answer.
 const rootsJson=[],lidClaims=[],tmdbClaims=[],guardsJson=[],sharers=new Map(),captured=new Map(),guardBuildFailed=new Set(),rootInfo=new Map();
 requested.forEach((requestedId,index)=>{
  const result=results[index];
  const survivor=result&&result.filmId?result.filmId:null;
  rootInfo.set(requestedId,{result,survivor});
  rootsJson.push([requestedId,survivor??requestedId]);
  for(const lid of result?.authorized?.letterboxd_lid||[])lidClaims.push([requestedId,String(lid)]);
  for(const tmdb of result?.authorized?.tmdb_movie||[])tmdbClaims.push([requestedId,String(tmdb)]);
  try{
   const payload=captureGuardPayload(result.capture),text=JSON.stringify(payload),first=captured.get(text);
   if(first===undefined){captured.set(text,requestedId);sharers.set(requestedId,[requestedId]);guardsJson.push([requestedId,payload]);}
   else sharers.get(first).push(requestedId);
  }catch{guardBuildFailed.add(requestedId);}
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
 for(const first of parseJsonColumn(snap.guardFailed,[]))for(const id of sharers.get(String(first))||[])guardBuildFailed.add(id);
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
  sql:availabilityByFilmSnapshotSql(ancLimit,held,carry),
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

// ---- Decision 10: the product window and the order over it ----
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
// ADR 0333 decision 15: the newest press number joins the epoch, so a press shows at once. The module is bundled as `AiringCorrection`; while it or its tables are absent the epoch is as before.
const epochOf=(marker,head)=>JSON.stringify([marker.programmeRunId,marker.generation,head.carry??null,!!head.replayed,...(head.press?[Number(head.press)]:[])]);
async function guideHeadSql(db){
 const present=typeof AiringCorrection!=='undefined'&&await AiringCorrection.correctionTablesPresent(db);
 return present?GUIDE_HEAD_SQL+',(SELECT MAX(seq) FROM airing_press) AS press':GUIDE_HEAD_SQL;
}
// The epoch alone, one statement, for an answer that carries no show (the card route).
export async function readGuideEpoch(env){
 const db=database(env);
 if(!db)return {status:'unavailable',http:503,reason:'canonical_read_unavailable'};
 let head;
 try{head=await one(db,await guideHeadSql(db));}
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
export async function readAvailabilityWindow(env,{nowMs,asOfMs,rowMax=AVAILABILITY_WINDOW_ROW_MAX,budgetLimit,budget:givenBudget,futureMs,guide=false,only=null,also=null}={}){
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
 // AIR-1155 (the «Программа» form only): `only` narrows the rows ({sql, params} appended to their predicate over `s`), `also` is one more statement of the same batch, so the same snapshot.
 const range=[fromMs,toMs],narrow=guide&&only?only.sql:'',scope=narrow?[...range,...only.params]:range;
 // A narrowing that names Films also names the by-film index, so the window of the whole run is not scanned for a page of Films.
 const seek=sql=>narrow&&only.index?sql.replace('INDEXED BY published_epg_show_by_generation','INDEXED BY '+only.index):sql;
 try{
  answers=await readBatch(db,[
   [guide?await guideHeadSql(db):WINDOW_HEAD_SQL,[],'one'],
   [guide?seek(GUIDE_ROWS_SQL).replace(' LIMIT ?',narrow+' LIMIT ?'):ROW_COLUMNS+' '+WINDOW_ROWS+' LIMIT ?',[...scope,rowMax+1],'many'],
   [RUN_UNATTACHED_SQL,[rowMax+1],'many'],
   ...identitySetSpecs(guide?seek(GUIDE_STORED)+narrow:WINDOW_STORED,scope,rowMax),
   ...(also?[[also.sql,also.params,'many']]:[]),
  ]);
 }catch(error){return refuse(/no such column/i.test(String(error?.message))?'availability_schema_absent':'canonical_read_unavailable',{cause:error});}
 const alsoRows=also?answers.pop():null;
 const [head,rows,runUnattached,...identityAnswers]=answers,marker=markerOf(head);
 if(guide&&marker&&marker.mode==='d1'&&marker.cutover==='open'&&!marker.programmeRunId)return refuse('no_published_generation',{marker});
 if(!markerUsable(marker))return refuse('published_marker_invalid',{marker});
 const identity=rows.length>rowMax||runUnattached.length>rowMax?null:identitySetCapture(identityAnswers,rowMax);
 if(!identity)return refuse('window_truncated',{marker,caps:{rowMax}});
 const [,films,redirects]=identity;
 let identityOf;
 try{identityOf=identityOfSet(identity,gate.generation);}catch{return refuse('canonical_read_unavailable',{marker});}
 const runtimes=new Map(films.map(row=>[row.film,row.runtime])),targets=new Map(redirects.map(row=>[row.source,row.target]));
 const sources=new Map();
 for(const row of redirects)sources.set(row.target,[...(sources.get(row.target)||[]),row.source]);
 const verdicts=new Map(),groups=new Map(),owners=new Map(),refused=new Map(),movies=new Map();let unattached=false;
 const groupOf=filmId=>{if(!groups.has(filmId))groups.set(filmId,{storedFilmIds:new Set(),shows:[],reasons:new Set()});return groups.get(filmId);};
 for(const row of rows){
  if(row.stored===null){unattached=true;continue;}
  let verdict=verdicts.get(row.stored);
  if(!verdict){
   verdict=identityOf(row.stored);
   if(verdict.verdict==='unavailable')return refuse(verdict.reason,{marker});
   verdicts.set(row.stored,verdict);
   if(!verdict.filmId)refused.set(row.stored,['stale_binding',verdict.reason||'identity_'+verdict.verdict]);
   else{
    movies.set(verdict.filmId,verdict.authorized.tmdb_movie.map(String));
    for(const scheme of ['letterboxd_lid','tmdb_movie'])for(const value of verdict.authorized[scheme])owners.set(scheme+':'+value,verdict.filmId);
   }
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
 return {status:reasons.length?'partial':'ok',http:200,marker,asOf,window:{fromMs,toMs},reasons,...(guide?{epoch:epochOf(marker,head),shows,tmdbIds:movies,carry:head.carry??null}:{}),...(also?{also:alsoRows}:{}),films:(guide?read.filter(film=>shown.has(film.filmId)):read).sort(byValueThenId),incompleteFilms:[...refused].map(([filmId,why])=>({filmId,reasons:why})),statements:budget.used,caps:{rowMax}};
}

// ---- Showings by movie id for Finds and the coverage counts (AIR-1155, decision 14) ----
// The shows of the product window `[now - 72 h, now + 24 h)` read by `film.id` (the window read above, ADR 0267 carry included) and listed under each authorized TMDB movie id of the survivor, the key
// of a catalog record. Only accepted rows are listed, so a `partial` window is still a list of known shows. `only` narrows the rows and `also` adds a statement to the same batch (see the window read);
// Finds passes its floor as `only` and its page as `also`, so the page and its showings come from one snapshot (ADR 0267).
// -> {status:'ok', showsByTmdb: Map tmdb -> [{channelId,channel,start,end,epgTitle:null,basis,matchReason}], carry, also} or {status:'unavailable', reason, cause}. `programmeRunId`, when given, must still be the pinned run.
export async function readShowsByTmdb(env,{nowMs,programmeRunId=null,only=null,also=null}={}){
 const showsByTmdb=new Map();
 const read=await readAvailabilityWindow(env,{nowMs,guide:true,futureMs:AVAILABILITY_SOON_MS,only,also});
 if(read.status!=='ok'&&read.status!=='partial')return {status:'unavailable',reason:read.reason,cause:read.cause};
 if(programmeRunId&&read.marker.programmeRunId!==programmeRunId)return {status:'unavailable',reason:'generation_moved'};
 for(const show of read.shows){
  for(const tmdb of read.tmdbIds.get(show.filmId)||[]){
   if(!showsByTmdb.has(tmdb))showsByTmdb.set(tmdb,[]);
   showsByTmdb.get(tmdb).push({channelId:show.channelId,channel:show.channel,start:show.startMs,end:show.endMs,epgTitle:null,basis:show.basis,matchReason:show.matchReason});
  }
 }
 return {status:'ok',showsByTmdb,carry:read.carry,also:read.also};
}

// ---- The availability filter and sort of a list (AIR-856, decision 10): the window read, one per request ----
// The domain cannot answer this request. `reason` is typed; the consumer refuses the availability facet for it, never its basic result.
export const availabilityUnavailable=reason=>Object.assign(new Error(reason),{code:'availability_unavailable',reason});

// Reads the window for one page of a list. `binding` is what the page cursor carries, {t: asOf of the first page, r: pinned run, g: generation}; a first page has none and is evaluated at `nowMs`.
// Answers {stale:true} when the pinned run or generation of the binding moved, throws availabilityUnavailable, or answers every Film at the one `asOf`, from the one batch of readAvailabilityWindow.
// The window is read again for every page and nothing is kept: rows that Discovery adds to the pinned run between two pages are seen by the later page (the consumer's keyset stays a live one).
export async function openAvailabilityWindow(env,{nowMs,binding=null,rowMax}={}){
 const read=await readAvailabilityWindow(env,{nowMs,asOfMs:binding?.t,rowMax}),marker=read.marker;
 const usable=markerUsable(marker);
 if(binding&&usable&&(binding.r!==marker.programmeRunId||binding.g!==marker.generation))return {stale:true};
 if(read.status!=='ok'&&read.status!=='partial')throw availabilityUnavailable(!usable&&marker?.mode==='d1'&&marker.cutover==='open'?'no_published_generation':read.reason);
 const complete=read.status==='ok',nothing=filmAvailability([],read.asOf);
 const films=new Map(read.films.map(film=>[film.filmId,{...film,key:availabilitySortKey(film)}]));
 const refused=new Map(read.incompleteFilms.map(item=>[item.filmId,item.reasons]));
 // A Film outside the window set: it has no known show. Only a complete set proves that; in a partial one it is `incomplete`, with the reasons of its own refused rows, or else of the set.
 const outside=filmId=>({filmId,coverage:complete?AVAILABILITY_COVERAGE_KNOWN_ONLY:AVAILABILITY_COVERAGE_INCOMPLETE,reasons:complete?[]:refused.get(filmId)??read.reasons,availability:nothing,key:null});
 return {
  asOf:read.asOf,binding:{t:read.asOf,r:marker.programmeRunId,g:marker.generation},
  stats:{status:read.status,reasons:read.reasons,statements:read.statements,films:films.size},
  films,of:filmId=>films.get(filmId)??outside(filmId),compare:compareAvailabilityKeys,
 };
}
