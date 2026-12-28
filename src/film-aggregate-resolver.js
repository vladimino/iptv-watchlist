// AIR-646 / ADR 0216 (Accepted) decisions 2, 3, 4 and 7, delivery graph step 2. The read-only typed Film resolver of the future FilmAggregateV1 route,
// with the coherent identity read-set and the reserved final identity fence. Dormant: nothing in the Worker imports this module (it is not bundled and no
// route calls it). It only reads D1: no write, no repair, no R2, no network. catalogFilmIdentityBridge, POST /api/started, recovery and the public permalink
// rules are unchanged; this is a separate function.
//
// Coherent capture (ADR 0216 decision 3), the chosen form: BOUNDED ROUNDS WITH FULL KEYED REVALIDATION, where every round is ONE SQL statement.
// - The read-set is a key set {films, pairs, movies}: the Film ids met (their film row, redirect row, canonical_revision and every external claim they hold), the typed
//   (scheme, value) pairs queried (every film_external_id row of the pair, of any trust and any Film) and every requested or claimed TMDB movie id, read in the
//   owner's retirement ledger (which retires a movie id whatever Film it names). IDENTITY_SNAPSHOT_SQL reads ALL of it, and the Film/Person marker, in one statement, so the rows of one
//   round are one consistent SQLite snapshot (a D1 batch could not do this: its statements are bound before it runs).
// - A round evaluates its snapshot with the pure function `evaluate`. When the evaluation needs a key the snapshot did not read (the owner, the next redirect
//   hop, the survivor's claims, the competing rows of those values), the keys are added and the next round re-reads the WHOLE grown key set. Rounds only discover.
// - The answer is taken only from a round whose snapshot was complete for every key the evaluation needed: that last round is the full keyed capture of the
//   read-set, absence predicates included (a queried pair with no row, a Film with no redirect row, a movie id with no retirement decision are part of the digest
//   as explicit zero counts). An earlier round never contributes a row to the answer.
// - The final fence (decision 4) runs the SAME statement over the SAME key set after every section read and compares the digest. Its statement is reserved from
//   the request budget before any section read. A different digest, a moved marker, or a fence that cannot run is 503 with no section.
import {sha256Hex} from './sha256-sync.js';
import {database,many,readAuthority,readAuthorityWith,readBatch} from './film-person-authority.js';
import {classifyClaimLedger} from './claim-ledger-veto.js';
import {notRemoved,removalAware} from './film-removal-sql.js';
import {ledgerRowShapeValid} from './identity-evidence-vocabulary.js';

export const FILM_AGGREGATE_CONTRACT='film-aggregate/v1';
// ADR 0216 decision 7. Identity rows read in steps 0-5, per request.
export const IDENTITY_MAX_CLAIM_ROWS=64;
export const IDENTITY_MAX_REDIRECT_HOPS=8;
export const IDENTITY_MAX_FILMS=16;
export const AUTHORIZED_ALIASES_PER_SCHEME=8;
// ADR 0216 decision 7 (amended by AIR-651): ONE counted ceiling for each self-contained read request, the aggregate or the history. It is an engineering parameter, not a product limit: 40 was never a proven
// runtime limit, and a standalone history of a small multi-alias Film already costs about 40 with the catalog reader gate counted. 80 keeps a sequential read and its E1 recheck inside one request with headroom;
// the reserved final identity fence, every after-read and every source recheck stay inside it, and an exhausted ceiling is `budget_exceeded`, never a shortened read.
export const REQUEST_STATEMENT_BUDGET=80;
// Rounds of the identity capture: request keys, owner, chain hops (at most IDENTITY_MAX_REDIRECT_HOPS), survivor claims, competing rows, closure.
export const IDENTITY_MAX_ROUNDS=IDENTITY_MAX_REDIRECT_HOPS+5;
// The final fence is one statement.
export const IDENTITY_FENCE_STATEMENTS=1;
// AIR-847 (ADR 0248 decision 3, ADR 0241 S2/S3): the opt-in pair-veto capture. The ledger rows of every (lid, TMDB movie) pair of the survivor are read in the SAME
// statement and snapshot as the claims. At most IDENTITY_MAX_LEDGER_ROWS (64) queried PAIRS and at most as many ledger ROWS per request: the pair cap is exact (the same number
// at the capture and at ledgerCaptureGuard, so no accepted capture yields an unconsumable contract), and one extra returned row proves a row overflow, which is `identity_fanout`.
export const IDENTITY_MAX_LEDGER_ROWS=IDENTITY_MAX_CLAIM_ROWS;

// Typed input grammar (decision 2). A D1 scheme of film_external_id per typed external scheme; tmdb_movie and tmdb_tv never share a lookup.
const DB_SCHEME={tmdb_movie:'tmdb',tmdb_tv:'tmdb_tv',letterboxd_lid:'letterboxd'};
// The schemes a section reads (decision 5). An unsettled claim of another scheme (letterboxd_slug, ...) is reported and does not fail the request.
const SECTION_SCHEMES=new Set(['tmdb','tmdb_tv','letterboxd']);
const ALIAS_SCHEME={tmdb:'tmdb_movie',tmdb_tv:'tmdb_tv',letterboxd:'letterboxd_lid'};
const MOVIE=/^tmdb_([1-9]\d{0,11})$/,TV=/^tmdb_tv:([1-9]\d{0,11})$/,LID=/^[A-Za-z0-9_-]{1,80}$/,FILM=/^film:[\x21-\x7e]{1,200}$/;

export class FilmAggregateInvalid extends Error{constructor(){super('invalid');this.code='invalid';}}

// One typed id {scheme, value}, or FilmAggregateInvalid (400). The tmdb_ prefix is checked first: a string that starts with it and is not a movie or TV
// spelling is invalid, never a lid. A title, year, slug or letterboxd_slug value is never an input: it matches no row of the grammar or is looked up as a lid only.
export function parseTypedFilmId(input){
 if(typeof input!=='string')throw new FilmAggregateInvalid();
 if(input.startsWith('tmdb_tv:')){const m=TV.exec(input);if(!m)throw new FilmAggregateInvalid();return {scheme:'tmdb_tv',value:m[1]};}
 if(input.startsWith('tmdb_')){const m=MOVIE.exec(input);if(!m)throw new FilmAggregateInvalid();return {scheme:'tmdb_movie',value:m[1]};}
 if(input.startsWith('film:')){if(!FILM.test(input))throw new FilmAggregateInvalid();return {scheme:'film',value:input};}
 if(LID.test(input))return {scheme:'letterboxd_lid',value:input};
 throw new FilmAggregateInvalid();
}

// The one server builder of a Film page address (ADR 0243 decision 5): `/film/` plus the `film.id` without its `film:` prefix, as one path segment with
// its colons written literally (`/film/tmdb:643413`). The page segment reads back by `filmPageInputs` (film-detail-route.js).
export const filmPagePath=filmId=>'/film/'+encodeURIComponent(filmId.slice('film:'.length)).replace(/%3A/g,':');

// The request's statement budget (decision 7): the final identity fence is reserved first, so no section read can consume it.
export function createStatementBudget(limit=REQUEST_STATEMENT_BUDGET){
 let used=0,reserved=0;
 return {
  get limit(){return limit;},get used(){return used;},get reserved(){return reserved;},
  get available(){return limit-used-reserved;},
  reserve(n){if(limit-used-reserved<n)return false;reserved+=n;return true;},
  // Spends n free statements; false (nothing spent) when they are not available.
  take(n=1){if(limit-used-reserved<n)return false;used+=n;return true;},
  // Spends n statements of the reservation.
  redeem(n){if(reserved<n)return false;reserved-=n;used+=n;return true;},
  // Returns n reserved statements that will not be spent (AIR-647: a section that did not read gives back its after-statement).
  release(n){if(reserved<n)return false;reserved-=n;return true;},
 };
}

// One statement: the marker and every row of the key set. Each column is one JSON array, so the statement always returns exactly one row.
// Materialization is bounded in SQL: the key lists are capped before a round runs (at most IDENTITY_MAX_FILMS Films, the claim pairs and movie ids of at most
// IDENTITY_MAX_CLAIM_ROWS claim rows), and every row column reads at most its cap + 1 rows (LIMIT), so an overflow is detected from the extra row and no
// column ever aggregates an unbounded set.
// Index use: film(id) PK, film_redirect(from_id) PK, canonical_revision(kind,id) PK, film_external_id PK (film_id,...), film_external_id_by_scheme_value, and
// for the retirement ledger by movie id the non-unique index tmdb_retirement_decision_movie ON tmdb_retirement_decision(movie_id): the owner's decision of
// 25 Nov 2026 (option A, review of PR #1000). The ledger has no Film foreign key and retires a movie id whatever Film it names, so it must be read by movie id.
// That index is migration 0040 (AIR-667); its production apply and readback are a prerequisite of activation (AIR-648). Until it is applied this
// dormant statement would scan the ledger, and it must not be activated before then.
const LIST='(SELECT value FROM json_each(?))';
const capped=(columns,from,inner=columns)=>'(SELECT json_group_array(json_array('+columns+')) FROM (SELECT '+inner+' FROM '+from+' LIMIT ?))';
const DECISION='seq,film_id,kind,movie_id,tv_id,supersedes_seq';
const MARKER="(SELECT json_object('rows',COUNT(*),'mode',MAX(mode),'cutover',MAX(cutover),'generation',MAX(generation)) FROM film_person_authority WHERE id=1) AS marker";
export const IDENTITY_SNAPSHOT_SQL='SELECT '
 +MARKER+','
 +'(SELECT json_group_array(id) FROM film WHERE id IN '+LIST+') AS films,'
 +'(SELECT json_group_array(json_array(from_id,to_film_id)) FROM film_redirect WHERE from_id IN '+LIST+') AS redirects,'
 +"(SELECT json_group_array(json_array(id,revision)) FROM canonical_revision WHERE kind='film' AND id IN "+LIST+') AS revisions,'
 +capped('film_id,scheme,value,trusted,conflicting','film_external_id WHERE film_id IN '+LIST)+' AS owned,'
 +capped('film_id,scheme,value,trusted,conflicting',"json_each(?) j INNER JOIN film_external_id e ON e.scheme=json_extract(j.value,'$[0]') AND e.value=json_extract(j.value,'$[1]')","e.film_id AS film_id,e.scheme AS scheme,e.value AS value,e.trusted AS trusted,e.conflicting AS conflicting")+' AS claimed,'
 +capped(DECISION,'tmdb_retirement_decision WHERE movie_id IN '+LIST)+' AS decisions_by_movie';
