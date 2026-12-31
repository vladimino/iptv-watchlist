// AIR-885 (ADR 0245 node P5): the computed selection planner of the relational Predictions domain, composed by src/film-prediction-runtime.js behind the `film_id` serving marker; it only READS D1 (SELECT statements
// only: no write, no memo, no queue row, no cursor row, no lease, no R2, no network, no model). Selection is computed from the authoritative facts every time; nothing about selection is persisted (INV-8).
//
// What the planner owns and what it reads from other domains (ADR 0245 decision 2 and 3; the owning domains are external gates X1 to X4 of decision 16):
//   - The Predictions-owned facts are read here with the real tables of schema 0064 / 0068 and the staged-row table of the auxiliary state, by `film.id`: the current pointer, the current version, the current fingerprint
//     generation (hash, invalidation), the stored material basis of the current version (role generated_with, else observed_baseline), the retry or hold row (ADR 0152) and the staged rows.
//   - Facts of OTHER domains arrive as typed RELATIONS, one per owning domain: a provider is `{sql, binds}` where `sql` is ONE indexed SELECT of that domain returning the documented columns. The planner embeds it as a
//     join keyed by `film_id`, so the readiness predicate and the order are computed by D1 in one statement and no collection is ever decoded in code. A provider that is not given is the honest degraded state of its
//     gate: no hot facts (nobody is Hot until X3), no membership, no watched facts (every Film is `unknown`, ranking U1), no current basis (material staleness is not selected until X2; see below).
//       admission  (required) film_id, discovered_ms, eligible (0|1: admitted, not retired, not documentary or concert, lid-only exclusion closed unless its own gate is open), model_input_ready (0|1),
//                  [input_available_ms], [eligibility_unknown], [admitted_ms]. `eligibility_unknown` is `eligible IS NULL`: the fact statement derives it from `eligible`, so the eligibility of a Film is read once
//       hot        film_id, rank (0|1|2), [expires_in_ms (rank 0 only)], available (0|1: now or today), earliest_start_ms   -- the last authoritative availability publication, 36 hours carry included (ADR 0154)
//       membership film_id                                                                                               -- a current Watchlist member
//       watched    film_id, state ('true'|'false')                                                                       -- only EXPLICIT evidence; every other Film is unknown (three values, INV-5)
//       start      film_id, earliest_start_ms                                                                            -- earliest availability of a non-Hot Film (the F1 tie-break)
//       recovery   film_id, cohort_ms, denied_version_id                                                                 -- the ACTIVE, unexpired, cohort-matching owner-confirmed intents (ADR 0165, 0197)
//       basis      film_id and the CURRENT material basis in the columns of BASIS_COLUMNS of prediction-model-input.js (basis_version included)
//       need       film_id, need_arose_ms                                                                                   -- when a REFRESH need arose: activation of the profile or contract, or the material field change time (ADR 0245 decision 3)
//     EVERY provider is one row per Film at most (the unique-per-film contract). The keyset readers (Hot, Watchlist, recovery) count the rows per Film in the statement; the Cold partitions prove it with a keyed at-most-two probe of every configured relation by `film_id` on the RETURNED rows (no catalog-wide window). A Film with two rows in any relation, also at a LIMIT boundary or across partitions, ends the traversal `unknown` (provider_not_unique), never a silent drop.
//   - The residual compatibility verdict of ADR 0035 depends on the registry and the Film's features and cannot be SQL, so it is evaluated in code on the page by the injected `verdictOf(facts)`, which returns
//     {verdict: 'compatible'|'stale'|'unknown', migration: boolean} per Film. `verdictOf` receives the FULL applicable inputs (profile hash and version, schema and prompt versions of the version AND of the current
//     generation, the bound and current fingerprint hashes, the basis facts). 'stale' is known work, 'compatible' is no work, and 'unknown' (or a missing or malformed answer, or a missing migration classification of a
//     Film that needs work) is NEVER work and never proof of absence of work: the traversal stops at that Film with the typed ending `unknown`, because the order and the migration share cannot be proved past it (ADR 0245 decision 3).
//
// Honest cost model (reported, never capped): the predicate and the order are computed by D1 over the admitted set through keyed lookups of every fact (EXPLAIN evidence in the test), so a page costs a scan of the
// admitted set and a temporary B-tree sort (this is NOT a resumable index-order walk: the order key is computed across domains), but at most `pageSize` rows are ever returned or decoded, a full manifest stops without a
// tail scan, the code retains at most the requested manifest size of held or skipped migration Films (never a whole equal group), and the traversal ends in exactly one typed state. No stop ceiling is invented here.
import {removalAware} from './film-removal-sql.js';
import {synopsisLanguageOnlyMany} from './prediction-synopsis-change.js';
export const RETRY_BUDGET=10;           // ADR 0152, unchanged: ten saved retryable attempts exclude a Film from automatic selection
export const PAGE_SIZE=100;             // an engineering page size of the keyset traversal, never a limit
export const PAGE_CEILING=2000;         // the largest page the traversal grows to (decoded rows in memory); never a stop
const FAR=9e15;                          // sorts after every real value ("Infinity" of the oracle)
export const CATEGORY_OF_TIER=Object.freeze(['hot','watchlist','not_watched','not_watched','watched']);
export const CATEGORIES=Object.freeze(['hot','watchlist','not_watched','watched']);
export const BASIS_SCALARS=Object.freeze(['year','runtime','synopsis','genres']);
export const CENSUS_SLICE=2000;          // the Films of one census statement: the sizes the sums are taken over, never a limit
export const recoverySlots=size=>Number.isInteger(size)&&size>=2?Math.max(1,Math.floor(2*size/5)):0; // floor(0.4 N) in integer arithmetic (R2)
export const migrationShare=slots=>Math.ceil(slots/2);                                              // ceil(0.5 S) (M2)

export class SelectionError extends Error{constructor(code,detail){super(code+(detail?': '+detail:''));this.name='SelectionError';this.code=code;}}
// A concrete platform constraint (for example the Worker subrequest allowance) was reached: the typed ending `resource_limited`, never a silent stop.
export class SelectionLimit extends Error{constructor(detail){super('resource_limited'+(detail?': '+detail:''));this.name='SelectionLimit';this.code='resource_limited';}}

// Three-valued watched state (decision 6, INV-5): only explicit authoritative evidence gives true or false; absence of a fact is never proof of false.
export function watchedStateOf(read){
 if(!read)return 'unknown';
 if(read.kind==='watched_fact')return 'true';
 if(read.kind==='ratings_view_row'&&read.watched===0&&read.coverage==='complete')return 'false';
 return 'unknown';
}

// Queue parity is a DIAGNOSTIC, never an oracle (ADR 0245 decision 3 and the card scope): the stored queue is the document this record retires, so a difference is reported, not judged.
export function diagnosticDifferences(manifestIds,queueIds){
 const planner=[...manifestIds],queue=[...queueIds],inQueue=new Set(queue),inPlanner=new Set(planner);
 const common=planner.filter(id=>inQueue.has(id)),commonQueue=queue.filter(id=>inPlanner.has(id));
 return {onlyPlanner:planner.filter(id=>!inQueue.has(id)),onlyQueue:queue.filter(id=>!inPlanner.has(id)),orderDiffers:JSON.stringify(common)!==JSON.stringify(commonQueue),oracle:false};
}