// AIR-847: the same statement plus ONE more column, the raw rows of the proposition same_work(letterboxd_lid, tmdb_movie) of every queried pair.
// CROSS JOIN keeps the queried pairs on the left, so each pair seeks an existing ledger index on both columns of that pair. An ordinary INNER JOIN
// let the planner start at every tmdb_movie object and probe the pair list, including when the queried pair has no ledger row. The predicates are
// the previous join condition. The reduction itself is NOT here: the rows are judged by classifyClaimLedger
// (src/claim-ledger-veto.js), the pure twin of the AIR-624 SQL reduction that tests/claim-ledger-veto.mjs compares against it on random ledgers. No second evaluator.
// Without `pairVeto` this constant is not used and IDENTITY_SNAPSHOT_SQL, its parameters and the digest are byte-identical to before.
// ADR 0255: `source_scope` is the last column; the pair-veto reduction runs in identity mode and needs it to recognise the accepted-inference row of `historical_inferred_v1`.
const LEDGER_COLUMNS='seq,evidence_key,polarity,route,method,source_root,scope_evidence_key,supersedes_key,origin,lid,tmdb,source_scope';
export const IDENTITY_LEDGER_SNAPSHOT_SQL=IDENTITY_SNAPSHOT_SQL+','
 +capped(LEDGER_COLUMNS,
  "json_each(?) j CROSS JOIN film_identity_evidence e ON e.subject_kind='letterboxd_lid' AND e.subject_value=json_extract(j.value,'$[0]') AND e.relation='same_work' AND e.object_kind='tmdb_movie' AND e.object_value=json_extract(j.value,'$[1]')",
  "e.seq AS seq,e.evidence_key AS evidence_key,e.polarity AS polarity,e.route AS route,e.method AS method,e.source_root AS source_root,e.scope_evidence_key AS scope_evidence_key,e.supersedes_key AS supersedes_key,e.origin AS origin,json_extract(j.value,'$[0]') AS lid,json_extract(j.value,'$[1]') AS tmdb,e.source_scope AS source_scope")+' AS ledger';
// The rows each capped column may return: its cap + 1, so one extra row proves an overflow.
const ROW_LIMIT=IDENTITY_MAX_CLAIM_ROWS+1;

const emptyKeys=()=>({films:new Set(),pairs:new Set(),movies:new Set(),ledger:new Set()});
const pairKey=(scheme,value)=>JSON.stringify([String(scheme),String(value)]);
const sorted=set=>[...set].sort();
function snapshotParams(keys,ledger=false){
 const films=JSON.stringify(sorted(keys.films)),pairs='['+sorted(keys.pairs).join(',')+']',movies=JSON.stringify(sorted(keys.movies));
 const base=[films,films,films,films,ROW_LIMIT,pairs,ROW_LIMIT,movies,ROW_LIMIT];
 return ledger?[...base,'['+sorted(keys.ledger).join(',')+']',ROW_LIMIT]:base;
}
class ReadFailed extends Error{constructor(cause){super('canonical_read_unavailable');this.code='canonical_read_unavailable';this.cause=cause;}}
function parseColumn(text){
 if(text==null)return [];
 const value=typeof text==='string'?JSON.parse(text):text;
 if(!Array.isArray(value))throw new ReadFailed();
 return value;
}
// Reads one snapshot of the key set; normalized, sorted rows (json_group_array has no defined order).
async function readSnapshot(db,keys,{ledger=false}={}){
 let rows;
 try{rows=await many(db,...snapshotSpec(keys,ledger));}catch(error){throw new ReadFailed(error);}
 return parseSnapshot(rows,keys,ledger);
}
const snapshotSpec=(keys,ledger)=>[ledger?IDENTITY_LEDGER_SNAPSHOT_SQL:IDENTITY_SNAPSHOT_SQL,snapshotParams(keys,ledger),'many'];
// The same snapshot statements of INDEPENDENT key sets, IDENTITY_SNAPSHOT_BATCH per D1 batch (one invocation each, AIR-921 P1.2a): each statement is still its own consistent read and is parsed and
// checked exactly as a single read. A batch fails whole, so every key set of a failed batch answers `{error}`; nothing is defaulted.
export const IDENTITY_SNAPSHOT_BATCH=50;
async function readSnapshots(db,list){
 const out=[];
 for(let at=0;at<list.length;at+=IDENTITY_SNAPSHOT_BATCH){
  const chunk=list.slice(at,at+IDENTITY_SNAPSHOT_BATCH);
  let answers=null;
  try{answers=chunk.length===1?[await many(db,...snapshotSpec(chunk[0].keys,chunk[0].ledger))]:await readBatch(db,chunk.map(item=>snapshotSpec(item.keys,item.ledger)));}catch{answers=null;}
  chunk.forEach((item,index)=>{
   if(!answers){out.push({error:true});return;}
   try{out.push({snapshot:parseSnapshot(answers[index],item.keys,item.ledger)});}catch{out.push({error:true});}
  });
 }
 return out;
}
function parseSnapshot(rows,keys,ledger){
 if(!Array.isArray(rows)||rows.length!==1)throw new ReadFailed();
 const row=rows[0];
 try{
  const marker=typeof row.marker==='string'?JSON.parse(row.marker):row.marker;
  const claimRow=r=>({film:String(r[0]),scheme:String(r[1]),value:String(r[2]),trusted:Number(r[3])===1,conflicting:Number(r[4])===1});
  const decision=r=>({seq:Number(r[0]),film:String(r[1]),kind:String(r[2]),movie:String(r[3]),tv:String(r[4]),supersedes:r[5]==null?null:Number(r[5])});
  // AIR-847: the ledger projection is validated, never defaulted. SQL always returns an array (`[]` for zero rows), so a missing, null or non-array column, a tuple of the wrong
  // shape or one naming a pair that was not queried is a damaged answer (canonical_read_unavailable), never an empty ledger and therefore never a missing veto.
  const text=v=>typeof v==='string'&&v.length>0;
  const ledgerRow=r=>{
   if(!Array.isArray(r)||r.length!==12||(r[11]!==null&&typeof r[11]!=='string')||!Number.isSafeInteger(r[0])||r[0]<1||!text(r[9])||!text(r[10])||!keys.ledger.has(ledgerPairKey(r[9],r[10])))throw new ReadFailed();
   // The closed vocabulary and the stored row invariants (src/identity-evidence-vocabulary.js, the lists of the 0041/0042 shape triggers): a row the schema could not have stored,
   // for example a refutation with an unknown method or a live row without a root, would be classified as NOTHING by the reduction. It is a damaged projection, never an absent veto.
   if(!ledgerRowShapeValid({key:r[1],polarity:r[2],route:r[3],method:r[4],sourceRoot:r[5],scopeKey:r[6],supersedesKey:r[7],origin:r[8]}))throw new ReadFailed();
   return {seq:r[0],evidence_key:r[1],polarity:r[2],route:r[3],method:r[4],source_root:r[5],scope_evidence_key:r[6],supersedes_key:r[7],origin:r[8],lid:r[9],tmdb:r[10],source_scope:r[11]};
  };
  const ledgerColumn=()=>{
   const value=typeof row.ledger==='string'?JSON.parse(row.ledger):row.ledger;
   if(!Array.isArray(value))throw new ReadFailed();
   return value;
  };
  const byText=(a,b)=>{const x=JSON.stringify(a),y=JSON.stringify(b);return x<y?-1:x>y?1:0;};
  const decisions=new Map();
  const ownedRows=parseColumn(row.owned),claimedRows=parseColumn(row.claimed),decisionRows=parseColumn(row.decisions_by_movie);
  for(const d of decisionRows.map(decision))decisions.set(d.seq,d);
  // One extra row in any capped column proves an overflow; the physical claim rows are counted once (a row read both by Film and by pair is one row).
  // Together at most the cap means the distinct rows are too, so they are counted only beyond it.
  const physical=()=>new Set([...ownedRows,...claimedRows].map(r=>JSON.stringify([String(r[0]),String(r[1]),String(r[2])]))).size;
  const ledgerRows=ledger?ledgerColumn().map(ledgerRow).sort((a,b)=>a.seq-b.seq):null;
  const overflow=ownedRows.length>=ROW_LIMIT||claimedRows.length>=ROW_LIMIT||decisionRows.length>=ROW_LIMIT||(ownedRows.length+claimedRows.length>IDENTITY_MAX_CLAIM_ROWS&&physical()>IDENTITY_MAX_CLAIM_ROWS)||(ledgerRows!==null&&ledgerRows.length>IDENTITY_MAX_LEDGER_ROWS);
  return {
   marker:{rows:Number(marker?.rows),mode:marker?.mode??null,cutover:marker?.cutover??null,generation:marker?.generation==null?null:Number(marker.generation)},
   films:parseColumn(row.films).map(String).sort(),
   redirects:parseColumn(row.redirects).map(r=>({from:String(r[0]),to:String(r[1])})).sort(byText),
   revisions:parseColumn(row.revisions).map(r=>({film:String(r[0]),revision:Number(r[1])})).sort(byText),
   overflow,
   owned:ownedRows.map(claimRow).sort(byText),
   claimed:claimedRows.map(claimRow).sort(byText),
   decisions:[...decisions.values()].sort((a,b)=>a.seq-b.seq),
   ...(ledgerRows!==null?{ledger:ledgerRows}:{}),
  };
 }catch(error){throw error instanceof ReadFailed?error:new ReadFailed(error);}
}

// The identity read-set digest: the marker, the key set and every row read, with an explicit row count per queried pair, per Film (redirect, revision, claims,
// decisions) and per queried movie id, so a vanished row, a new competing claim or a new decision changes it.
export function identityDigest(keys,snapshot){
 const count=(list,pick,key)=>list.filter(item=>pick(item)===key).length;
 const body={
  marker:snapshot.marker,
  films:sorted(keys.films).map(id=>({id,present:snapshot.films.includes(id),redirects:snapshot.redirects.filter(r=>r.from===id),revisions:snapshot.revisions.filter(r=>r.film===id),claims:count(snapshot.owned,r=>r.film,id),decisions:count(snapshot.decisions,d=>d.film,id)})),
  pairs:sorted(keys.pairs).map(key=>({key,rows:snapshot.claimed.filter(r=>pairKey(r.scheme,r.value)===key).length})),
  movies:sorted(keys.movies).map(movie=>({movie,decisions:snapshot.decisions.filter(d=>d.movie===movie).map(d=>d.seq)})),
  owned:snapshot.owned,claimed:snapshot.claimed,decisions:snapshot.decisions,
  // AIR-847: only in pair-veto mode, so every digest taken without it is unchanged. The effective ledger input of each queried pair: the rows read and their count and highest
  // `seq`. The ledger is append-only (0041 triggers), so any new row of the proposition moves the count and the `seq`, with claims, counts and revisions unchanged.
  ...(snapshot.ledger?{ledger:sorted(keys.ledger).map(key=>({key,...ledgerFingerprint(snapshot,key)})),ledgerRows:snapshot.ledger}:{}),
 };
 return 'sha256:'+sha256Hex(JSON.stringify(body));
}

const ledgerPairKey=(lid,tmdb)=>JSON.stringify([String(lid),String(tmdb)]);
const pairRows=(snapshot,key)=>snapshot.ledger.filter(r=>ledgerPairKey(r.lid,r.tmdb)===key);
// The reusable captured-read-set contract of one pair for a write guard: how many ledger rows the pair had and the highest `seq` (0 for none) when it was read.
function ledgerFingerprint(snapshot,key){
 const rows=pairRows(snapshot,key);
 return {rows:rows.length,maxSeq:rows.reduce((max,r)=>Math.max(max,r.seq),0)};
}
const LEDGER_VERDICT={conflict:'conflict',not_proved:'unverified'};
const isOwn=row=>row.trusted&&!row.conflicting;
// A decision is non-superseded when no restore names it. A Film's current decision is its highest seq (the tmdb_retirement_current view).
function activeRetirements(decisions){
 const superseded=new Set(decisions.filter(d=>d.supersedes!=null).map(d=>d.supersedes));
 return decisions.filter(d=>d.kind==='retire'&&!superseded.has(d.seq));
}

// The pure evaluation of one snapshot. Returns {need} when a key the evaluation depends on was not read in this snapshot, else {result}.
export function evaluate(request,keys,snapshot,generation){
 const need=emptyKeys();
 const missing=()=>({need});
 const fail=(verdict,reason)=>({result:{verdict,reason}});
 const m=snapshot.marker;
 if(m.rows!==1||m.mode!=='d1')return fail('unavailable','film_person_unavailable');
 if(m.cutover!=='open')return fail('unavailable','film_person_held');
 if(m.generation!==generation)return fail('unavailable','identity_moved');
 // Fan-out (decision 7) is decided before any verdict, from the bounded snapshot: an extra row in a capped column or more distinct claim rows than the cap.
 if(snapshot.overflow||keys.films.size>IDENTITY_MAX_FILMS)return fail('conflict','identity_fanout');
 const redirectOf=id=>snapshot.redirects.find(r=>r.from===id)?.to??null;
 const retired=activeRetirements(snapshot.decisions);
 let start;
 // Step 0 / 1: the requested Film or the requested external claim.
 if(request.scheme==='film'){
  if(!keys.films.has(request.value)){need.films.add(request.value);return missing();}
  if(!snapshot.films.includes(request.value)&&redirectOf(request.value)===null)return fail('absent',null);
  start=request.value;
 }else{
  const scheme=DB_SCHEME[request.scheme],key=pairKey(scheme,request.value);
  if(!keys.pairs.has(key)){need.pairs.add(key);if(scheme==='tmdb')need.movies.add(request.value);return missing();}
  if(scheme==='tmdb'&&!keys.movies.has(request.value)){need.movies.add(request.value);return missing();}
  // A requested movie id retired by a non-superseded owner decision is `retired`, before any conflict: a settled retirement is not a conflict.
  if(scheme==='tmdb'&&retired.some(d=>d.movie===request.value))return fail('retired','tmdb_retired');
  const rows=snapshot.claimed.filter(r=>r.scheme===scheme&&r.value===request.value);
  if(!rows.length)return fail('absent',null);
  const owners=[...new Set(rows.filter(isOwn).map(r=>r.film))];
  if(owners.length===0)return rows.some(r=>r.conflicting)?fail('conflict','competing_owner'):fail('unverified','untrusted_only');
  if(owners.length>1||rows.some(r=>!(isOwn(r)&&r.film===owners[0])))return fail('conflict','competing_owner');
  start=owners[0];
 }
 // Step 2: the redirect chain, bounded, with cycle detection.
 const chain=[],seen=new Set([start]);
 let survivor=start;
 for(;;){
  if(!keys.films.has(survivor)){need.films.add(survivor);return missing();}
  const next=redirectOf(survivor);
  if(next===null)break;
  chain.push(survivor);
  if(chain.length>IDENTITY_MAX_REDIRECT_HOPS)return fail('cycle','identity_fanout');
  if(seen.has(next))return fail('cycle','redirect_cycle');
  seen.add(next);survivor=next;
 }
 // A claim or a redirect naming a Film without its row cannot be (foreign keys): the store is inconsistent, not absent.
 if(!snapshot.films.includes(survivor))return fail('unavailable','canonical_read_unavailable');
 // Step 3: the survivor's claims of every scheme, and every row of any Film that claims one of those values.
 const own=snapshot.owned.filter(r=>r.film===survivor);
 for(const row of own){const key=pairKey(row.scheme,row.value);if(!keys.pairs.has(key))need.pairs.add(key);}
 if(need.pairs.size)return missing();
 // Step 5: every Film met on the way is part of the read-set (its revision is fenced).
 for(const row of snapshot.claimed)if(!keys.films.has(row.film))need.films.add(row.film);
 // Step 4: the retirement ledger of every claimed movie id of the survivor (the ledger retires a movie id whatever Film row holds it).
 for(const row of own)if(row.scheme==='tmdb'&&!keys.movies.has(row.value))need.movies.add(row.value);
 if(need.films.size||need.movies.size)return missing();
 // A Film without a canonical_revision row is at the implicit revision 0 (every canonical writer reads COALESCE(...,0) and its first bump inserts the row); absence is
 // part of the fenced read-set (zero rows for the Film), so the row appearing later moves the fence.
 // A movie claim retired by a non-superseded owner decision (of any Film) is historical evidence: out of every alias set before conflict evaluation.
 const retiredMovies=new Set(retired.map(d=>d.movie));
 const claims=[],authorized={tmdb_movie:[],tmdb_tv:[],letterboxd_lid:[]};
 for(const row of own){
  const isRetired=row.scheme==='tmdb'&&retiredMovies.has(row.value);
  const competing=snapshot.claimed.filter(r=>r.scheme===row.scheme&&r.value===row.value&&!(r.film===survivor&&isOwn(r)));
  claims.push({scheme:row.scheme,value:row.value,trusted:row.trusted,conflicting:row.conflicting,...(isRetired?{retired:true}:{}),...(competing.length&&!isRetired?{competing:true}:{})});
  if(isRetired||!SECTION_SCHEMES.has(row.scheme))continue;
  // An unsettled claim (untrusted, conflicting, or a value another Film also claims) on a scheme a section reads fails the request.
  if(!isOwn(row))return fail('conflict','unsettled_claim');
  if(competing.length)return fail('conflict','competing_owner');
  authorized[ALIAS_SCHEME[row.scheme]].push(row.value);
 }
 for(const list of Object.values(authorized))list.sort();
 // AIR-847: the shared AIR-624 pair veto, only when this snapshot carries the ledger column (pair-veto mode). Every settled, non-retired (lid, movie) pair of the survivor
 // is judged by the one reduction. A verdict that would refuse the pair refuses the Film; absence of a row is never a refusal and never a proof. It runs after the claim
 // checks, so every existing verdict and reason keeps its precedence.
 if(snapshot.ledger){
  const pairs=[];
  for(const lid of authorized.letterboxd_lid)for(const movie of authorized.tmdb_movie)pairs.push(ledgerPairKey(lid,movie));
  for(const key of pairs)if(!keys.ledger.has(key))need.ledger.add(key);
  if(need.ledger.size)return missing();
  for(const key of pairs){
   // ADR 0255 decision 4: identity mode. Only the preserved inference-only restriction of a pair with the accepted-inference row is not a refusal; every other pair and verdict is unchanged.
   const veto=classifyClaimLedger(pairRows(snapshot,key),{mode:'identity'});
   if(veto)return fail(LEDGER_VERDICT[veto.verdict],veto.reason);
  }
 }
 const overflow=Object.entries(authorized).filter(([,list])=>list.length>AUTHORIZED_ALIASES_PER_SCHEME).map(([scheme])=>scheme);
 for(const scheme of overflow)authorized[scheme]=authorized[scheme].slice(0,AUTHORIZED_ALIASES_PER_SCHEME);
 // ADR 0243 decision 5: the permalink of a Film is its own `film.id`, never an alias spelling.
 const permalink=filmPagePath(survivor);
 claims.sort((a,b)=>a.scheme<b.scheme?-1:a.scheme>b.scheme?1:a.value<b.value?-1:a.value>b.value?1:0);
 return {result:{verdict:chain.length?'redirected':'found',reason:null,filmId:survivor,redirectedFrom:chain,claims,authorized,aliasOverflow:overflow,permalink}};
}