const relation=(name,spec,required=false)=>{
 if(spec==null){if(required)throw new SelectionError('provider_required',name);return null;}
 if(typeof spec.sql!=='string'||!/^\s*SELECT\b/i.test(spec.sql)||(spec.binds!==undefined&&!Array.isArray(spec.binds)))throw new SelectionError('provider_invalid',name);
 if(name==='basis'&&!/\bbasis_version\b/.test(spec.sql))throw new SelectionError('provider_invalid','basis needs basis_version');
 if(name==='need'&&!/\bneed_arose_ms\b/.test(spec.sql))throw new SelectionError('provider_invalid','need needs need_arose_ms');
 const walk={sql:'('+spec.sql+')',binds:spec.binds||[]};
 // `keyed` (optional): the SAME relation written for a lookup by `film_id`. A driver walks `sql`; every join and uniqueness probe reads `keyed`. Without it both are `sql`, and the statements are what they were.
 // `full` (optional): the SAME relation as ONE pass that a statement over many Films materializes once, instead of a keyed lookup per Film.
 return {...walk,keyed:spec.keyed==null?walk:relation(name,{sql:spec.keyed.sql,binds:spec.keyed.binds}),full:spec.full==null?null:{...relation(name,{sql:spec.full.sql,binds:spec.full.binds}),carriesStarts:spec.full.carriesStarts===true},
  // Census only (AIR-1295). `keys` (admission): one `film_id` per Film the relation can give, cheap to walk. `noInputClock` (admission): `input_available_ms` is NULL for every Film. `members` (hot): the Films that have a row, nothing else.
  keys:spec.keys==null?null:relation(name,{sql:spec.keys.sql,binds:spec.keys.binds}),noInputClock:spec.noInputClock===true,members:spec.members==null?null:relation(name,{sql:spec.members.sql,binds:spec.members.binds})};
};
const PM="('present','missing')";
const SYNOPSIS_DIFFERS="(ptr_state='present' AND cb_synopsis IS NOT NULL AND ((b_synopsis IS NOT NULL AND b_synopsis<>cb_synopsis) OR (gb_synopsis IS NOT NULL AND gb_synopsis<>cb_synopsis)))";
export const basisSql=({credits='raw'}={})=>{
 const parts=[...BASIS_SCALARS.map(n=>[n+'_state',n+'_digest']),['original_title_state','original_title']];
 // `s` is the stored basis (b: of the current version, gb: of the current fingerprint generation) and cb the Film's current basis. A basis_version other than 1 on either side is compared as unknown: neither same nor changed.
 // credits 'raw' (legacy): equal signatures are same, unequal are changed. credits 'holder' (canonical): equal legacy-compatible strings stay same; a signature inequality is neither same nor changed until the residual holder proof.
 const build=s=>{
  const same=(state,value)=>`(${s}.${state} IN ${PM} AND cb.${state} IN ${PM} AND ${s}.${state}=cb.${state} AND (${s}.${state}='missing' OR (${s}.${value} IS NOT NULL AND ${s}.${value}=cb.${value})))`;
  const changed=(state,value)=>`(${s}.${state} IN ${PM} AND cb.${state} IN ${PM} AND (${s}.${state}<>cb.${state} OR (${s}.${state}='present' AND ${s}.${value} IS NOT NULL AND ${s}.${value}<>cb.${value})))`;
  // A synopsis digest inequality is neither same nor changed until the residual language proof (ADR 0245 Amendment 2); a presence change stays changed.
  const scalarChanged=(state,value)=>state==='synopsis_state'?`(${s}.${state} IN ${PM} AND cb.${state} IN ${PM} AND ${s}.${state}<>cb.${state})`:changed(state,value);
  const creditsSame=same('credits_state','credits_signature');
  const creditsChanged=credits==='holder'
   ?`(${s}.credits_state IN ${PM} AND cb.credits_state IN ${PM} AND ${s}.credits_state<>cb.credits_state)`
   :changed('credits_state','credits_signature');
  const beyond=parts.filter(([st])=>st!=='synopsis_state').map(([st,v])=>same(st,v)).concat(credits==='holder'?[]:[creditsSame]).join(' AND ');
  const head=`${s}.id IS NOT NULL AND cb.film_id IS NOT NULL AND ${s}.basis_version=1 AND cb.basis_version=1`;
  return {beyondSynopsis:head+' AND '+beyond,same:head+' AND '+parts.map(([st,v])=>same(st,v)).join(' AND ')+' AND '+creditsSame,otherSame:head+' AND '+parts.map(([st,v])=>same(st,v)).join(' AND '),changed:head+' AND ('+parts.map(([st,v])=>scalarChanged(st,v)).join(' OR ')+' OR '+creditsChanged+')'};
 };
 return {version:build('b'),generation:build('gb')};
};

// Named Films go to the database in bounded sets: each id once and in order, so the joined chunks read like one statement.
const ID_CHUNK=500;
const idChunks=ids=>{const list=[...new Set(ids)].sort(),out=[];for(let at=0;at<list.length;at+=ID_CHUNK)out.push(list.slice(at,at+ID_CHUNK));return out;};