const HTTP={found:200,redirected:200,absent:404,retired:410,conflict:409,unverified:409,cycle:409,unavailable:503,invalid:400};
function requestKeys(request){
 const keys=emptyKeys();
 if(request.scheme==='film')keys.films.add(request.value);
 else{keys.pairs.add(pairKey(DB_SCHEME[request.scheme],request.value));if(request.scheme==='tmdb_movie')keys.movies.add(request.value);}
 return keys;
}
const merge=(keys,need)=>{for(const k of ['films','pairs','movies','ledger'])for(const v of need[k])keys[k].add(v);};
// The key set may not grow past the caps: an overflow is decided before the next round queries the excess keys.
const keysOverflow=keys=>keys.films.size>IDENTITY_MAX_FILMS||keys.pairs.size>IDENTITY_MAX_CLAIM_ROWS+1||keys.movies.size>IDENTITY_MAX_CLAIM_ROWS+1||keys.ledger.size>IDENTITY_MAX_LEDGER_ROWS;
// The key lists a capture hands over. `ledger` appears only in pair-veto mode, so the shape without the option is unchanged.
const keyLists=(keys,pairVeto)=>({films:sorted(keys.films),pairs:sorted(keys.pairs),movies:sorted(keys.movies),...(pairVeto?{ledger:sorted(keys.ledger)}:{})});
// AIR-903. Installed readAuthority is two statements: the bound marker/fence/baseline/revision pin, then schema_contract.
// sqlite_master inventory of the four tables runs only when a Film/Person table is absent.
export const IDENTITY_GATE_STATEMENTS=2;

// Resolves one typed id to its survivor with the coherent identity read-set (decision 3). Spends one statement of `budget` per round; the caller reserves the
// fence first. {verdict, reason, http, requested, ...found fields, fence:{keys, digest, generation}}. Never throws for a typed failure.
// One shared capture for several typed ids that fit one bounded read-set. Each id is still evaluated by `evaluate`, and only on a
// round whose snapshot already contains every key that round needed. An earlier round never supplies the answer. When the combined
// key set would pass the single-Film caps, the inputs are split and each part is captured on its own; a single input that still
// overflows is that Film's fan-out, not a batch ceiling.
export async function resolveFilmIdentityBatch(env,inputs,{budget=createStatementBudget(),pairVeto=false}={}){
 const failure=(verdict,reason,requested)=>({verdict,reason,http:HTTP[verdict],requested,capture:null});
 const parsed=(Array.isArray(inputs)?inputs:[]).map(input=>{
  try{const request=parseTypedFilmId(input);return {request,requested:{scheme:request.scheme,value:request.value}};}
  catch{return {request:null,requested:null,done:failure('invalid','not_a_typed_id',null)};}
 });
 const results=parsed.map(item=>item.done||null);
 const open=parsed.map((item,index)=>item.done?null:index).filter(index=>index!=null);
 if(!open.length)return {results,generation:null};
 if(!budget.take(IDENTITY_GATE_STATEMENTS))return {results:parsed.map(item=>item.done||failure('unavailable','budget_exceeded',item.requested)),generation:null};
 let gate;
 try{gate=await readAuthority(env);}catch(error){return {results:parsed.map(item=>item.done||failure('unavailable',error?.code==='film_person_held'?'film_person_held':'film_person_unavailable',item.requested)),generation:null};}
 if(gate.state==='held'||gate.state!=='open'){
  const reason=gate.state==='held'?'film_person_held':'film_person_unavailable';
  return {results:parsed.map(item=>item.done||failure('unavailable',reason,item.requested)),generation:gate.generation??null};
 }
 const pack=(group,capture)=>{
  for(const item of group){
   const step=evaluate(item.request,capture.keysRaw,capture.snapshot,gate.generation);
   if(step.need){results[item.index]=failure('conflict','identity_fanout',item.requested);continue;}
   const {result}=step;
   const answer=result.verdict==='found'||result.verdict==='redirected'?{...result,http:200,requested:item.requested}:failure(result.verdict,result.reason,item.requested);
   answer.capture={snapshot:capture.snapshot,digest:capture.digest,generation:gate.generation,keys:capture.keys,...(pairVeto?{ledger:ledgerContract(capture.snapshot,capture.keysRaw)}:{})};
   results[item.index]=answer;
  }
 };
 // AIR-921 P1.2a: the groups advance in waves. A group whose key set overflows is halved before it reads (the same caps); every other group of the wave reads its ONE snapshot statement of
 // the round, and the statements of one wave are sent together (readSnapshots). Each group is then evaluated exactly as before: an overflow halves it, a grown key set reads again in the next
 // wave up to IDENTITY_MAX_ROUNDS, otherwise its answers are packed with its own capture. The statements and the budget charge per group are unchanged; only the round trips are shared.
 const keysOf=group=>{const keys=emptyKeys();for(const item of group)merge(keys,requestKeys(item.request));return keys;};
 const fanout=group=>{for(const item of group)results[item.index]=failure('conflict','identity_fanout',item.requested);};
 const halve=(group,next)=>{const mid=Math.ceil(group.length/2);next.push({group:group.slice(0,mid),keys:null,round:0},{group:group.slice(mid),keys:null,round:0});};
 let wave=[{group:open.map(index=>({index,request:parsed[index].request,requested:parsed[index].requested})),keys:null,round:0}];
 while(wave.length){
  const next=[],reading=[];
  for(const unit of wave){
   const keys=unit.keys||keysOf(unit.group);
   if(unit.round>=IDENTITY_MAX_ROUNDS){unit.group.length>1?halve(unit.group,next):fanout(unit.group);continue;}
   if(keysOverflow(keys)){unit.group.length>1?halve(unit.group,next):fanout(unit.group);continue;}
   if(!budget.take(1)){for(const item of unit.group)results[item.index]=failure('unavailable','budget_exceeded',item.requested);continue;}
   reading.push({...unit,keys});
  }
  const answers=reading.length?await readSnapshots(database(env),reading.map(unit=>({keys:unit.keys,ledger:pairVeto}))):[];
  reading.forEach((unit,index)=>{
   const {group,keys}=unit,answer=answers[index];
   if(answer.error){for(const item of group)results[item.index]=failure('unavailable','canonical_read_unavailable',item.requested);return;}
   const snapshot=answer.snapshot;
   if(snapshot.overflow){group.length>1?halve(group,next):fanout(group);return;}
   const need=emptyKeys();
   let grew=false;
   for(const item of group){
    const step=evaluate(item.request,keys,snapshot,gate.generation);
    if(step.need){merge(need,step.need);grew=true;}
   }
   if(!grew){pack(group,{keysRaw:keys,snapshot,digest:identityDigest(keys,snapshot),keys:keyLists(keys,pairVeto)});return;}
   merge(keys,need);
   next.push({group,keys,round:unit.round+1});
  });
  wave=next;
 }
 return {results,generation:gate.generation};
}

// AIR-649: the keys the first rounds would discover one by one, read in one statement: the single trusted owner of a requested claim (or the requested Film), its redirect chain,
// the claims of the Film at its end and every Film that claims one of those values. It only proposes keys: the verdict still comes from a full snapshot of them, judged by `evaluate`, and a key it
// missed is found by a further round as before. Nothing is proposed for a claim with no single trusted owner, or past a cap, so those verdicts are decided from the same key set as without it.
function identitySeedSpec(request){
 const external=request.scheme!=='film';
 const start=external
  ?'SELECT film FROM (SELECT MIN(film_id) AS film,COUNT(DISTINCT film_id) AS owners,MIN(CASE WHEN trusted=1 AND conflicting=0 THEN 1 ELSE 0 END) AS settled FROM film_external_id WHERE scheme=? AND value=?) WHERE owners=1 AND settled=1'
  :'SELECT ?';
 return ['SELECT * FROM (WITH RECURSIVE start(id) AS ('+start+'),'
  +'chain(id,d) AS (SELECT id,0 FROM start UNION ALL SELECT r.to_film_id,c.d+1 FROM chain c CROSS JOIN film_redirect r ON r.from_id=c.id WHERE c.d<'+IDENTITY_MAX_REDIRECT_HOPS+'),'
  +'survivor(id) AS (SELECT c.id FROM chain c WHERE NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=c.id) LIMIT 1),'
  +'own(scheme,value) AS MATERIALIZED (SELECT e.scheme,e.value FROM survivor s CROSS JOIN film_external_id e ON e.film_id=s.id LIMIT '+ROW_LIMIT+')'
  +' SELECT (SELECT json_group_array(id) FROM chain) AS films,(SELECT json_group_array(json_array(scheme,value)) FROM own) AS pairs,'
  +'(SELECT json_group_array(film) FROM (SELECT DISTINCT e.film_id AS film FROM own o CROSS JOIN film_external_id e ON e.scheme=o.scheme AND e.value=o.value LIMIT '+(IDENTITY_MAX_FILMS+1)+')) AS claimants,'
  // ADR 0311: which Films of the chain are removed, in the same statement. Only the answer's presentation reads it; the key proposal and the verdict do not.
  +'(SELECT json_group_array(c.id) FROM chain c WHERE NOT '+notRemoved('c.id')+') AS removed)',
  external?[DB_SCHEME[request.scheme],request.value]:[request.value],'one'];
}
function seeded(keys,row){
 try{
  const pairs=parseColumn(row?.pairs);
  if(pairs.length>IDENTITY_MAX_CLAIM_ROWS)return keys;
  const next={films:new Set(keys.films),pairs:new Set(keys.pairs),movies:new Set(keys.movies),ledger:new Set(keys.ledger)};
  for(const id of [...parseColumn(row.films),...parseColumn(row.claimants)])next.films.add(String(id));
  for(const [scheme,value] of pairs){next.pairs.add(pairKey(scheme,value));if(String(scheme)==='tmdb')next.movies.add(String(value));}
  return keysOverflow(next)?keys:next;
 }catch{return keys;}
}

// {removed} for a survivor the seed statement covered, else nothing: the caller then asks by itself.
function removalOf(row,filmId){
 try{return parseColumn(row?.films).map(String).includes(filmId)?{removed:parseColumn(row.removed).map(String).includes(filmId)}:{};}
 catch{return {};}
}

// `seed:{specs}` (the typed Film detail read) sends the authority read, the key proposal above and the caller's `specs` in one round trip; a found result then carries their answers as `seedAnswers`.
export async function resolveFilmIdentity(env,input,{budget=createStatementBudget(),pairVeto=false,seed=null}={}){
 let request;
 try{request=parseTypedFilmId(input);}catch{return {verdict:'invalid',reason:'not_a_typed_id',http:400,requested:null};}
 const requested={scheme:request.scheme,value:request.value};
 const failure=(verdict,reason)=>({verdict,reason,http:HTTP[verdict],requested});
 // The gate's statements are charged before they run, so a budget never overspends.
 if(!budget.take(IDENTITY_GATE_STATEMENTS))return failure('unavailable','budget_exceeded');
 let gate,answers=null;
 try{
  if(seed&&budget.take(1))({gate,answers}=await readAuthorityWith(env,[identitySeedSpec(request),...(seed.specs||[])]));
  else gate=await readAuthority(env);
 }catch(error){return failure('unavailable',error?.code==='film_person_held'?'film_person_held':'film_person_unavailable');}
 if(gate.state==='held')return failure('unavailable','film_person_held');
 if(gate.state!=='open')return failure('unavailable','film_person_unavailable');
 const db=database(env);
 const keys=answers?seeded(requestKeys(request),answers[0]):requestKeys(request);
 for(let round=0;round<IDENTITY_MAX_ROUNDS;round++){
  if(!budget.take(1))return failure('unavailable','budget_exceeded');
  let snapshot;
  try{snapshot=await readSnapshot(db,keys,{ledger:pairVeto});}catch{return failure('unavailable','canonical_read_unavailable');}
  const step=evaluate(request,keys,snapshot,gate.generation);
  if(step.need){merge(keys,step.need);if(keysOverflow(keys))return failure('conflict','identity_fanout');continue;}
  const {result}=step;
  if(result.verdict!=='found'&&result.verdict!=='redirected')return failure(result.verdict,result.reason);
  const digest=identityDigest(keys,snapshot);
  return {...result,http:200,requested,token:{generation:gate.generation,readSet:digest},fence:{keys:keyLists(keys,pairVeto),digest,generation:gate.generation,...(pairVeto?{ledger:ledgerContract(snapshot,keys)}:{})},...(answers?{seedAnswers:answers.slice(1),...removalOf(answers[0],result.filmId)}:{})};
 }
 return failure('conflict','identity_fanout');
}

// ADR 0248 decisions 6 and 8: the identity half of a section that needs the pair-veto verdict of a Film the request ALREADY resolved, without a second resolution. The key set of the held resolution
// is complete by construction (its last round read every key `evaluate` needed), so ONE snapshot over that key set plus the (lid, movie) pairs of the survivor's settled claims decides the verdict.
// `columns` and `params` are the columns and binds of IDENTITY_LEDGER_SNAPSHOT_SQL, to be appended to the section's own statement so the rows and the identity are one SQLite snapshot (its marker
// column is renamed `identityMarker`); the appended binds come last. `read(row)` parses, compares and evaluates that row with the same functions as a resolution, never a second evaluator:
// - anything of the read-set that differs from the held resolution (a claim, redirect, revision, retirement or marker) is `unavailable`/`identity_moved`: the section never mixes two identities;
// - otherwise the verdict is the resolver's own with the pair veto, and `capture.digest` covers the ledger too, so a ledger-only change moves it.
const IDENTITY_COLUMNS=IDENTITY_LEDGER_SNAPSHOT_SQL.slice('SELECT '.length).replace(' AS marker,',' AS identityMarker,');
export function heldIdentityRead(resolution){
 const fence=resolution?.fence;
 if(!resolution?.filmId||!fence?.keys||!Number.isSafeInteger(fence.generation)||!Array.isArray(resolution.claims))throw new Error('resolution_invalid');
 const requested={scheme:'film',value:resolution.filmId};
 const failure=(verdict,reason)=>({verdict,reason,http:HTTP[verdict],requested,capture:null});
 const keys={films:new Set(fence.keys.films),pairs:new Set(fence.keys.pairs),movies:new Set(fence.keys.movies),ledger:new Set(fence.keys.ledger||[])};
 const settled=scheme=>resolution.claims.filter(claim=>claim.scheme===scheme&&!claim.retired).map(claim=>claim.value);
 for(const lid of settled('letterboxd'))for(const movie of settled('tmdb'))keys.ledger.add(ledgerPairKey(lid,movie));
 // The resolver's own pair cap: more pairs than that is this Film's fan-out, and none of them is queried.
 const fanout=keysOverflow(keys);
 if(fanout)keys.ledger.clear();
 return {
  columns:IDENTITY_COLUMNS,params:snapshotParams(keys,true),
  read(row){
   if(fanout)return failure('conflict','identity_fanout');
   let snapshot;
   try{snapshot=parseSnapshot([{...row,marker:row.identityMarker}],keys,true);}catch{return failure('unavailable','canonical_read_unavailable');}
   const held=fence.keys.ledger?snapshot:{...snapshot,ledger:undefined};
   if(identityDigest(keys,held)!==fence.digest)return failure('unavailable','identity_moved');
   const step=evaluate(requested,keys,snapshot,fence.generation);
   if(step.need)return failure('unavailable','identity_moved');
   const {result}=step,found=result.verdict==='found'||result.verdict==='redirected';
   return {...(found?{...result,http:200,requested}:failure(result.verdict,result.reason)),capture:{digest:identityDigest(keys,snapshot),generation:fence.generation}};
  },
 };
}