export function createSelectionPlanner(db,{providers={},verdictOf=null,now=()=>Date.now(),pageSize=PAGE_SIZE,pageCeiling=PAGE_CEILING,retryBudget=RETRY_BUDGET,censusSlice=CENSUS_SLICE,creditsCompare='raw',creditsProof=null}={}){
 if(creditsCompare!=='raw'&&creditsCompare!=='holder')throw new SelectionError('invalid_credits_compare');
 if(creditsCompare==='holder'&&typeof creditsProof!=='function')throw new SelectionError('credits_proof_required');
 if(!db||typeof db.prepare!=='function')throw new SelectionError('database_required');
 if(!Number.isInteger(censusSlice)||censusSlice<1)throw new SelectionError('invalid_census_slice');
 const P={};for(const [name,required] of [['admission',true],['hot',false],['membership',false],['watched',false],['start',false],['recovery',false],['basis',false],['need',false]])P[name]=relation(name,providers[name],required);
 // Missing-work age is the admission clock when the admission relation supplies `admitted_ms`; a labelled stand-in without that column still carries the admission time on `need_arose_ms`. Refresh age is always the typed need fact.
 // Detect the outer projection only: a nested mention inside a wrapped subquery is not a column of the joined relation.
 // The outer SELECT list ends at the first FROM at parenthesis depth 0, not at a nested EXISTS (... FROM ...).
 const outerSelectList=sql=>{
  const body=sql.startsWith('(')&&sql.endsWith(')')?sql.slice(1,-1):sql;
  const start=body.match(/^\s*SELECT\s+/i);
  if(!start)return null;
  let depth=0,quote=null;
  for(let i=start[0].length;i<body.length;i++){
   const ch=body[i];
   if(quote){if(ch===quote){if(body[i+1]===quote)i++;else quote=null;}continue;}
   if(ch==="'"||ch==='"'){quote=ch;continue;}
   if(ch==='(')depth++;
   else if(ch===')')depth--;
   else if(depth===0&&(i===0||/\s/.test(body[i-1]))&&/^FROM\b/i.test(body.slice(i)))return body.slice(start[0].length,i);
  }
  return null;
 };
 const projects=(sql,col)=>{
  const list=outerSelectList(sql);
  if(list==null)return new RegExp('\\b'+col+'\\b').test(sql);
  if(/(^|,)\s*\*\s*(,|$)/.test(list))return new RegExp('\\b'+col+'\\b').test(sql);
  return new RegExp('\\b'+col+'\\b').test(list);
 };
 const hasAdmittedMs=projects(P.admission.sql,'admitted_ms');
 const missingClock=hasAdmittedMs?'admitted_ms':'need_ms';
 const stats={statements:0,rows:0};
 const budget={statements:Infinity};

 // The one fact statement: every authoritative input of one Film as columns, plus the SQL-exact predicates and the sort key. All placeholders sit in the provider relations and in the final filter, in textual order.
 // `driver` chooses the relation the statement walks (the join order is FIXED with CROSS JOIN, so D1 starts from the small relation and probes the admitted set by `film_id`):
 //   'hot' the Hot relation (category 1), 'member' the Watchlist membership (category 2), 'recovery' the recovery intents, 'all' the admitted set (the Cold categories and the whole-catalog readers).
 // A category above the Cold ones therefore never scans the admitted set, and a manifest that those categories fill never reads it. The ranking is unchanged: the tier is the first key of the order.
 // `ids` restricts the statement to those Films (driver and every relation), so named Films cost their own rows only. They are ONE bound JSON value behind the `named_films` CTE, so the statement text does not grow with
 // their number (D1 refuses a statement over 100,000 bytes); callers pass at most `ID_CHUNK` of them. `need` joins the age relation, which only the counts use.
 // `slice` (the census, AIR-1295): the Films of one `film_id` range, `after` < id <= `upTo` (null: no upper bound). Every relation is restricted to the range, so a slice costs its own Films; the Hot Films of the
 // range are bound as one JSON value (the publication is read once per census), and no start relation is joined, which only the order reads.
 function factsCte(active,driver='all',{flat=false,driverState=null,ids=null,need=false,slice=null}={}){
  const ctxValues=[new Date(active.now).toISOString(),active.profileHash,active.fingerprintSchemaVersion,active.fingerprintPromptVersion,active.predictionPromptVersion,active.profileVersion,retryBudget];
  // `flat` (the ordered Cold partitions): the context is written as literals and the per-Film COUNT window is dropped, so SQLite flattens the whole chain into ONE walk of the driver relation in the order of the
  // statement (no co-routine, no global sort). Uniqueness is proved on the returned rows by the keyed probes of the partition statement (see `partitionSql`), never dropped.
  const literal=value=>value===null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
  const ctxNames=['now_iso','profile_hash','fp_schema','fp_prompt','pred_prompt','profile_version','budget'];
  const c=name=>flat?literal(ctxValues[ctxNames.indexOf(name)]):'c.'+name;
  const binds=flat?[]:[...ctxValues];
  // never combined with `flat` (the Cold partitions name no Films)
  const idSet=ids===null?null:'(SELECT film_id FROM named_films)';
  if(ids!==null)binds.push(JSON.stringify(ids));
  if(idSet!==null)driver='ids';
  const baseDriver=driver==='hot'?P.hot:driver==='member'?P.membership:driver==='recovery'?P.recovery:driver==='start'?P.start:driver==='watched'?P.watched:null;
  const driverSpec=driver==='ids'?{sql:'(SELECT DISTINCT film_id FROM named_films)',binds:[]}:baseDriver&&driverState!==null?{sql:`(SELECT * FROM ${baseDriver.sql} WHERE state=?)`,binds:[...baseDriver.binds,driverState]}:baseDriver;
  if(driver!=='all'&&!driverSpec)throw new SelectionError('driver_unavailable',driver);
  const head=flat?'FROM':'FROM ctx c CROSS JOIN';
  const inSlice=sql=>slice===null?sql:`(SELECT * FROM ${sql} WHERE film_id>${literal(slice.after)}${slice.upTo===null?'':' AND film_id<='+literal(slice.upTo)})`;
  const from=driverSpec?`${head} ${driverSpec.sql} dr CROSS JOIN ${P.admission.sql} a ON a.film_id=dr.film_id`:`${head} ${inSlice(P.admission.sql)} a`;
  if(driverSpec)binds.push(...driverSpec.binds);
  const basis=P.basis?basisSql({credits:creditsCompare}):null;
  // Named Films and the recovery intents are few: their lookups stay keyed. A statement over many Films reads the `full` pass once.
  const many=!flat&&driver!=='ids'&&driver!=='recovery';
  const sliced=slice!==null;
  const joins=[];const join=(spec,alias,restrict=null,full=many)=>{
   spec=(full&&spec.full)||spec.keyed||spec;
   const sql=restrict===null?inSlice(spec.sql):`(SELECT * FROM ${spec.sql} WHERE film_id IN ${restrict})`;
   joins.push(`LEFT JOIN ${sql} ${alias} ON ${alias}.film_id=a.film_id`);binds.push(...spec.binds);
  };
  // a slice has no Hot join: the rank is a membership test of the Film in the bound list, which SQLite indexes once (a join on `json_each` scans it per Film)
  if(sliced)binds.push(slice.hot);
  binds.push(...P.admission.binds);
  // a Hot-driven statement reuses the driver's row as the Hot fact
  const hotFromDriver=driver==='hot';
  if(!sliced&&!hotFromDriver)join(P.hot||{sql:'(SELECT NULL AS film_id,NULL AS rank,NULL AS expires_in_ms,NULL AS available,NULL AS earliest_start_ms WHERE 0)',binds:[]},'h',idSet);
  const h=hotFromDriver?'dr':'h';
  join(P.membership||{sql:'(SELECT NULL AS film_id WHERE 0)',binds:[]},'m',idSet);
  join(P.watched||{sql:"(SELECT NULL AS film_id,NULL AS state WHERE 0)",binds:[]},'w',idSet);
  // a start-driven statement reuses the driver's own row as the start fact (no second join of the same relation): its raw leading key is the order key of the known-start partition
  const startFromDriver=driver==='start';
  // one pass of the publication serves Hot and start together
  const startFromHot=many&&!sliced&&!hotFromDriver&&!startFromDriver&&P.start!==null&&P.hot?.full?.carriesStarts===true;
  // a Hot-driven statement keeps tier 0 only, where the order reads the Hot row's start: no start relation
  if(sliced)join({sql:'(SELECT NULL AS film_id,NULL AS earliest_start_ms WHERE 0)',binds:[]},'st');
  else if(!startFromDriver&&!startFromHot)join(hotFromDriver?{sql:'(SELECT NULL AS film_id,NULL AS earliest_start_ms WHERE 0)',binds:[]}:P.start||{sql:'(SELECT NULL AS film_id,NULL AS earliest_start_ms WHERE 0)',binds:[]},'st',idSet);
  join(P.recovery||{sql:'(SELECT NULL AS film_id,NULL AS cohort_ms,NULL AS denied_version_id WHERE 0)',binds:[]},'rc',idSet);
  join((need&&P.need)||{sql:'(SELECT NULL AS film_id,NULL AS need_arose_ms WHERE 0)',binds:[]},'nd',idSet);
  // the stored basis is compared only with a present pointer; the holder mode also asks the current credits of Films without a prediction, so it reads the whole relation
  if(P.basis)join(P.basis,'cb',idSet,many&&creditsCompare==='raw');
  const text=`WITH ${flat?'':'ctx(now_iso,profile_hash,fp_schema,fp_prompt,pred_prompt,profile_version,budget) AS (VALUES (?,?,?,?,?,?,?)),\n'}${ids===null?'':'named_films(film_id) AS (SELECT value FROM json_each(?)),\n'}f AS (SELECT a.film_id AS film_id,a.discovered_ms AS discovered_ms,a.eligible AS eligible,a.model_input_ready AS model_input_ready,${/input_available_ms/.test(P.admission.sql)?'a.input_available_ms':'NULL'} AS input_available_ms,${hasAdmittedMs?'a.admitted_ms':'NULL'} AS admitted_ms,
  ${flat?'1':'COUNT(*) OVER (PARTITION BY a.film_id)'} AS rows_per_film,
  p.state AS ptr_state,p.version_id AS version_id,p.current_fingerprint_generation_id AS gen_id,g.film_id AS gen_film,g.fingerprint_hash AS cur_hash,g.invalidated_at AS cur_inv,
  g.schema_version AS g_schema,g.prompt_version AS g_prompt,g.prompt_version_source AS g_prompt_source,
  v.bound_fingerprint_hash AS bound_hash,v.profile_hash AS v_profile,v.profile_version AS v_profile_version,v.bound_fingerprint_schema_version AS v_schema,v.prediction_prompt_version AS v_prompt,
  t.attempts AS attempts,t.retry_at AS retry_at,CASE WHEN t.retry_at IS NOT NULL THEN CAST(strftime('%s',t.retry_at) AS INTEGER)*1000 END AS backoff_end_ms,
  CASE WHEN t.attempts>=${c('budget')} THEN 1 ELSE 0 END AS exhausted,
  CASE WHEN t.retry_at IS NOT NULL AND t.retry_at>${c('now_iso')} THEN 1 ELSE 0 END AS backoff,
  CASE WHEN EXISTS (SELECT 1 FROM prediction_batch_stage s WHERE s.film_id=a.film_id) THEN 1 ELSE 0 END AS staged,
  ${sliced?'CASE WHEN a.film_id IN (SELECT value FROM json_each(?)) THEN 0 END AS h_rank,NULL AS h_expires,NULL AS h_available,NULL AS h_start':`${h}.rank AS h_rank,${h}.expires_in_ms AS h_expires,${h}.available AS h_available,${h}.earliest_start_ms AS h_start`},
  CASE WHEN m.film_id IS NOT NULL THEN 1 ELSE 0 END AS member,w.state AS w_state,${startFromDriver?'dr':startFromHot?'h':'st'}.earliest_start_ms AS s_start,${startFromDriver?'dr.earliest_start_ms':'NULL'} AS drv_start,nd.need_arose_ms AS need_ms,
  rc.cohort_ms AS cohort_ms,${basis?`CASE WHEN (${basis.version.same}) AND (${basis.generation.same}) THEN 0 ELSE 1 END`:'1'} AS basis_possibly,${basis?`CASE WHEN (${basis.version.changed}) OR (${basis.generation.changed}) THEN 1 ELSE 0 END`:'0'} AS basis_changed,${basis?`CASE WHEN (${basis.version.otherSame}) AND (${basis.generation.otherSame}) THEN 0 ELSE 1 END`:'1'} AS basis_other_possibly,${basis?`CASE WHEN (${basis.version.beyondSynopsis}) AND (${basis.generation.beyondSynopsis}) THEN 0 ELSE 1 END`:'1'} AS basis_beyond_synopsis,
  b.id AS b_id,b.credits_state AS b_credits_state,b.credits_signature AS b_credits_sig,gb.id AS gb_id,gb.credits_state AS gb_credits_state,gb.credits_signature AS gb_credits_sig,${basis?'cb.credits_state':'NULL'} AS cb_credits_state,${basis?'cb.credits_signature':'NULL'} AS cb_credits_sig,CASE WHEN b.basis_version=1 THEN b.synopsis_digest END AS b_synopsis,CASE WHEN gb.basis_version=1 THEN gb.synopsis_digest END AS gb_synopsis,${basis?'CASE WHEN cb.basis_version=1 THEN cb.synopsis_digest END':'NULL'} AS cb_synopsis,
  CASE WHEN rc.film_id IS NOT NULL AND p.state='present' AND rc.denied_version_id=p.version_id THEN 1 ELSE 0 END AS recovery_denied
 ${from}
 LEFT JOIN film_prediction_pointer p ON p.film_id=a.film_id
 LEFT JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id
 LEFT JOIN film_prediction_fingerprint_generation g ON g.film_id=p.film_id AND g.generation_event_id=p.current_fingerprint_generation_id
 LEFT JOIN film_prediction_retry t ON t.film_id=a.film_id
 LEFT JOIN film_prediction_basis b ON b.id=(SELECT b2.id FROM film_prediction_basis b2 WHERE b2.film_id=p.film_id AND b2.version_id=p.version_id ORDER BY CASE b2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)
 LEFT JOIN film_prediction_basis gb ON gb.id=(SELECT gb2.id FROM film_prediction_basis gb2 WHERE gb2.film_id=p.film_id AND gb2.generation_event_id=p.current_fingerprint_generation_id ORDER BY CASE gb2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)
 ${joins.join('\n ')}),
k AS (SELECT f.*,
  ${/eligibility_unknown/.test(P.admission.sql)?'CASE WHEN eligible IS NULL THEN 1 ELSE 0 END':'0'} AS eligibility_unknown,
  CASE WHEN ptr_state='present' THEN 1 ELSE 0 END AS has_pred,
  CASE WHEN h_rank IN (0,1,2) THEN 0 WHEN member=1 THEN 1 WHEN w_state='false' THEN 2 WHEN w_state='true' THEN 4 ELSE 3 END AS tier,
  CASE WHEN eligible=1 AND model_input_ready=1 AND exhausted=0 AND backoff=0 AND staged=0 THEN 1 ELSE 0 END AS ready,
  CASE WHEN ptr_state='present' AND (gen_film IS NULL OR cur_inv IS NOT NULL OR bound_hash<>cur_hash OR basis_changed=1 OR recovery_denied=1) THEN 1 ELSE 0 END AS refresh_proven,
  -- the ACTIVE tuple has independent axes (ADR 0035 sections 1, 3 to 5: the target carries fingerprintSchemaVersion, fingerprintPromptVersion and predictionPromptVersion apart); an unknown active profile version is conservative (possibly)
  CASE WHEN ptr_state='present' AND (v_profile<>${c('profile_hash')} OR ${c('profile_version')} IS NULL OR v_profile_version<>${c('profile_version')} OR v_schema<>${c('fp_schema')} OR g_schema<>${c('fp_schema')} OR g_prompt<>${c('fp_prompt')} OR v_prompt<>${c('pred_prompt')}) THEN 1 ELSE 0 END AS profile_differs
 FROM f${flat?'':' CROSS JOIN ctx c'}),
r AS (SELECT k.*,
  CASE WHEN tier=0 THEN h_rank ELSE 0 END AS k2,
  CASE WHEN tier=0 AND h_rank=0 THEN COALESCE(h_expires,${FAR}) ELSE 0 END AS k3,
  CASE WHEN tier=0 THEN (CASE WHEN h_available=1 THEN 0 ELSE 1 END) ELSE 0 END AS k4,
  has_pred AS k5,
  COALESCE(CASE WHEN tier=0 THEN h_start ELSE s_start END,${FAR}) AS k6,
  -discovered_ms AS k7,
  CASE WHEN ptr_state IS NULL OR ptr_state='conflict' OR gen_film IS NULL OR cur_inv IS NOT NULL OR bound_hash<>cur_hash OR profile_differs=1 OR basis_possibly=1 OR recovery_denied=1 THEN 1 ELSE 0 END AS possibly
 FROM k)`;
  return {text,binds};
 }
 const COLS='film_id,rows_per_film,drv_start,tier,k2,k3,k4,k5,k6,k7,ready,possibly,recovery_denied,refresh_proven,profile_differs,basis_possibly,basis_changed,basis_other_possibly,ptr_state,version_id,gen_id,gen_film,has_pred,exhausted,backoff,staged,eligible,eligibility_unknown,model_input_ready,member,w_state,cohort_ms,discovered_ms,input_available_ms,need_ms,backoff_end_ms,retry_at,attempts,cur_hash,bound_hash,cur_inv,v_profile,v_profile_version,v_schema,v_prompt,g_schema,g_prompt,g_prompt_source,b_id,b_credits_state,b_credits_sig,gb_id,gb_credits_state,gb_credits_sig,cb_credits_state,cb_credits_sig,basis_beyond_synopsis,b_synopsis,gb_synopsis,cb_synopsis';
 const KEY='tier,k2,k3,k4,k5,k6,k7,film_id';
 const keyOf=row=>[row.tier,row.k2,row.k3,row.k4,row.k5,row.k6,row.k7,row.film_id];

 // A read counts only when D1 reports a complete, successful result: a missing, malformed or unsuccessful result is NOT an empty page (it would end the traversal as "exhausted"), it is the typed ending `unknown`.
 async function run(text,binds){
  if(stats.statements>=budget.statements)throw new SelectionLimit('statement allowance of '+budget.statements+' reached');
  stats.statements++;
  const result=await removalAware(sql=>db.prepare(sql(text)).bind(...binds).all());
  if(!result||result.success===false||!Array.isArray(result.results))throw new SelectionError('read_incomplete','the D1 result is missing, malformed or unsuccessful');
  if(Number.isFinite(result.meta?.rows_read))stats.read=(stats.read||0)+result.meta.rows_read;else stats.unmetered=(stats.unmetered||0)+1;
  stats.ms=(stats.ms||0)+(Number(result.meta?.duration)||0);
  stats.rows+=result.results.length;return result.results;
 }
 // The unique-per-film contract of every provider relation: a Film with several rows would be emitted twice (or ranked by an arbitrary one of them), so it ends the traversal instead of being dropped silently.
 const uniqueOf=rows=>{for(const row of rows)if(row.rows_per_film!==1)throw new SelectionError('provider_not_unique',row.film_id+' has '+row.rows_per_film+' rows');return rows;};
 // Canonical residual: SQL holder mode leaves a present/present signature inequality neither same nor changed. The injected proof decides each persisted owner. Unknown stays a candidate and is never proven refresh.
 // Synopsis residual (both modes): a differing digest is a change unless it is proven language-only; then that fact alone no longer keeps the Film a candidate.
 const synopsisPairs=row=>['b','gb'].filter(prefix=>row[prefix+'_synopsis']!=null&&row.cb_synopsis!=null&&row[prefix+'_synopsis']!==row.cb_synopsis);
 async function applyResidualProofs(rows){
  if(!rows.length||!P.basis)return rows;
  const items=[];
  for(const row of rows)if(row.ptr_state==='present')for(const prefix of synopsisPairs(row))items.push({row,filmId:row.film_id,storedDigest:row[prefix+'_synopsis'],currentDigest:row.cb_synopsis});
  // counted and budgeted like every planner read
  const excused=items.length?await synopsisLanguageOnlyMany(run,items):[];
  const material=new Set(items.filter((item,at)=>!excused[at]).map(item=>item.row));
  for(const {row} of items)if(material.has(row))row.basis_changed=1;else row.synopsis_cleared=true;
  return applyCreditsProof(rows);
 }
 // Folds the two residuals into the row facts.
 const settle=(row,creditsChanged,creditsOpen)=>{
  if(creditsChanged)row.basis_changed=1;
  if(creditsOpen&&!creditsChanged)row.basis_possibly=1;
  // A same proof clears only its own candidate bit. Another unknown or unequal stored fact stays neither fresh nor stale.
  if(!creditsChanged&&!creditsOpen&&(creditsCompare==='holder'||row.synopsis_cleared))row.basis_possibly=row.basis_changed===1||otherDiffers(row)?1:0;
  row.refresh_proven=row.ptr_state==='present'&&(row.gen_film==null||row.cur_inv!=null||row.bound_hash!==row.cur_hash||row.basis_changed===1||row.recovery_denied===1)?1:0;
  row.possibly=(row.ptr_state==null||row.ptr_state==='conflict'||row.gen_film==null||row.cur_inv!=null||row.bound_hash!==row.cur_hash||row.profile_differs===1||row.basis_possibly===1||row.recovery_denied===1)?1:0;
 };
 // Whether a stored fact other than a cleared synopsis or the credits proof is still not proven the same.
 const otherDiffers=row=>row.synopsis_cleared?row.basis_beyond_synopsis===1:row.basis_other_possibly===1;
 async function applyCreditsProof(rows){
  const proven=state=>state==='present'||state==='missing';
  for(const row of rows){
   if(row.ptr_state!=='present')continue;
   let creditsChanged=false,creditsOpen=false;
   if(creditsCompare!=='holder'){
    // raw credits are decided in SQL; only a cleared synopsis needs folding, and an unrecorded owner or unequal credits stays a candidate
    if(row.synopsis_cleared)settle(row,false,['b','gb'].some(prefix=>row[prefix+'_id']==null||row[prefix+'_credits_state']!==row.cb_credits_state||row[prefix+'_credits_sig']!==row.cb_credits_sig));
    else if(synopsisPairs(row).length)settle(row,false,false);
    continue;
   }
   for(const prefix of ['b','gb']){
    if(row[prefix+'_id']==null){creditsOpen=true;continue;}
    const state=row[prefix+'_credits_state'],sig=row[prefix+'_credits_sig'],curState=row.cb_credits_state,curSig=row.cb_credits_sig;
    if(!proven(state)||!proven(curState)){creditsOpen=true;continue;}
    if(state===curState&&(state==='missing'||sig===curSig))continue;
    if(state!==curState){creditsChanged=true;continue;}
    const proof=await creditsProof(row.film_id,{state,signature:sig});
    if(proof&&proof.status==='changed')creditsChanged=true;
    else if(!proof||proof.status!=='same')creditsOpen=true;
   }
   settle(row,creditsChanged,creditsOpen);
  }
  return rows;
 }
 // The active tuple of the target (ADR 0035): the profile hash and version, the fingerprint schema and prompt versions and the prediction prompt version are INDEPENDENT axes and every one is required.
 // `profileVersion: null` is the explicit unknown: every current prediction then stays a candidate (never silently fresh). A missing axis is an invalid context, never ignored.
 const activeOf=ctx=>{
  const at=ctx?.now!==undefined?ctx.now:now();
  if(!Number.isFinite(at)||typeof ctx?.profileHash!=='string'||!Number.isInteger(ctx.fingerprintSchemaVersion)||!Number.isInteger(ctx.fingerprintPromptVersion)||!Number.isInteger(ctx.predictionPromptVersion))throw new SelectionError('invalid_context','now, profileHash, fingerprintSchemaVersion, fingerprintPromptVersion and predictionPromptVersion are required');
  if(!('profileVersion' in ctx)||(ctx.profileVersion!==null&&!Number.isInteger(ctx.profileVersion)))throw new SelectionError('invalid_context','profileVersion is an integer, or null for unknown');
  return {now:at,profileHash:ctx.profileHash,profileVersion:ctx.profileVersion,fingerprintSchemaVersion:ctx.fingerprintSchemaVersion,fingerprintPromptVersion:ctx.fingerprintPromptVersion,predictionPromptVersion:ctx.predictionPromptVersion};
 };
 // The residual verdict receives every applicable input of ADR 0035, not only a boolean: the stored profile and prompt versions, the bound and the current generation's schema and prompt, the hashes and the basis facts.
 const factsOfRow=(row,active)=>({filmId:row.film_id,target:{profileHash:active.profileHash,profileVersion:active.profileVersion,fingerprintSchemaVersion:active.fingerprintSchemaVersion,fingerprintPromptVersion:active.fingerprintPromptVersion,predictionPromptVersion:active.predictionPromptVersion},
  differs:{profileHash:row.v_profile!==active.profileHash,profileVersion:active.profileVersion===null||row.v_profile_version!==active.profileVersion,fingerprintSchema:row.v_schema!==active.fingerprintSchemaVersion||(row.g_schema!=null&&row.g_schema!==active.fingerprintSchemaVersion),fingerprintPrompt:row.g_prompt!=null&&row.g_prompt!==active.fingerprintPromptVersion,predictionPrompt:row.v_prompt!==active.predictionPromptVersion},
versionId:row.version_id,generationId:row.gen_id,pointerState:row.ptr_state,profileDiffers:row.profile_differs===1,refreshProven:row.refresh_proven===1,
  version:{profileHash:row.v_profile,profileVersion:row.v_profile_version,schemaVersion:row.v_schema,promptVersion:row.v_prompt,boundFingerprintHash:row.bound_hash},
  generation:{fingerprintHash:row.cur_hash,schemaVersion:row.g_schema,promptVersion:row.g_prompt,promptVersionSource:row.g_prompt_source,invalidated:row.cur_inv!=null},
  basis:{changed:row.basis_changed===1,notProvenSame:row.basis_possibly===1}});
 const needsVerdict=row=>row.ptr_state!=='present'||row.refresh_proven===1||row.profile_differs===1;
 async function verdictsOf(rows,active){
  const needed=rows.filter(needsVerdict);
  if(!needed.length||!verdictOf)return new Map();
  const answer=await verdictOf(needed.map(row=>factsOfRow(row,active)));
  return answer instanceof Map?answer:answer&&typeof answer==='object'?new Map(Object.entries(answer)):new Map();
 }
 // The work class and the migration class of one Film, with `unknown` as a separate typed state (never "refresh", never "non-migration"):
 //   no current pointer or a conflict pointer: missing work (the same accepted-order oracle carries the migration class of such a Film too);
 //   EVERY work candidate needs its migration class from the residual (`verdictOf`): a missing, malformed or absent answer is `unknown`, never silently "non-migration" (it would bypass the M2 share);
 //   a proven independent refresh reason (invalid or missing generation, hash mismatch, changed basis, recovery denial) stays refresh whatever the verdict says, but its migration class must be stated;
 //   a profile, schema or prompt difference alone is decided by the verdict: compatible = no work, stale = refresh, unknown or missing = unknown;
 //   a Film that stays a candidate only through an unproven or unknown basis is not work (B1: an unknown legacy basis is neither fresh-by-claim nor stale by that fact).
 function classifyRow(row,verdict){
  const state=verdict&&['compatible','stale','unknown'].includes(verdict.verdict)?verdict.verdict:null;
  const migrationKnown=typeof verdict?.migration==='boolean';
  if(row.ptr_state!=='present')return migrationKnown?{work:'missing',migration:verdict.migration,unknown:null}:{work:'missing',migration:null,unknown:'migration_unclassified'};
  if(row.refresh_proven===1||(row.profile_differs===1&&state==='stale'))return migrationKnown?{work:'refresh',migration:verdict.migration,unknown:null}:{work:'refresh',migration:null,unknown:'migration_unclassified'};
  if(row.profile_differs===1){
   if(state==='compatible')return {work:null,migration:false,unknown:null};
   return {work:null,migration:null,unknown:state==='unknown'?'verdict_unknown':'verdict_unavailable'};
  }
  return {work:null,migration:false,unknown:null};
 }

 // ---- the keyset page: one statement, bounded rows -------------------------------------------------------------------------------------------------------------------------------------------------
 // kind 'ordinary': ready, possibly needs work, not recovery-denied (the anti-join of decision 6), ordered by the common key. kind 'recovery': ready and denied, ordered by (cohort, common key).
 const SEGMENTS={
  hot:{driver:'hot',filter:'tier=0'},member:{driver:'member',filter:'tier=1'},members:{driver:'member',filter:'member=1'},all:{driver:'all',filter:'1=1'},
  recovery:{driver:'recovery',filter:'1=1'},memberRecovery:{driver:'recovery',filter:'member=1'},recoveryAll:{driver:'all',filter:'1=1'},
 };
 async function page(active,kind,after,limit,segment=null){
  const recovery=kind==='recovery';
  const seg=segment||(recovery?SEGMENTS.recoveryAll:SEGMENTS.all);
  const {text,binds}=factsCte(active,seg.driver);
  const keyColumns=recovery?'cohort_ms,'+KEY:KEY,tuple=after||[];
  const where=(recovery?'ready=1 AND recovery_denied=1':'ready=1 AND possibly=1 AND recovery_denied=0')+` AND ${seg.filter}`+(after?` AND (${keyColumns})>(${tuple.map(()=>'?').join(',')})`:'');
  return applyResidualProofs(uniqueOf(await run(`${text}\nSELECT ${COLS} FROM r WHERE ${where} ORDER BY ${keyColumns} LIMIT ?`,[...binds,...tuple,limit])));
 }
 const cursorOf=(row,kind)=>kind==='recovery'?[row.cohort_ms,...keyOf(row)]:keyOf(row);

 // The ranked stream of one kind: the exact order of the accepted text. D1 orders by the common key; inside a group of equal (tier, hot keys, has_pred) the F1 rule "non-migration before migration" is applied by
 // holding the migration Films of the group and releasing them when the group ends. A group boundary is seen in the key itself. The held Films are bounded by `retain` (the requested manifest size: a consumer never
 // takes more than that, so a later held Film can never be needed) and a Film dropped for that reason is counted, never hidden. The migration class of a Film is a residual verdict, so a group of migration-only Films
 // is read to its end to prove that no non-migration Film of the group is behind them: that database work is reported in the counters (pages, examined, peakHeld), not capped.
 // A Film whose verdict or migration class cannot be proved is yielded as `unknown` and the stream ends: nothing behind it can be ranked.
 // The Cold categories are walked as ORDERED PARTITIONS, lazily and in lexicographic order (tier 2, 3, 4; then pointer absent before present; then known earliest start before no start), never fanned out: a later partition is read only
 // when the earlier ones are exhausted. Each partition is one flat statement generated from the same predicate text as every other statement (`factsCte` with `flat`), driven by the relation that makes its order an index walk:
 // known start by the start relation, tiers 2 and 4 by the watched-state relation of their state, tier 3 (no watched fact) by the admission order `discovered DESC, film_id`. The held migration group is keyed WITHOUT the start (F1),
 // so it spans the known-start and no-start partitions of one (tier, pointer presence). A partition whose driver relation is not configured is empty by definition and costs no statement.
 const coldPartitions=()=>{
  const out=[];
  for(const tier of [2,3,4])for(const pointer of [0,1])for(const known of [true,false]){
   if(known&&!P.start)continue;
   if(tier!==3&&!P.watched)continue;
   // tiers 2 and 4 start from the sparse watched-state relation (known start or not); tier 3 has no watched fact, so it walks the start index (known) or the admission order (no start)
   out.push({tier,pointer,known,driver:tier===3?(known?'start':'all'):'watched',driverState:tier===3?null:tier===2?'false':'true'});
  }
  return out;
 };
 // The statement of one partition. The inner SELECT is the ordered walk: the known-start partition is ordered by the DRIVER's own raw start (`drv_start`, not a COALESCE over a separately joined copy), so an index on the start
 // relation gives the leading key and SQLite sorts only the equal-start tail (`USE TEMP B-TREE FOR LAST n TERMS OF ORDER BY`). The outer SELECT adds the one-row-per-Film proof for the rows that are actually returned: a keyed
 // at-most-two probe of every configured provider relation by `film_id` (never a catalog-wide COUNT window), so a duplicate at the LIMIT boundary is seen on the returned row itself. The outer LIMIT keeps SQLite from
 // flattening the probes into the sorted inner walk.
 const COLS_OUT=COLS.replace('rows_per_film,','');
 // Every row of a partition passed `ready=1`, so these three are constants. A flat statement is compiled as one SELECT, where every mention of `eligible` is one more copy of the whole admission expression (AIR-891).
 const COLS_WALK=COLS_OUT.replace(',ready,',',1 AS ready,').replace(',eligible,eligibility_unknown,',',1 AS eligible,0 AS eligibility_unknown,');
 const partitionSql=(active,part,after,limit,seek=null)=>{
  const {text,binds}=factsCte(active,part.driver,{flat:true,driverState:part.driverState});
  // the leading key of a known-start partition: the start-driven walk orders by the driver's raw start (an index range), a watched-driven one by the computed start (it sorts its tier anyway)
  const startKey=part.driver==='start'?'drv_start':'k6';
  const where=`ready=1 AND possibly=1 AND recovery_denied=0 AND tier=${part.tier} AND k5=${part.pointer} AND ${part.known?startKey+'<'+FAR:'k6='+FAR}`;
  let order=part.known?`${startKey},discovered_ms DESC,film_id`:'discovered_ms DESC,film_id';
  let resume='',resumeBinds=[];
  if(after){
   const tail='(discovered_ms<? OR (discovered_ms=? AND film_id>?))';
   if(part.known){resume=` AND (${startKey}>? OR (${startKey}=? AND ${tail}))`;resumeBinds=[after[0],after[0],after[1],after[1],after[2]];}
   // No-start partition (the admission order walk): the continuation is TWO bounded seeks, never the disjunction. `discovered_ms<? OR (discovered_ms=? AND film_id>?)` uses only its range half of an
   // index on the order key and reads the equal-key rows from the start of their class, so a page inside a tie group or the zero class grows with the class (AIR-896, tests/film-prediction-x1-ordered-provider-scale.mjs).
   // 'same' is the tail of the cursor's own key by film.id (`key=? AND id>?`, one index range, equal keys already in id order); 'older' is the strict range below it. Together they are the same rows in the same order.
   else if(seek==='same'){resume=' AND discovered_ms=? AND film_id>?';resumeBinds=[after[0],after[1]];order='film_id';}
   else if(seek==='older'){resume=' AND discovered_ms<?';resumeBinds=[after[0]];}
   else{resume=` AND ${tail}`;resumeBinds=[after[0],after[0],after[1]];}
  }
  // Watchlist membership is not probed: any membership row makes the Film tier 1, so a Film of a Cold partition has none (Hot is probed: only ranks 0 and 1 make a Film tier 0)
  const specs=[P.admission,P.hot,P.watched,P.start,P.recovery,P.need,P.basis].filter(Boolean).map(spec=>spec.keyed);
  const probes=specs.map(spec=>`(SELECT COUNT(*) FROM (SELECT 1 FROM ${spec.sql} x WHERE x.film_id=i.film_id LIMIT 2))`);
  const probeBinds=specs.flatMap(spec=>spec.binds);
  return {text:`${text}\nSELECT ${COLS_OUT},MAX(0,${probes.join(',')}) AS rows_per_film FROM (SELECT ${COLS_WALK} FROM r WHERE ${where}${resume} ORDER BY ${order} LIMIT ?) i ORDER BY ${order} LIMIT -1`,binds:[...binds,...probeBinds,...resumeBinds,limit]};
 };
 // A partition driven by the watched-state relation is the cheapest walk while it is SPARSE (one scan of the proven rows, sorted by discovery). That relation has no discovery order, so every read of it scans and sorts the
 // whole tier: after `DRIVER_READS` full pages the tier is evidently not sparse, and the partition continues as the admission-order seek with the keyed state predicate (the same index walk as the no-watched-fact tier, resuming
 // at the keyset position; for a known start, the walk of the start index), so a dense tier is never scanned and sorted once per page. The switch changes the access path only; the order, the predicates and the continuation tuple are identical.
 const DRIVER_READS=2;
 const partitionFetch=(active,part)=>{
  let driverFull=0;
  return async(after,limit)=>{
   const seek=part.driver==='watched'&&driverFull>=DRIVER_READS;
   const active_=seek?{...part,driver:part.known?'start':'all',driverState:null}:part;
   const read=async(kind,n)=>{
    const {text,binds}=partitionSql(active,active_,after,n,kind);
    const got=await applyResidualProofs(uniqueOf(await run(text,binds)));
    for(const row of got)if(!row||typeof row.film_id!=='string')throw new SelectionError('provider_not_unique',String(row?.film_id));
    return got;
   };
   let rows;
   // The admission-order walk (no start, driven by the admission relation) continues a cursor with two bounded seeks (the cursor's own key by id, then strictly older keys); no key sorts below the zero class, so a cursor
   // in it has no older half. Every other partition keeps its single statement (a watched-driven sparse tier is scanned and sorted anyway; the known-start walk is the start relation's order, not this contract).
   if(after&&!active_.known&&active_.driver==='all'){
    rows=await read('same',limit);
    if(rows.length<limit&&after[0]>0)rows=[...rows,...await read('older',limit-rows.length)];
   }else rows=await read(null,limit);
   if(part.driver==='watched'&&!seek&&rows.length===limit)driverFull++;
   return rows;
  };
 };
 const partitionCursor=part=>row=>part.known?[row.k6,row.discovered_ms,row.film_id]:[row.discovered_ms,row.film_id];
 async function* stream(active,kind,counters,retain,only){
  // the units of one stream, in strict category order; a unit whose driver provider is not configured is empty by definition and costs no statement
  const keyset=segment=>({read:(after,limit)=>page(active,kind,after,limit,segment),cursor:row=>cursorOf(row,kind)});
  // `only:'watchlist'`: current members alone, Hot ones first by the common key; without a membership relation nothing is selected
  const units=only==='watchlist'?(!P.membership||kind==='recovery'&&!P.recovery?[]:[keyset(kind==='recovery'?SEGMENTS.memberRecovery:SEGMENTS.members)])
   :kind==='recovery'?(P.recovery?[keyset(SEGMENTS.recovery)]:[]):[...(P.hot?[keyset(SEGMENTS.hot)]:[]),...(P.membership?[keyset(SEGMENTS.member)]:[]),...coldPartitions().map(part=>({read:partitionFetch(active,part),cursor:partitionCursor(part)}))];
  const groupOf=row=>JSON.stringify([kind==='recovery'?row.cohort_ms:null,row.tier,row.k2,row.k3,row.k4,row.k5]);
  let group=null,held=[];
  const release=function*(){for(const item of held)yield item;held=[];};
  for(const unit of units){
   let after=null,limit=pageSize;
   for(;;){
    const rows=await unit.read(after,limit);
    counters.pages++;
    const pageRows=rows.length;
    const verdicts=await verdictsOf(rows,active);
    const entries=rows.map(row=>({row,c:classifyRow(row,verdicts.get(row.film_id))}));
    for(const {row,c} of entries){
     counters.examined++;
     // recovery rows are refresh work by construction (a denied current version); their migration class orders the recovery group exactly as it orders the ordinary one
     if(c.unknown){counters.unknown++;yield {row,work:null,migration:null,unknown:c.unknown};return;}
     if(c.work===null){
     // Holder mode: an unproven stored or current basis stays a candidate and is not work (B1). Skipping it must not later look like a proven empty frontier.
     if(creditsCompare==='holder'&&row.possibly===1&&row.basis_possibly===1&&!counters.candidateUnknown.includes(row.film_id))counters.candidateUnknown.push(row.film_id);
     counters.rejected++;continue;
    }
     const work=c.work,migration=c.migration;
     const key=groupOf(row);
     if(group!==null&&key!==group)yield* release();
     group=key;
     const item={row,work,migration};
     if(!migration)yield item;
     else if(held.length<retain){held.push(item);if(held.length>counters.peakHeld)counters.peakHeld=held.length;}
     else counters.heldDropped++;
    }
    if(pageRows<limit)break;
    after=unit.cursor(entries[entries.length-1].row);
    // a page that did not finish the segment means the traversal needs more of it (rejected predecessors, an equal group): the next page is larger, so the scans of the driver grow with the logarithm of the
    // distance and not linearly. The growth is bounded by `pageCeiling`, an engineering bound of the decoded rows in memory (never a stop: the traversal continues at that size).
    limit=Math.min(limit*2,Math.max(pageCeiling,pageSize));
   }
   // the held migration group is NOT released at the end of a unit: the group key excludes the start, so the known-start and the no-start partitions of one (tier, pointer presence) are ONE group (F1); a row of a later
   // group releases it, and the end of the stream does
  }
  yield* release();
  counters.frontierEmpty=true;
 }
 const newCounters=()=>({pages:0,examined:0,rejected:0,unknown:0,peakHeld:0,heldDropped:0,frontierEmpty:false,candidateUnknown:[]});

 // ---- composition (decision 6, R2 and M2) -----------------------------------------------------------------------------------------------------------------------------------------------------------
 async function select({size,context,budget:allowance={},only=null}={}){
  if(only!==null&&only!=='watchlist')throw new SelectionError('invalid_scope');
  const active=activeOf(context);
  if(!Number.isInteger(size)||size<1)throw new SelectionError('invalid_size');
  stats.statements=0;stats.rows=0;budget.statements=Number.isInteger(allowance.statements)?allowance.statements:Infinity;
  const recoveryCounters=newCounters(),ordinaryCounters=newCounters();
  const takenRecovery=[],takenOrdinary=[],skipped=[],unknownFilms=[];
  let skippedDropped=0;
  // a Film appears at most once in a manifest (decision 6, rule 4): a repeat from a key or category that moved between pages is an inconsistent read, not something to drop and call exhausted
  const claimed=new Set();
  const claim=id=>{if(claimed.has(id))throw new SelectionError('inconsistent_read',id+' appeared twice in one traversal');claimed.add(id);};
  const recoveryStream=stream(active,'recovery',recoveryCounters,size,only);
  // an unprovable migration class inside the recovery order ends the traversal unknown, exactly as in the ordinary order
  const recoveryNext=async()=>{
   const next=await recoveryStream.next();
   if(!next.done&&next.value.unknown){unknownFilms.push(next.value.row.film_id);throw new SelectionError(next.value.unknown,next.value.row.film_id);}
   return next;
  };
  let limited=null;
  const guard=error=>error instanceof SelectionLimit?'resource_limited':'unknown';
  const reasons=[];
  try{
   // 1. protected recovery: up to R slots in recovery order. Unused protected slots return to ordinary work.
   const R=recoverySlots(size);
   while(takenRecovery.length<R){const next=await recoveryNext();if(next.done)break;claim(next.value.row.film_id);takenRecovery.push(next.value.row.film_id);}
  }catch(error){limited=guard(error);reasons.push(String(error.message||error).slice(0,200));}
  const slots=size-takenRecovery.length,cap=migrationShare(slots);
  let migration=0;
  const ordinaryStream=stream(active,'ordinary',ordinaryCounters,size,only);
  if(!limited){
   try{
    // 2. one ranked ordinary fill, migration and non-migration together, the migration share limiting only competition.
    while(takenOrdinary.length<slots){
     const next=await ordinaryStream.next();
     if(next.done)break;
     const {row,migration:isMigration,unknown}=next.value;
     if(unknown){unknownFilms.push(row.film_id);limited='unknown';reasons.push(unknown+': '+row.film_id);break;}
     if(isMigration){
      if(migration>=cap){if(skipped.length<size){claim(row.film_id);skipped.push(next.value);}else skippedDropped++;continue;}
      migration++;
     }
     claim(row.film_id);takenOrdinary.push(row.film_id);
    }
   }catch(error){limited=guard(error);reasons.push(String(error.message||error).slice(0,200));}
  }
  const frontierEmpty=takenOrdinary.length<slots;
  let outcome=takenRecovery.length+takenOrdinary.length>=size?'filled':'exhausted';
  const holderUnknown=[...recoveryCounters.candidateUnknown,...ordinaryCounters.candidateUnknown];
  const markHolderUnknown=ids=>{
   if(!ids.length)return;
   outcome='unknown';
   for(const id of ids)if(!unknownFilms.includes(id))unknownFilms.push(id);
   reasons.push('basis_unknown: '+ids[0]);
  };
  // Holder mode: a Film whose current credits/input are unproven is not ready, and the frontier is not exhausted while one exists.
  const holderUnprovenCurrent=async()=>{
   if(creditsCompare!=='holder'||!P.basis)return [];
   if(only&&!P.membership)return [];
   const {text,binds}=factsCte(active,only?'member':'all');
   return (await run(`${text}\nSELECT film_id FROM r WHERE eligible=1 AND model_input_ready=0 AND (cb_credits_state IS NULL OR cb_credits_state NOT IN ('present','missing')) ORDER BY film_id LIMIT ?`,[...binds,Math.max(size,1)])).map(row=>row.film_id);
  };
  if(frontierEmpty&&limited)outcome=limited;
  else if(frontierEmpty&&ordinaryCounters.frontierEmpty){
   try{
    const unprovenCurrent=await holderUnprovenCurrent();
    if(holderUnknown.length||unprovenCurrent.length)markHolderUnknown([...holderUnknown,...unprovenCurrent]);
    else{
     // 3. work-conserving fill, ONLY on a proven exhaustion: the skipped migration Films in ranked order (M2), then the remaining recovery candidates in recovery order (R2).
     for(const item of skipped){if(takenOrdinary.length+takenRecovery.length>=size)break;takenOrdinary.push(item.row.film_id);}
     while(takenOrdinary.length+takenRecovery.length<size){const next=await recoveryNext();if(next.done)break;claim(next.value.row.film_id);takenRecovery.push(next.value.row.film_id);}
     outcome=takenOrdinary.length+takenRecovery.length>=size?'filled':'exhausted';
    }
   }catch(error){outcome=guard(error);reasons.push(String(error.message||error).slice(0,200));}
  }else if(frontierEmpty&&!limited)outcome='unknown';
  // typed unknown ELIGIBILITY (ADR 0245 decision 4): a Film whose eligibility the provider cannot yet decide is not a known exclusion, so a traversal that found nothing more is NOT exhausted while one exists.
  // It withholds that claim only: such a Film is never ready, the ids already selected are unaffected, and `blockedBy` tells the caller so.
  let blockedBy=null;
  // a bounded selection answers for its own Films only: an undecided Film outside them is not its concern
  if(outcome==='exhausted'&&!only&&/eligibility_unknown/.test(P.admission.sql)){
   try{
    const unknownRows=await run(`SELECT film_id FROM (${P.admission.sql}) WHERE eligibility_unknown=1 ORDER BY film_id LIMIT ?`,[...P.admission.binds,Math.max(size,1)]);
    if(unknownRows.length){outcome='unknown';blockedBy='eligibility';for(const item of unknownRows)unknownFilms.push(item.film_id);reasons.push('eligibility_unknown: '+unknownRows[0].film_id);}
   }catch(error){outcome=guard(error);reasons.push(String(error.message||error).slice(0,200));}
  }
  if(outcome==='exhausted'){
   try{markHolderUnknown(await holderUnprovenCurrent());}
   catch(error){outcome=guard(error);reasons.push(String(error.message||error).slice(0,200));}
  }
  const ids=[...takenRecovery,...takenOrdinary];
  return {ids,recovery:takenRecovery,ordinary:takenOrdinary,outcome,unfilled:size-ids.length,
   skippedMigration:skipped.map(item=>item.row.film_id).filter(id=>!ids.includes(id)),skippedTruncated:skippedDropped>0||ordinaryCounters.heldDropped>0,
   unknownFilms,blockedBy,
   // `filled` stops without scanning the rest: the tail is reported as unclassified, never as empty or clean
   unclassifiedTail:outcome==='filled'&&!ordinaryCounters.frontierEmpty,
   dryRun:true,writes:0,reasons,
   measured:{statements:stats.statements,rowsReturned:stats.rows,ordinary:{...ordinaryCounters,peakSkipped:skipped.length,skippedDropped,retainedIdentities:claimed.size},recovery:{...recoveryCounters}}};
 }

 // ---- inspection of named Films (diagnostics and the P0 classification capability): the same predicates, no ordering, bounded by the ids given -------------------------------------------------------------
 async function inspect(filmIds,context){
  const active=activeOf(context);
  if(!Array.isArray(filmIds)||!filmIds.length)return [];
  const found=[];
  for(const ids of idChunks(filmIds)){
   const {text,binds}=factsCte(active,'all',{ids});
   found.push(...await run(`${text}\nSELECT ${COLS} FROM r ORDER BY film_id`,binds));
  }
  const rows=await applyResidualProofs(uniqueOf(found));
  const verdicts=await verdictsOf(rows,active);
  return rows.map(row=>{
   const c=classifyRow(row,verdicts.get(row.film_id));
   return {filmId:row.film_id,eligible:row.eligible===1?true:row.eligible===0?false:null,eligibilityUnknown:row.eligibility_unknown===1,ready:row.ready===1,category:CATEGORY_OF_TIER[row.tier],member:row.member===1,tier:row.tier,work:c.work,workUnknown:c.unknown!==null,unknownReason:c.unknown,possibly:row.possibly===1,
    recoveryDenied:row.recovery_denied===1,migration:c.migration,exhausted:row.exhausted===1,inBackoff:row.backoff===1,staged:row.staged===1,
    modelInputReady:row.model_input_ready===1,verdictUnavailable:c.unknown!==null};
  });
 }

 // ---- counts of waiting work by category (indexed aggregates; nothing is stored) --------------------------------------------------------------------------------------------------------------------------
 // `possibly` is the SQL frontier (a necessary condition, so an UPPER BOUND of the work). Two parts of it are exact: `missing` (no current prediction or a conflict pointer) and `provenRefresh` (an independent proven
 // reason); the rest (`unclassified`: compatible predecessors, unknown legacy basis, differences only the residual verdict decides) is not proven work and has no age.
 // ready_since = the latest of the need arising, the input availability and the end of the last backoff (decision 3), nothing stored: missing work ages from `admitted_ms` when the admission relation supplies it, otherwise
 // from the labelled stand-in's `need_arose_ms`; a proven refresh ages from the typed `need` fact (activation of the profile or contract, or the material field change), never from the admission time. The input availability
 // time is a REQUIRED readiness timestamp (a Film is ready only with its model input), so a Film whose provider does not know it, missing work without its admission clock, and a refresh without its `need` fact, has an
 // UNKNOWN age (counted in `unknownAge`), never a substitute of 0, of the discovery order or of the other clock; only the backoff is optional (no backoff has no end). `oldestReadySinceMs` covers only the exact work whose
 // age is proven, and `oldestAgeIsLowerBound` says that unknown-age work may be older.
 // AIR-946: the census is the dearest read of the queue and D1 analytics only samples it, so every call logs the rows of all its planner statements (null when D1 omits the figure for any of them).
 async function diagnostics(context,{caller='unnamed'}={}){
  const before={read:stats.read||0,unmetered:stats.unmetered||0,ms:stats.ms||0,statements:stats.statements};
  const out=await census(context);
  console.log(JSON.stringify({event:'prediction_census',caller,statements:stats.statements-before.statements,rowsRead:(stats.unmetered||0)>before.unmetered?null:(stats.read||0)-before.read,ms:Math.round((stats.ms||0)-before.ms)}));
  return out;
 }
 // AIR-1295: the counting statement over all admitted Films held D1 for seconds. The same statement runs over `film_id` ranges of CENSUS_SLICE Films and the sums are added. The publication pass of Hot is read once,
 // alone, and each range binds its own Hot Films. The ranges are disjoint and cover every id, so a Film is counted once; a Film that changes between two statements is counted as its own statement saw it.
 async function slicedRows(active,need,counted){
  const keys=P.admission.keys;
  const bounds=(await run(`SELECT film_id FROM (SELECT film_id,ROW_NUMBER() OVER (ORDER BY film_id) AS n FROM ${keys.sql}) WHERE n%${censusSlice}=0 ORDER BY film_id`,[...keys.binds])).map(row=>row.film_id);
  const spec=P.hot&&(P.hot.members||P.hot.full||P.hot);
  // the Hot Films as tier 0 reads them; a repeated row stays repeated, so the one-row-per-Film proof still sees it
  const hot=spec?(await run(`SELECT film_id${P.hot.members?'':',rank'} FROM ${spec.sql}`,[...spec.binds])).filter(row=>P.hot.members||[0,1,2].includes(row.rank)).map(row=>row.film_id).filter(id=>id!=null).sort():[];
  // the relation gives one row per Film at most: a repeat would be silently merged by the membership test below
  if(hot.some((id,i)=>i>0&&id===hot[i-1]))throw new SelectionError('provider_not_unique','the Hot relation repeats a Film');
  const rows=[];
  let after='',at=0;
  for(const upTo of [...bounds,null]){
   const from=at;
   // SQLite orders text by its bytes; film ids are ASCII, so the same comparison holds here
   while(at<hot.length&&(upTo===null||hot[at]<=upTo))at++;
   rows.push(...await counted(factsCte(active,'all',{need,slice:{after,upTo,hot:JSON.stringify(hot.slice(from,at))}})));
   after=upTo;
  }
  return rows;
 }
 async function census(context){
  const active=activeOf(context);
  // `need` only dates a refresh, and an age without the input time is unknown: with no input clock at all the relation decides nothing.
  const need=!P.admission.noInputClock;
  const counted=({text,binds})=>run(`${text}\nSELECT tier,COUNT(*) AS possibly,SUM(CASE WHEN ptr_state IS NULL OR ptr_state='conflict' THEN 1 ELSE 0 END) AS missing,SUM(refresh_proven) AS proven_refresh,
   SUM(CASE WHEN (ptr_state IS NULL OR ptr_state='conflict') AND (${missingClock} IS NULL OR input_available_ms IS NULL) THEN 1 WHEN refresh_proven=1 AND (need_ms IS NULL OR input_available_ms IS NULL) THEN 1 ELSE 0 END) AS unknown_age,
   MIN(CASE WHEN (ptr_state IS NULL OR ptr_state='conflict') AND ${missingClock} IS NOT NULL AND input_available_ms IS NOT NULL THEN MAX(${missingClock},input_available_ms,COALESCE(backoff_end_ms,0)) WHEN refresh_proven=1 AND need_ms IS NOT NULL AND input_available_ms IS NOT NULL THEN MAX(need_ms,input_available_ms,COALESCE(backoff_end_ms,0)) END) AS oldest_ready_since_ms,
   MAX(rows_per_film) AS max_rows
   FROM r WHERE ready=1 AND possibly=1 AND recovery_denied=0 AND ${P.basis?'COALESCE('+SYNOPSIS_DIFFERS+',0)=0':'1'} GROUP BY tier ORDER BY tier`,binds);
  const rows=P.admission.keys?await slicedRows(active,need,counted):await counted(factsCte(active,'all',{need}));
  for(const row of rows)if(row.max_rows!==1)throw new SelectionError('provider_not_unique','a Film has several provider rows in tier '+row.tier);
  const out=Object.fromEntries(CATEGORIES.map(name=>[name,{possibly:0,missing:0,provenRefresh:0,unclassified:0,unknownAge:0,oldestReadySinceMs:null,oldestAgeMs:null,oldestAgeIsLowerBound:false}]));
  for(const row of rows){
   const cell=out[CATEGORY_OF_TIER[row.tier]];
   cell.possibly+=row.possibly;cell.missing+=row.missing||0;cell.provenRefresh+=row.proven_refresh||0;cell.unknownAge+=row.unknown_age||0;
   if(row.oldest_ready_since_ms!==null)cell.oldestReadySinceMs=cell.oldestReadySinceMs===null?row.oldest_ready_since_ms:Math.min(cell.oldestReadySinceMs,row.oldest_ready_since_ms);
  }
  // A differing synopsis is decided by the residual, not by SQL: those Films are read as rows and folded in, so a language-only change is not counted as unclassified work (ADR 0245 Amendment 2).
  if(P.basis){
   // only a present prediction can differ, so this read covers the predicted Films and not the catalog
   // only a present prediction can differ: the stored synopsis digests are compared first (a superset), and the fact statement is read for those Films alone
   const basisRelation=(creditsCompare==='raw'&&P.basis.full)||P.basis.keyed;
   const candidates=(await run(`SELECT p.film_id AS film_id FROM film_prediction_pointer p JOIN ${basisRelation.sql} cb ON cb.film_id=p.film_id WHERE p.state='present' AND EXISTS (SELECT 1 FROM film_prediction_basis b WHERE b.film_id=p.film_id AND (b.version_id=p.version_id OR b.generation_event_id=p.current_fingerprint_generation_id) AND b.synopsis_digest<>cb.synopsis_digest)`,[...basisRelation.binds])).map(row=>row.film_id);
   const found=[];
   for(const ids of idChunks(candidates)){
    const narrow=factsCte(active,'all',{ids,need});
    found.push(...await run(`${narrow.text}\nSELECT ${COLS} FROM r WHERE ready=1 AND possibly=1 AND recovery_denied=0 AND ${SYNOPSIS_DIFFERS} ORDER BY film_id`,narrow.binds));
   }
   const differing=await applyResidualProofs(uniqueOf(found));
   for(const row of differing){
    if(row.possibly!==1)continue;
    const cell=out[CATEGORY_OF_TIER[row.tier]];
    cell.possibly++;
    if(row.refresh_proven!==1)continue;
    cell.provenRefresh++;
    if(row.need_ms==null||row.input_available_ms==null){cell.unknownAge++;continue;}
    const since=Math.max(row.need_ms,row.input_available_ms,row.backoff_end_ms??0);
    cell.oldestReadySinceMs=cell.oldestReadySinceMs===null?since:Math.min(cell.oldestReadySinceMs,since);
   }
  }
  for(const cell of Object.values(out)){cell.unclassified=cell.possibly-cell.missing-cell.provenRefresh;cell.oldestAgeIsLowerBound=cell.unknownAge>0;if(cell.oldestReadySinceMs!==null)cell.oldestAgeMs=active.now-cell.oldestReadySinceMs;}
  let recovery=[];
  if(P.recovery){
   const denied=factsCte(active,'recovery');
   recovery=await run(`${denied.text}\nSELECT COUNT(*) AS n,MAX(rows_per_film) AS max_rows FROM r WHERE ready=1 AND recovery_denied=1`,denied.binds);
  }
  if(recovery[0]?.n&&recovery[0].max_rows!==1)throw new SelectionError('provider_not_unique','a recovery Film has several provider rows');
  return {categories:out,recoveryWaiting:recovery[0]?.n||0,measured:{statements:stats.statements,rowsReturned:stats.rows}};
 }

 // The statements behind the named plan evidence of the P0 harness (REQUIRED_QUERY_PLANS), for EXPLAIN QUERY PLAN.
 function planStatements(context){
  const active=activeOf(context);
  const statement=(segment,extra)=>{const {text,binds}=factsCte(active,segment.driver);return {text:`${text}\nSELECT ${COLS} FROM r WHERE ready=1 AND possibly=1 AND recovery_denied=0 AND ${segment.filter}${extra||''} ORDER BY ${KEY} LIMIT ?`,binds:[...binds,pageSize]};};
  return {
   ready_work_by_category:partitionSql(active,{tier:3,pointer:0,known:false,driver:'all',driverState:null},null,pageSize),
   ...(P.start?{cold_known_start:partitionSql(active,{tier:3,pointer:0,known:true,driver:'start',driverState:null},null,pageSize)}:{}),
   ...(P.watched?{cold_proven_state:partitionSql(active,{tier:2,pointer:0,known:false,driver:'watched',driverState:'false'},null,pageSize)}:{}),
   hot_candidates:statement(P.hot?SEGMENTS.hot:SEGMENTS.all),
   watchlist_candidates:statement(P.membership?SEGMENTS.member:SEGMENTS.all),
   all_categories_one_statement:statement(SEGMENTS.all),
   pointer_by_film_id:{text:'SELECT film_id,state,version_id,current_fingerprint_generation_id FROM film_prediction_pointer WHERE film_id IN (SELECT value FROM json_each(?))',binds:['[]']},
   held_stage_by_film_id:{text:'SELECT film_id,item_digest,held_by_run_id FROM prediction_batch_stage WHERE film_id=?',binds:['film:1']},
  };
 }
 return {select,inspect,diagnostics,page:(context,kind,after,limit=pageSize)=>page(activeOf(context),kind,after,limit),planStatements,stats,get pageSize(){return pageSize;}};
}