// AIR-997 (ADR 0248, amendment of 22 December 2026): the identity read-set of a WHOLE SET of stored Films, captured set-wise, for a reader whose set is far beyond the per-request caps of a
// resolution (the availability window). `identitySetSpecs` gives the statements, to run in ONE D1 batch (one transaction, so one snapshot) together with the reader's own rows; `identityOfSet`
// gives the verdict of each stored Film from those answers. The verdict is a resolution, not a second evaluator: the same rounds as resolveFilmIdentity, with the pair veto, where a round cuts its key set from the
// capture instead of querying it. parseSnapshot, evaluate and every per-Film cap (claim rows, ledger rows, Films, hops, rounds) are the ones above, so a Film over a cap is `identity_fanout` here too.
// `stored` is a SELECT of the stored Film ids (one column) and `params` its binds; no id is ever bound. The capture holds every key `evaluate` can ask for: the redirect chain of each stored Film one hop past the
// cap, the claims of every Film met on it, every row that claims one of those values, all claims of those competing Films, the whole retirement ledger and the pair ledger of every (lid, movie) pair of a met Film.
// The answer of `identitySetCapture` also holds every edge into a met Film up to one hop past the cap, so a reader can apply the ancestor caps of a by-film read to each survivor.
// AIR-1102: the set of met Films is built ONCE, in one statement whose rows carry their `kind` (0 every met Film with its runtime, 1 claims, 2 pair ledger), and film_redirect (a handful of rows) is read whole and
// cut to the edges in JS. `identitySetCapture` turns the answers into the six lists `identityOfSet` reads. Each kind, and the redirect table, returns at most `rowMax`+1 rows: a longer answer is not a capture
// (null) and the caller must refuse it.
const SET_CLAIM=a=>`${a}.film_id AS film,${a}.scheme AS scheme,${a}.value AS value,${a}.trusted AS trusted,${a}.conflicting AS conflicting`;
const SET_CLAIM_COLUMNS='film,scheme,value,trusted,conflicting'.split(',');
const SET_LEDGER_COLUMNS='seq,evidence_key,polarity,route,method,source_root,scope_evidence_key,supersedes_key,origin,lid,tmdb,source_scope'.split(',');
const SET_WIDTH=SET_LEDGER_COLUMNS.length;
const SET_KINDS=3;
const setBranch=(kind,columns,from)=>'SELECT * FROM (SELECT '+kind+' AS kind,'+Array.from({length:SET_WIDTH},(_,i)=>(columns[i]??'NULL')+' AS c'+i).join(',')+from+' LIMIT ?)';
export function identitySetSpecs(stored,params,rowMax){
 const sql='SELECT * FROM (WITH RECURSIVE stored(id) AS ('+stored+'),'
  +'chain(cur,d) AS (SELECT id,0 FROM stored UNION SELECT r.to_film_id,c.d+1 FROM chain c CROSS JOIN film_redirect r ON r.from_id=c.cur WHERE c.d<='+IDENTITY_MAX_REDIRECT_HOPS+'),'
  +'met(film_id) AS MATERIALIZED (SELECT DISTINCT cur FROM chain),'
  // The claims of the met Films (`mine`), and every claim of a Film outside them that shares one of those values: the two parts are disjoint.
  +'mine AS MATERIALIZED (SELECT '+SET_CLAIM('o')+' FROM met CROSS JOIN film_external_id o ON o.film_id=met.film_id),'
  +'rival(film) AS MATERIALIZED (SELECT DISTINCT o.film_id FROM mine CROSS JOIN film_external_id o ON o.scheme=mine.scheme AND o.value=mine.value WHERE o.film_id NOT IN (SELECT film_id FROM met)),'
  +'claims AS (SELECT * FROM mine UNION ALL SELECT '+SET_CLAIM('x')+' FROM rival CROSS JOIN film_external_id x ON x.film_id=rival.film) '
  +setBranch(0,['met.film_id','f.id IS NOT NULL','m.runtime'],' FROM met LEFT JOIN film f ON f.id=met.film_id LEFT JOIN film_metadata m ON m.film_id=f.id')
  +' UNION ALL '+setBranch(1,SET_CLAIM_COLUMNS,' FROM claims')
  +' UNION ALL '+setBranch(2,['e.seq','e.evidence_key','e.polarity','e.route','e.method','e.source_root','e.scope_evidence_key','e.supersedes_key','e.origin','l.value','t.value','e.source_scope'],
   " FROM met CROSS JOIN film_external_id l ON l.film_id=met.film_id AND l.scheme='letterboxd' CROSS JOIN film_external_id t ON t.film_id=met.film_id AND t.scheme='tmdb'"
   +" CROSS JOIN film_identity_evidence e ON e.subject_kind='letterboxd_lid' AND e.subject_value=l.value AND e.relation='same_work' AND e.object_kind='tmdb_movie' AND e.object_value=t.value")+')';
 return [
  ['SELECT '+MARKER,[],'one'],
  ['SELECT from_id AS source,to_film_id AS target FROM film_redirect LIMIT ?',[rowMax+1],'many'],
  [sql,[...params,...Array(SET_KINDS).fill(rowMax+1)],'many'],
  ['SELECT '+DECISION+' FROM tmdb_retirement_decision LIMIT ?',[rowMax+1],'many'],
 ];
}
export const IDENTITY_SET_STATEMENTS=4;
// The six lists of `identityOfSet` (marker, Films, redirects, claims, decisions, ledger) from the answers of `identitySetSpecs`, or null when one of them is over `rowMax`.
export function identitySetCapture([marker,edges,rows,decisions],rowMax){
 const kinds=Array.from({length:SET_KINDS},()=>[]);
 for(const row of rows)kinds[row.kind].push(row);
 if([edges,decisions,...kinds].some(list=>list.length>rowMax))return null;
 const [met,claimRows,ledgerRows]=kinds;
 const object=names=>row=>Object.fromEntries(names.map((name,i)=>[name,row['c'+i]]));
 const films=met.filter(row=>Number(row.c1)===1).map(row=>({film:row.c0,runtime:row.c2}));
 // The edges a capture holds: out of every met Film, and into every Film within the hop cap above one.
 const metIds=new Set(met.map(row=>row.c0)),into=new Map();
 for(const edge of edges){const list=into.get(edge.target);if(list)list.push(edge.source);else into.set(edge.target,[edge.source]);}
 const up=new Set(metIds);
 for(let level=[...metIds],depth=0;level.length&&depth<IDENTITY_MAX_REDIRECT_HOPS;depth++){
  const next=[];
  for(const id of level)for(const source of into.get(id)||[])if(!up.has(source)){up.add(source);next.push(source);}
  level=next;
 }
 const redirects=edges.filter(edge=>metIds.has(edge.source)||up.has(edge.target));
 return [marker,films,redirects,claimRows.map(object(SET_CLAIM_COLUMNS)),decisions,ledgerRows.map(object(SET_LEDGER_COLUMNS))];
}
export function identityOfSet([markerRow,films,redirects,claims,decisions,ledger],generation){
 const index=(rows,keyOf,tuple)=>{const map=new Map();for(const row of rows){const key=keyOf(row),list=map.get(key),value=tuple(row);if(list)list.push(value);else map.set(key,[value]);}return map;};
 const claim=r=>[r.film,r.scheme,r.value,r.trusted,r.conflicting];
 const marker=typeof markerRow?.marker==='string'?JSON.parse(markerRow.marker):null;
 const present=new Set(films.map(r=>r.film)),target=new Map(redirects.map(r=>[r.source,r.target]));
 const byFilm=index(claims,r=>r.film,claim),byPair=index(claims,r=>pairKey(r.scheme,r.value),claim);
 const byMovie=index(decisions,r=>String(r.movie_id),r=>DECISION.split(',').map(name=>r[name]));
 const byLedgerPair=index(ledger,r=>ledgerPairKey(r.lid,r.tmdb),r=>LEDGER_COLUMNS.split(',').map(name=>r[name]));
 // The capped columns of the one-statement snapshot: at most cap + 1 rows, so parseSnapshot sees the same overflow.
 const cut=(map,keys)=>{const out=[];for(const key of keys)for(const row of map.get(key)||[]){out.push(row);if(out.length===ROW_LIMIT)return out;}return out;};
 const snapshot=keys=>parseSnapshot([{
  marker,films:[...keys.films].filter(id=>present.has(id)),redirects:[...keys.films].filter(id=>target.has(id)).map(id=>[id,target.get(id)]),revisions:[],
  owned:cut(byFilm,keys.films),claimed:cut(byPair,keys.pairs),decisions_by_movie:cut(byMovie,keys.movies),ledger:cut(byLedgerPair,keys.ledger),
 }],keys,true);
 return filmId=>{
  const request={scheme:'film',value:filmId},keys=requestKeys(request),failure=(verdict,reason)=>({verdict,reason,http:HTTP[verdict],requested:request});
  for(let round=0;round<IDENTITY_MAX_ROUNDS;round++){
   let step;
   try{step=evaluate(request,keys,snapshot(keys),generation);}catch{return failure('unavailable','canonical_read_unavailable');}
   if(!step.need){const {result}=step;return result.filmId?{...result,http:200,requested:request}:failure(result.verdict,result.reason);}
   merge(keys,step.need);
   if(keysOverflow(keys))break;
  }
  return failure('conflict','identity_fanout');
 };
}

// The footer's set-wise identity (incident of 26 December 2026): the storage keys of a whole-catalogue reader, classified by ONE D1 batch instead of one snapshot per few keys. It answers only the two cases that
// need no evaluation, and is deliberately narrower than `evaluate`; every other key is left out and the caller resolves it with `resolveFilmIdentityBatch` as before.
//  - `clean`: the authority is open and the key has a claim whose Film exists, is no redirect source, has at most SET_CLEAN_CLAIMS claims, every claim of a section scheme (`SECTION_SCHEMES`) trusted, not conflicting,
//    claimed by no other Film (another scheme, such as the never trusted letterboxd_slug, is only reported by `evaluate`; its value must not be claimed more than SET_CLEAN_CLAIMS times) and
//    naming no movie id of the retirement ledger, and no (lid, movie) pair that the identity-mode ledger reduction refuses (asserting and lifted-restriction rows are no refusal). `evaluate` with the pair veto answers `found` with that Film. `facts`: `flag`: the value of the caller's SQL expression over `e.film_id`.
//  - `absent`: the authority is open and no Film claims the key: no Film, so no facts.
export const SET_CLEAN_CLAIMS=8;
export const SET_CLEAN_KEY_CHUNK=4000;
const SECTION_SCHEME_LIST=[...SECTION_SCHEMES].map(scheme=>"'"+scheme+"'").join(',');
const setKeysStatement=flag=>'SELECT json_extract(j.value,\'$[0]\') AS k,e.film_id AS film,a.generation AS generation,'
 +'CASE WHEN e.film_id IS NULL THEN (json_extract(j.value,\'$[1]\')=\'tmdb\' AND EXISTS (SELECT 1 FROM tmdb_retirement_decision d WHERE d.movie_id=json_extract(j.value,\'$[2]\'))) WHEN NOT EXISTS (SELECT 1 FROM film f WHERE f.id=e.film_id)'
 +' OR EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=e.film_id)'
 +' OR (SELECT COUNT(*) FROM (SELECT 1 FROM film_external_id n WHERE n.film_id=e.film_id LIMIT '+(SET_CLEAN_CLAIMS+1)+'))>'+SET_CLEAN_CLAIMS
 +' OR EXISTS (SELECT 1 FROM film_external_id o WHERE o.film_id=e.film_id AND CASE WHEN o.scheme IN ('+SECTION_SCHEME_LIST+') THEN o.trusted<>1 OR o.conflicting<>0'
 +' OR EXISTS (SELECT 1 FROM film_external_id x WHERE x.scheme=o.scheme AND x.value=o.value AND x.film_id<>o.film_id)'
 +" OR (o.scheme='tmdb' AND EXISTS (SELECT 1 FROM tmdb_retirement_decision d WHERE d.movie_id=o.value))"
 +' ELSE (SELECT COUNT(*) FROM (SELECT 1 FROM film_external_id y WHERE y.scheme=o.scheme AND y.value=o.value LIMIT '+(SET_CLEAN_CLAIMS+1)+'))>'+SET_CLEAN_CLAIMS+' END)'
 +' THEN 1 ELSE 0 END AS other,'
 +'CASE WHEN e.film_id IS NULL THEN 0 ELSE '+flag+' END AS flag'
 +' FROM (SELECT generation FROM film_person_authority WHERE id=1 AND mode=\'d1\' AND cutover=\'open\') a CROSS JOIN json_each(?) j'
 +' LEFT JOIN film_external_id e ON e.scheme=json_extract(j.value,\'$[1]\') AND e.value=json_extract(j.value,\'$[2]\')';
// The pair ledger of the Films those keys claim: the rows `evaluate` reads for them, one Film's (lid, movie) pairs at a time. The verdict is NOT written in SQL: the rows are judged by `classifyClaimLedger`.
const SET_LEDGER_STATEMENT='SELECT f.film AS film,'+LEDGER_COLUMNS.split(',').filter(name=>name!=='lid'&&name!=='tmdb').map(name=>'v.'+name+' AS '+name).join(',')+',l.value AS lid,t.value AS tmdb'
 +' FROM (SELECT DISTINCT e.film_id AS film FROM json_each(?) j CROSS JOIN film_external_id e ON e.scheme=json_extract(j.value,\'$[1]\') AND e.value=json_extract(j.value,\'$[2]\')) f'
 +" CROSS JOIN film_external_id l ON l.film_id=f.film AND l.scheme='letterboxd' CROSS JOIN film_external_id t ON t.film_id=f.film AND t.scheme='tmdb'"
 +" CROSS JOIN film_identity_evidence v ON v.subject_kind='letterboxd_lid' AND v.subject_value=l.value AND v.relation='same_work' AND v.object_kind='tmdb_movie' AND v.object_value=t.value";
// The Films whose ledger does not let a clean key stand: a damaged row, more rows than the resolver's cap, or a pair the identity-mode reduction refuses.
function ledgerRefused(rows){
 const films=new Map(),refused=new Set();
 for(const row of rows){
  let pairs=films.get(row.film);
  if(!pairs)films.set(row.film,pairs=new Map());
  const pair=ledgerPairKey(row.lid,row.tmdb);
  let list=pairs.get(pair);
  if(!list)pairs.set(pair,list=new Map());
  list.set(row.seq,row);
 }
 for(const [film,pairs] of films){
  let total=0;
  for(const list of pairs.values()){
   total+=list.size;
   const ordered=[...list.values()].sort((a,b)=>a.seq-b.seq);
   const sound=ordered.every(r=>Number.isSafeInteger(r.seq)&&r.seq>=1&&ledgerRowShapeValid({key:r.evidence_key,polarity:r.polarity,route:r.route,method:r.method,sourceRoot:r.source_root,scopeKey:r.scope_evidence_key,supersedesKey:r.supersedes_key,origin:r.origin}));
   if(!sound||classifyClaimLedger(ordered,{mode:'identity'}))refused.add(film);
  }
  if(total>IDENTITY_MAX_LEDGER_ROWS)refused.add(film);
 }
 return refused;
}
// `keys` are storage keys (`tmdb_<n>` or a Letterboxd id). Returns {byKey: Map key -> {state:'clean',filmId,flag}|{state:'absent'}, digest}. All statements travel in one batch (one snapshot).
export async function classifyStorageKeys(env,keys,{flag='0'}={}){
 const typed=[];
 for(const key of [...new Set(keys)].sort()){
  try{const request=parseTypedFilmId(key);if(request.scheme==='tmdb_movie'||request.scheme==='letterboxd_lid')typed.push([key,DB_SCHEME[request.scheme],request.value]);}catch{/* not a key: the resolver types it */}
 }
 const byKey=new Map();
 if(!typed.length)return {byKey,digest:'sha256:'+sha256Hex('[]')};
 const db=database(env),statements=[];
 for(let at=0;at<typed.length;at+=SET_CLEAN_KEY_CHUNK){
  const chunk=JSON.stringify(typed.slice(at,at+SET_CLEAN_KEY_CHUNK));
  statements.push(db.prepare(setKeysStatement(flag)).bind(chunk),db.prepare(SET_LEDGER_STATEMENT).bind(chunk));
 }
 const answers=await db.batch(statements);
 if(answers.length!==statements.length||answers.some(answer=>!Array.isArray(answer?.results)))throw new Error('canonical_read_unavailable');
 const rows=new Map(),other=new Set(),refused=ledgerRefused(answers.filter((_,at)=>at%2===1).flatMap(answer=>answer.results));
 for(let at=0;at<answers.length;at+=2){
  for(const row of answers[at].results){
   if(Number(row.other)!==0||rows.has(row.k)||(row.film!=null&&refused.has(row.film)))other.add(row.k);
   rows.set(row.k,row);
  }
 }
 // A key with more than one row (several claimants) or one unusual row is left to the resolver.
 const seen=[];
 for(const [key,row] of rows){
  if(other.has(key))continue;
  byKey.set(key,row.film==null?{state:'absent'}:{state:'clean',filmId:String(row.film),flag:Number(row.flag)===1});
  seen.push([key,row.film??null,row.generation]);
 }
 // The digest is over the identity answers only: a key, its Film (or none) and the authority generation. `flag` is not identity.
 const body=seen.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
 return {byKey,digest:'sha256:'+sha256Hex(JSON.stringify(body))};
}

// AIR-847: the captured ledger input of a pair-veto resolution, in the form a write guard can re-check in SQL without the digest: per queried pair the ledger row count and
// the highest `seq` read with the claims (the ledger is append-only, so a new row of the proposition always moves both).
function ledgerContract(snapshot,keys){
 return {pairs:sorted(keys.ledger).map(key=>{const [lid,tmdb]=JSON.parse(key);return {lid,tmdb,...ledgerFingerprint(snapshot,key)};})};
}
const LEDGER_PROPOSITION="e.relation='same_work' AND e.subject_kind='letterboxd_lid' AND e.object_kind='tmdb_movie' AND e.subject_value=json_extract(j.value,'$[0]') AND e.object_value=json_extract(j.value,'$[1]')";
// The validated tuples of a captured ledger: [lid, tmdb, rows, maxSeq] per queried pair. One validation for the stand-alone guard and for the full read-set guard below.
function ledgerTuples(ledger){
 const pairs=ledger?.pairs;
 if(!Array.isArray(pairs)||pairs.length>IDENTITY_MAX_LEDGER_ROWS)throw new Error('ledger_capture_invalid');
 return pairs.map(p=>{
  if(!p||typeof p.lid!=='string'||!p.lid||typeof p.tmdb!=='string'||!p.tmdb||!Number.isSafeInteger(p.rows)||p.rows<0||p.rows>IDENTITY_MAX_LEDGER_ROWS||!Number.isSafeInteger(p.maxSeq)||p.maxSeq<0)throw new Error('ledger_capture_invalid');
  return [p.lid,p.tmdb,p.rows,p.maxSeq];
 });
}
// The ledger half of the guard over any SQL expression that yields the JSON array of tuples (`?` for the stand-alone form).
const ledgerGuardSql=tuples=>"NOT EXISTS (SELECT 1 FROM json_each("+tuples+") j WHERE "
 +"(SELECT COUNT(*) FROM (SELECT 1 FROM film_identity_evidence e WHERE "+LEDGER_PROPOSITION+" LIMIT "+(IDENTITY_MAX_LEDGER_ROWS+1)+"))<>json_extract(j.value,'$[2]') "
 +"OR (SELECT IFNULL(MAX(e.seq),0) FROM film_identity_evidence e WHERE "+LEDGER_PROPOSITION+")<>json_extract(j.value,'$[3]'))";
// The ledger half of the captured-read-set write guard (ADR 0248 decision 3): one boolean SQL expression with ONE bind (a JSON array of [lid, tmdb, rows, maxSeq]), so it composes with
// the marker, claim, redirect, revision, retirement and write bindings of E1b inside D1's 100-bind limit whatever the pair count (at most IDENTITY_MAX_LEDGER_ROWS, the same cap as the
// capture). True while no captured pair has a different ledger row count or highest `seq`. Per pair it seeks film_identity_evidence_subject; the count probe stops at
// IDENTITY_MAX_LEDGER_ROWS + 1 rows (a captured count is at most the cap), so a concurrent flood cannot turn the guard into an unbounded COUNT, and any append still differs. Reads only.
export function ledgerCaptureGuard(ledger){
 const tuples=ledgerTuples(ledger);
 return {sql:'('+ledgerGuardSql('?')+')',params:[JSON.stringify(tuples)]};
}

// AIR-848 (ADR 0248 decision 3, E1b). The FULL captured-read-set write guard: one boolean SQL expression that is true only while EVERYTHING the resolver read for one capture is still exactly what it read, never a weaker
// predicate than `identityDigest`. It is the SQL twin of the digest: the marker (`d1`, `open`, the captured generation), the set of Films present, every redirect row of the Film keys, every Film revision, every claim row of the
// Film keys (all five columns, so a trust or conflict flip moves it), every claim row of the queried (scheme, value) pairs of ANY Film (a new competing owner), every retirement decision of the queried movie ids
// (including a restore) and the pair-veto ledger fingerprint (row count and highest `seq` per pair, so a ledger-only change invalidates it with claims, counts and revisions unchanged).
// Each row category is compared as an exact SET: the captured count equals the current count over the same keys AND every captured row exists with all its columns. Counts alone, or revisions alone, are never the guard.
// Bounded: every key list is capped by the resolver (at most IDENTITY_MAX_FILMS Films and IDENTITY_MAX_CLAIM_ROWS claim rows), every count reads at most cap + 1 rows by a seek on an existing key
// (film PK, film_redirect PK, canonical_revision PK, film_external_id PK and film_external_id_by_scheme_value, tmdb_retirement_decision_movie, film_identity_evidence_subject); nothing scans a table.
// It reads only. It does not evaluate a verdict again and it calls nothing external: a false guard means identity moved, and the writer then writes NULL (or leaves the row for the binder).
// `captureGuardPayload(capture)` is the compact JSON the guard reads (one bind, or one column of a plan); `captureGuardSql(expr)` is the expression over any SQL text yielding that JSON.
const GUARD_COUNT_CAP=IDENTITY_MAX_CLAIM_ROWS+1;
export function captureGuardPayload(capture){
 const snapshot=capture?.snapshot,keys=capture?.keys;
 if(!snapshot||!keys||!Number.isSafeInteger(capture.generation)||!Array.isArray(keys.films)||!Array.isArray(keys.pairs)||!Array.isArray(keys.movies))throw new Error('capture_invalid');
 if(!Array.isArray(keys.ledger)||!capture.ledger)throw new Error('capture_invalid');
 const bit=value=>value?1:0;
 return {
  g:capture.generation,
  fk:keys.films,f:snapshot.films,
  r:snapshot.redirects.map(row=>[row.from,row.to]),
  v:snapshot.revisions.map(row=>[row.film,row.revision]),
  o:snapshot.owned.map(row=>[row.film,row.scheme,row.value,bit(row.trusted),bit(row.conflicting)]),
  pk:keys.pairs.map(key=>JSON.parse(key)),
  c:snapshot.claimed.map(row=>[row.film,row.scheme,row.value,bit(row.trusted),bit(row.conflicting)]),
  mk:keys.movies,
  d:snapshot.decisions.map(row=>[row.seq,row.film,row.kind,row.movie,row.tv,row.supersedes]),
  l:ledgerTuples(capture.ledger),
 };
}
export function captureGuardSql(expression){
 const part=path=>"json_extract(c.j,'$."+path+"')";
 const list=path=>"(SELECT value FROM json_each("+part(path)+"))";
 const each=path=>"json_each("+part(path)+")";
 const size=path=>"json_array_length("+part(path)+")";
 // The exact-set check of one category: the number of current rows over the captured keys, read to cap + 1, equals the captured count, and every captured row exists with every column.
 const exact=(path,currentRows,rowExists)=>"(SELECT COUNT(*) FROM (SELECT 1 FROM "+currentRows+" LIMIT "+GUARD_COUNT_CAP+"))="+size(path)
  +" AND NOT EXISTS (SELECT 1 FROM "+each(path)+" x WHERE NOT EXISTS (SELECT 1 FROM "+rowExists+"))";
 const at=index=>"json_extract(x.value,'$["+index+"]')";
 const conditions=[
  "(SELECT COUNT(*) FROM film_person_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation="+part('g')+")=1",
  exact('f','film WHERE id IN '+list('fk'),"film WHERE id=x.value"),
  exact('r','film_redirect WHERE from_id IN '+list('fk'),"film_redirect WHERE from_id="+at(0)+" AND to_film_id="+at(1)),
  exact('v',"canonical_revision WHERE kind='film' AND id IN "+list('fk'),"canonical_revision WHERE kind='film' AND id="+at(0)+" AND revision="+at(1)),
  exact('o','film_external_id WHERE film_id IN '+list('fk'),"film_external_id WHERE film_id="+at(0)+" AND scheme="+at(1)+" AND value="+at(2)+" AND trusted="+at(3)+" AND conflicting="+at(4)),
  exact('c',"json_each("+part('pk')+") k INNER JOIN film_external_id e ON e.scheme=json_extract(k.value,'$[0]') AND e.value=json_extract(k.value,'$[1]')","film_external_id WHERE film_id="+at(0)+" AND scheme="+at(1)+" AND value="+at(2)+" AND trusted="+at(3)+" AND conflicting="+at(4)),
  exact('d','tmdb_retirement_decision WHERE movie_id IN '+list('mk'),"tmdb_retirement_decision WHERE seq="+at(0)+" AND film_id="+at(1)+" AND kind="+at(2)+" AND movie_id="+at(3)+" AND tv_id="+at(4)+" AND supersedes_seq IS "+at(5)),
  ledgerGuardSql(part('l')),
 ];
 return "EXISTS (SELECT 1 FROM (SELECT "+expression+" AS j) c WHERE "+conditions.join(' AND ')+")";
}
// One bind: the guard over the payload of one capture. It composes with a row write inside D1's 100-bind limit whatever the size of the read-set.
export function captureWriteGuard(capture){
 return {sql:captureGuardSql('?'),params:[JSON.stringify(captureGuardPayload(capture))]};
}

// The final identity fence (decision 4): the same statement over the same key set, after every section read. {ok:true} | {ok:false, reason}.
// It spends the reserved statement; a missing reservation or a failed read is a fence that cannot run, never a pass.
// ADR 0311: with `removal`, the same statement also answers whether the resolved Film is removed (`removed:true` on an otherwise holding fence); the digest does not read that column.
export async function fenceFilmIdentity(env,resolution,budget,{removal=false}={}){
 if(!resolution?.fence)return {ok:false,reason:'canonical_read_unavailable'};
 if(!budget.redeem(IDENTITY_FENCE_STATEMENTS))return {ok:false,reason:'canonical_read_unavailable'};
 const statement=identityFenceStatement(resolution);
 let rows;
 try{
  rows=removal
   ?await removalAware(sql=>many(database(env),sql(statement.sql+',(SELECT COUNT(*) FROM film f WHERE f.id=? AND NOT '+notRemoved('f.id')+') AS removed'),[...statement.params,resolution.filmId]))
   :await many(database(env),statement.sql,statement.params);
 }catch{return {ok:false,reason:'canonical_read_unavailable'};}
 const checked=statement.check(rows);
 return checked.ok&&removal&&Number(rows[0].removed)>0?{ok:true,removed:true}:checked;
}
// AIR-649: the same fence as one statement for a caller that sends it inside its own D1 batch: {sql, params, check(rows)}. In a batch the fence and the rows it covers are one snapshot, so the caller
// needs no separate closing read. `check` answers like fenceFilmIdentity; a resolution without a fence has no statement (null).
export function identityFenceStatement(resolution){
 if(!resolution?.fence)return null;
 const pairVeto=Array.isArray(resolution.fence.keys.ledger);
 const keys={films:new Set(resolution.fence.keys.films),pairs:new Set(resolution.fence.keys.pairs),movies:new Set(resolution.fence.keys.movies),ledger:new Set(pairVeto?resolution.fence.keys.ledger:[])};
 const [sql,params]=snapshotSpec(keys,pairVeto);
 return {sql,params,check(rows){
  let snapshot;
  try{snapshot=parseSnapshot(rows,keys,pairVeto);}catch{return {ok:false,reason:'canonical_read_unavailable'};}
  const m=snapshot.marker;
  if(snapshot.overflow||m.rows!==1||m.mode!=='d1'||m.cutover!=='open'||m.generation!==resolution.fence.generation)return {ok:false,reason:'identity_moved'};
  return identityDigest(keys,snapshot)===resolution.fence.digest?{ok:true}:{ok:false,reason:'identity_moved'};
 }};
}

// The fence of several captured resolutions (`fences`: [{keys, digest, generation}]), their re-reads sent together (readSnapshots). Each fence is checked exactly as fenceFilmIdentity checks
// one and costs the same IDENTITY_FENCE_STATEMENTS of the caller's reservation. The answer per fence, in order: {ok:true} or {ok:false, reason}.
export async function fenceFilmIdentities(env,fences,budget){
 const out=new Array(fences.length).fill(null),reading=[];
 fences.forEach((fence,index)=>{
  if(!fence?.keys)out[index]={ok:false,reason:'canonical_read_unavailable'};
  else if(!budget.redeem(IDENTITY_FENCE_STATEMENTS))out[index]={ok:false,reason:'canonical_read_unavailable'};
  else{
   const pairVeto=Array.isArray(fence.keys.ledger);
   reading.push({index,fence,pairVeto,keys:{films:new Set(fence.keys.films),pairs:new Set(fence.keys.pairs),movies:new Set(fence.keys.movies),ledger:new Set(pairVeto?fence.keys.ledger:[])}});
  }
 });
 const answers=reading.length?await readSnapshots(database(env),reading.map(item=>({keys:item.keys,ledger:item.pairVeto}))):[];
 reading.forEach((item,at)=>{
  const answer=answers[at];
  if(answer.error){out[item.index]={ok:false,reason:'canonical_read_unavailable'};return;}
  const snapshot=answer.snapshot,m=snapshot.marker;
  if(snapshot.overflow||m.rows!==1||m.mode!=='d1'||m.cutover!=='open'||m.generation!==item.fence.generation){out[item.index]={ok:false,reason:'identity_moved'};return;}
  out[item.index]=identityDigest(item.keys,snapshot)===item.fence.digest?{ok:true}:{ok:false,reason:'identity_moved'};
 });
 return out;
}

// The aggregate envelope of steps 2-3: resolve, reserve the fence, run the section readers, fence, and answer. `sections(resolution, budget)` returns an
// object of sections (step 3 supplies them; the default is none). A non-found identity returns no section. The fence runs on every found path, also when
// the section reader throws (decision 4: independent of any optional read failure); a fence that moved or could not run returns 503 with no section.
// A section reader that throws loses all its sections: the answer carries `sectionsUnavailable: {reason:'section_read_failed'}` and no section value
// (never a manufactured section). The envelope fields `contract` and `identity` cannot be overwritten by a section.
const RESERVED_FIELDS=new Set(['contract','identity','sectionsUnavailable']);
export async function readFilmAggregateIdentity(env,input,{sections=null,budgetLimit=REQUEST_STATEMENT_BUDGET}={}){
 const budget=createStatementBudget(budgetLimit);
 const identityOnly=(r)=>({http:r.http,body:{contract:FILM_AGGREGATE_CONTRACT,identity:publicIdentity(r)}});
 // The final capture is reserved from the request budget before any read.
 if(!budget.reserve(IDENTITY_FENCE_STATEMENTS))return identityOnly({verdict:'unavailable',reason:'budget_exceeded',http:503,requested:null});
 const resolution=await resolveFilmIdentity(env,input,{budget});
 if(resolution.http!==200)return identityOnly(resolution);
 let read={},sectionFailure=false;
 if(typeof sections==='function'){
  try{read=(await sections(resolution,budget))||{};}
  catch{read={};sectionFailure=true;}
 }
 const fence=await fenceFilmIdentity(env,resolution,budget,{removal:true});
 if(!fence.ok)return identityOnly({verdict:'unavailable',reason:fence.reason,http:503,requested:resolution.requested});
 // A removed Film answers like an unknown id on the aggregate and history routes (ADR 0311, decisions 4 and 7): no section leaves. No read is added for it.
 if(fence.removed)return identityOnly({verdict:'absent',reason:null,http:404,requested:resolution.requested});
 const body={contract:FILM_AGGREGATE_CONTRACT,identity:publicIdentity(resolution)};
 if(sectionFailure)body.sectionsUnavailable={reason:'section_read_failed'};
 else for(const [name,value] of Object.entries(read))if(!RESERVED_FIELDS.has(name))body[name]=value;
 return {http:200,body};
}

function publicIdentity(r){
 if(r.http!==200)return {verdict:r.verdict,reason:r.reason,requested:r.requested};
 return {verdict:r.verdict,filmId:r.filmId,requested:r.requested,redirectedFrom:r.redirectedFrom,claims:r.claims,permalink:r.permalink,token:r.token};
}
