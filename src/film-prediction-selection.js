// AIR-885 (ADR 0245 node P5): the DORMANT computed selection planner of the relational Predictions domain. No Worker file, route, runner, submit path or reader imports it; it only READS D1 (SELECT statements
// only: no write, no memo, no queue row, no cursor row, no lease, no R2, no network, no model). Selection is computed from the authoritative facts every time; nothing about selection is persisted (INV-8).
//
// What the planner owns and what it reads from other domains (ADR 0245 decision 2 and 3; the owning domains are external gates X1 to X4 of decision 16):
//   - The Predictions-owned facts are read here with the real tables of schema 0064 / 0068 and the staged-row table of the auxiliary state, by `film.id`: the current pointer, the current version, the current fingerprint
//     generation (hash, invalidation), the stored material basis of the current version (role generated_with, else observed_baseline), the retry or hold row (ADR 0152) and the staged rows.
//   - Facts of OTHER domains arrive as typed RELATIONS, one per owning domain: a provider is `{sql, binds}` where `sql` is ONE indexed SELECT of that domain returning the documented columns. The planner embeds it as a
//     join keyed by `film_id`, so the readiness predicate and the order are computed by D1 in one statement and no collection is ever decoded in code. A provider that is not given is the honest degraded state of its
//     gate: no hot facts (nobody is Hot until X3), no membership, no watched facts (every Film is `unknown`, ranking U1), no current basis (material staleness is not selected until X2; see below).
//       admission  (required) film_id, discovered_ms, eligible (0|1: admitted, not retired, not documentary or concert, lid-only exclusion closed unless its own gate is open), model_input_ready (0|1),
//                  [input_available_ms]
//       hot        film_id, rank (0|1), [expires_in_ms (rank 0 only)], available (0|1: now or today), earliest_start_ms   -- the last authoritative availability publication, 36 hours carry included (ADR 0154)
//       membership film_id                                                                                               -- a current Watchlist member
//       watched    film_id, state ('true'|'false')                                                                       -- only EXPLICIT evidence; every other Film is unknown (three values, INV-5)
//       start      film_id, earliest_start_ms                                                                            -- earliest availability of a non-Hot Film (the F1 tie-break)
//       recovery   film_id, cohort_ms, denied_version_id                                                                 -- the ACTIVE, unexpired, cohort-matching owner-confirmed intents (ADR 0165, 0197)
//       basis      film_id and the CURRENT material basis in the columns of BASIS_COLUMNS of prediction-model-input.js
//   - The residual compatibility verdict of ADR 0035 depends on the registry and the Film's features and cannot be SQL, so it is evaluated in code on the page by the injected `verdictOf(rows)`, which returns
//     {verdict: 'compatible'|'stale'|'unknown', migration: boolean} per Film. Without it a Film whose only difference is a profile, schema or prompt version is not decidable and the traversal ends `unknown`.
//
// Honest cost model (reported, never capped): the predicate and the order are computed by D1 over the admitted set through keyed lookups of every fact (EXPLAIN evidence in the test), so a page costs the admitted
// set's index probes, but at most `pageSize` rows are ever returned or decoded, a full manifest stops without a tail scan, and the traversal ends in exactly one typed state. No stop ceiling is invented here.
export const RETRY_BUDGET=10;           // ADR 0152, unchanged: ten saved retryable attempts exclude a Film from automatic selection
export const PAGE_SIZE=100;             // an engineering page size of the keyset traversal, never a limit
const FAR=9e15;                          // sorts after every real value ("Infinity" of the oracle)
export const CATEGORY_OF_TIER=Object.freeze(['hot','watchlist','not_watched','not_watched','watched']);
export const CATEGORIES=Object.freeze(['hot','watchlist','not_watched','watched']);
export const BASIS_SCALARS=Object.freeze(['year','runtime','synopsis','genres']);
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
 return {sql:'('+spec.sql+')',binds:spec.binds||[]};
};
const PM="('present','missing')";
const basisSql=()=>{
 const same=(state,value)=>`(b.${state} IN ${PM} AND cb.${state} IN ${PM} AND b.${state}=cb.${state} AND (b.${state}='missing' OR (b.${value} IS NOT NULL AND b.${value}=cb.${value})))`;
 const changed=(state,value)=>`(b.${state} IN ${PM} AND cb.${state} IN ${PM} AND (b.${state}<>cb.${state} OR (b.${state}='present' AND b.${value} IS NOT NULL AND b.${value}<>cb.${value})))`;
 const parts=[...BASIS_SCALARS.map(n=>[n+'_state',n+'_digest']),['original_title_state','original_title'],['credits_state','credits_signature']];
 return {
  same:'b.id IS NOT NULL AND cb.film_id IS NOT NULL AND b.basis_version=1 AND '+parts.map(([s,v])=>same(s,v)).join(' AND '),
  changed:'b.id IS NOT NULL AND cb.film_id IS NOT NULL AND b.basis_version=1 AND ('+parts.map(([s,v])=>changed(s,v)).join(' OR ')+')',
 };
};

export function createSelectionPlanner(db,{providers={},verdictOf=null,now=()=>Date.now(),pageSize=PAGE_SIZE,retryBudget=RETRY_BUDGET}={}){
 if(!db||typeof db.prepare!=='function')throw new SelectionError('database_required');
 const P={};for(const [name,required] of [['admission',true],['hot',false],['membership',false],['watched',false],['start',false],['recovery',false],['basis',false]])P[name]=relation(name,providers[name],required);
 const stats={statements:0,rows:0};
 const budget={statements:Infinity};

 // The one fact statement: every authoritative input of one Film as columns, plus the SQL-exact predicates and the sort key. All placeholders sit in the provider relations and in the final filter, in textual order.
 function factsCte(active){
  const binds=[new Date(active.now).toISOString(),active.profileHash,active.schemaVersion,active.promptVersion,retryBudget];
  const basis=P.basis?basisSql():null;
  const joins=[];const join=(_kind,spec,alias)=>{joins.push(`LEFT JOIN ${spec.sql} ${alias} ON ${alias}.film_id=a.film_id`);binds.push(...spec.binds);};
  binds.push(...P.admission.binds);
  join('l',P.hot||{sql:'(SELECT NULL AS film_id,NULL AS rank,NULL AS expires_in_ms,NULL AS available,NULL AS earliest_start_ms WHERE 0)',binds:[]},'h');
  join('l',P.membership||{sql:'(SELECT NULL AS film_id WHERE 0)',binds:[]},'m');
  join('l',P.watched||{sql:"(SELECT NULL AS film_id,NULL AS state WHERE 0)",binds:[]},'w');
  join('l',P.start||{sql:'(SELECT NULL AS film_id,NULL AS earliest_start_ms WHERE 0)',binds:[]},'st');
  join('l',P.recovery||{sql:'(SELECT NULL AS film_id,NULL AS cohort_ms,NULL AS denied_version_id WHERE 0)',binds:[]},'rc');
  if(P.basis)join('l',P.basis,'cb');
  const text=`WITH ctx(now_iso,profile_hash,schema_version,prompt_version,budget) AS (VALUES (?,?,?,?,?)),
f AS (SELECT a.film_id AS film_id,a.discovered_ms AS discovered_ms,a.eligible AS eligible,a.model_input_ready AS model_input_ready,${/input_available_ms/.test(P.admission.sql)?'a.input_available_ms':'NULL'} AS input_available_ms,
  p.state AS ptr_state,p.version_id AS version_id,g.film_id AS gen_film,g.fingerprint_hash AS cur_hash,g.invalidated_at AS cur_inv,
  v.bound_fingerprint_hash AS bound_hash,v.profile_hash AS v_profile,v.bound_fingerprint_schema_version AS v_schema,v.prediction_prompt_version AS v_prompt,
  t.attempts AS attempts,t.retry_at AS retry_at,
  CASE WHEN t.attempts>=c.budget THEN 1 ELSE 0 END AS exhausted,
  CASE WHEN t.retry_at IS NOT NULL AND t.retry_at>c.now_iso THEN 1 ELSE 0 END AS backoff,
  CASE WHEN EXISTS (SELECT 1 FROM prediction_batch_stage s WHERE s.film_id=a.film_id) THEN 1 ELSE 0 END AS staged,
  h.rank AS h_rank,h.expires_in_ms AS h_expires,h.available AS h_available,h.earliest_start_ms AS h_start,
  CASE WHEN m.film_id IS NOT NULL THEN 1 ELSE 0 END AS member,w.state AS w_state,st.earliest_start_ms AS s_start,
  rc.cohort_ms AS cohort_ms,${basis?`CASE WHEN (${basis.same}) THEN 0 ELSE 1 END`:'1'} AS basis_possibly,${basis?`CASE WHEN (${basis.changed}) THEN 1 ELSE 0 END`:'0'} AS basis_changed,
  CASE WHEN rc.film_id IS NOT NULL AND p.state='present' AND rc.denied_version_id=p.version_id THEN 1 ELSE 0 END AS recovery_denied
 FROM ctx c CROSS JOIN ${P.admission.sql} a
 LEFT JOIN film_prediction_pointer p ON p.film_id=a.film_id
 LEFT JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id
 LEFT JOIN film_prediction_fingerprint_generation g ON g.film_id=p.film_id AND g.generation_event_id=p.current_fingerprint_generation_id
 LEFT JOIN film_prediction_retry t ON t.film_id=a.film_id
 LEFT JOIN film_prediction_basis b ON b.id=(SELECT b2.id FROM film_prediction_basis b2 WHERE b2.film_id=p.film_id AND b2.version_id=p.version_id ORDER BY CASE b2.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)
 ${joins.join('\n ')}),
k AS (SELECT f.*,
  CASE WHEN ptr_state='present' THEN 1 ELSE 0 END AS has_pred,
  CASE WHEN h_rank IN (0,1) THEN 0 WHEN member=1 THEN 1 WHEN w_state='false' THEN 2 WHEN w_state='true' THEN 4 ELSE 3 END AS tier,
  CASE WHEN eligible=1 AND model_input_ready=1 AND exhausted=0 AND backoff=0 AND staged=0 THEN 1 ELSE 0 END AS ready,
  CASE WHEN ptr_state='present' AND (gen_film IS NULL OR cur_inv IS NOT NULL OR bound_hash<>cur_hash OR basis_changed=1 OR recovery_denied=1) THEN 1 ELSE 0 END AS refresh_proven,
  CASE WHEN ptr_state='present' AND (v_profile<>c.profile_hash OR v_schema<>c.schema_version OR v_prompt<>c.prompt_version) THEN 1 ELSE 0 END AS profile_differs
 FROM f CROSS JOIN ctx c),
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
 const COLS='film_id,tier,k2,k3,k4,k5,k6,k7,ready,possibly,recovery_denied,refresh_proven,profile_differs,basis_changed,ptr_state,version_id,has_pred,exhausted,backoff,staged,eligible,model_input_ready,member,w_state,cohort_ms,discovered_ms,input_available_ms,retry_at,attempts';
 const KEY='tier,k2,k3,k4,k5,k6,k7,film_id';
 const keyOf=row=>[row.tier,row.k2,row.k3,row.k4,row.k5,row.k6,row.k7,row.film_id];

 async function run(text,binds){
  if(stats.statements>=budget.statements)throw new SelectionLimit('statement allowance of '+budget.statements+' reached');
  stats.statements++;
  const result=await db.prepare(text).bind(...binds).all();
  const rows=result?.results||[];stats.rows+=rows.length;return rows;
 }
 const activeOf=ctx=>{
  const at=ctx?.now!==undefined?ctx.now:now();
  if(!Number.isFinite(at)||typeof ctx?.profileHash!=='string'||!Number.isInteger(ctx.schemaVersion)||!Number.isInteger(ctx.promptVersion))throw new SelectionError('invalid_context');
  return {now:at,profileHash:ctx.profileHash,schemaVersion:ctx.schemaVersion,promptVersion:ctx.promptVersion};
 };
 const factsOfRow=row=>({filmId:row.film_id,versionId:row.version_id,pointerState:row.ptr_state,profileDiffers:row.profile_differs===1});

 // ---- the keyset page: one statement, bounded rows -------------------------------------------------------------------------------------------------------------------------------------------------
 // kind 'ordinary': ready, possibly needs work, not recovery-denied (the anti-join of decision 6), ordered by the common key. kind 'recovery': ready and denied, ordered by (cohort, common key).
 async function page(active,kind,after,limit){
  const {text,binds}=factsCte(active);
  const recovery=kind==='recovery';
  const keyColumns=recovery?'cohort_ms,'+KEY:KEY,tuple=recovery?[...(after?after:[])]:after;
  const where=(recovery?'ready=1 AND recovery_denied=1':'ready=1 AND possibly=1 AND recovery_denied=0')+(after?` AND (${keyColumns})>(${tuple.map(()=>'?').join(',')})`:'');
  const rows=await run(`${text}\nSELECT ${COLS} FROM r WHERE ${where} ORDER BY ${keyColumns} LIMIT ?`,[...binds,...(after?tuple:[]),limit]);
  return rows;
 }
 const cursorOf=(row,kind)=>kind==='recovery'?[row.cohort_ms,...keyOf(row)]:keyOf(row);

 // The ranked stream of one kind: the exact order of the accepted text. D1 orders by the common key; inside a group of equal (tier, hot keys, has_pred) the F1 rule "non-migration before migration" is applied by
 // holding the migration Films of the group and releasing them when the group ends. A group boundary is seen in the key itself, so a consumer that stops early never reads the rest of the group.
 async function* stream(active,kind,counters){
  let after=null,group=null,held=[];
  const groupOf=row=>JSON.stringify([kind==='recovery'?row.cohort_ms:null,row.tier,row.k2,row.k3,row.k4,row.k5]);
  for(;;){
   const rows=await page(active,kind,after,pageSize);
   counters.pages++;
   if(!rows.length){for(const item of held)yield item;held=[];counters.frontierEmpty=true;return;}
   let verdicts=new Map();
   if(verdictOf){
    const answer=await verdictOf(rows.map(factsOfRow));
    verdicts=answer instanceof Map?answer:new Map(Object.entries(answer||{}));
   }
   for(const row of rows){
    counters.examined++;
    let work=null,migration=false;
    const verdict=verdicts.get(row.film_id)||null;
    if(verdict&&verdict.migration===true)migration=true;
    if(kind==='ordinary'){
     if(row.ptr_state!=='present')work='missing';
     else if(row.refresh_proven===1)work='refresh';
     else if(row.profile_differs===1){
      if(!verdict||!['compatible','stale','unknown'].includes(verdict.verdict))throw new SelectionError('verdict_unavailable',row.film_id);
      work=verdict.verdict==='compatible'?null:'refresh';
     }
     if(work===null){counters.rejected++;continue;}
    }
    const key=groupOf(row);
    if(group!==null&&key!==group){for(const item of held)yield item;held=[];}
    group=key;
    const item={row,work,migration};
    if(migration)held.push(item);else yield item;
   }
   after=cursorOf(rows[rows.length-1],kind);
   if(rows.length<pageSize){for(const item of held)yield item;held=[];counters.frontierEmpty=true;return;}
  }
 }

 // ---- composition (decision 6, R2 and M2) -----------------------------------------------------------------------------------------------------------------------------------------------------------
 async function select({size,context,budget:allowance={}}={}){
  const active=activeOf(context);
  if(!Number.isInteger(size)||size<1)throw new SelectionError('invalid_size');
  stats.statements=0;stats.rows=0;budget.statements=Number.isInteger(allowance.statements)?allowance.statements:Infinity;
  const recoveryCounters={pages:0,examined:0,rejected:0,frontierEmpty:false},ordinaryCounters={pages:0,examined:0,rejected:0,frontierEmpty:false};
  const takenRecovery=[],takenOrdinary=[],skipped=[];
  const recoveryStream=stream(active,'recovery',recoveryCounters);
  let limited=null;
  const guard=error=>{
   if(error instanceof SelectionLimit)return 'resource_limited';
   return 'unknown';
  };
  const reasons=[];
  try{
   // 1. protected recovery: up to R slots in recovery order. Unused protected slots return to ordinary work.
   const R=recoverySlots(size);
   while(takenRecovery.length<R){const next=await recoveryStream.next();if(next.done)break;takenRecovery.push(next.value.row.film_id);}
  }catch(error){limited=guard(error);reasons.push(String(error.message||error).slice(0,200));}
  const slots=size-takenRecovery.length,cap=migrationShare(slots);
  let migration=0;
  const ordinaryStream=stream(active,'ordinary',ordinaryCounters);
  if(!limited){
   try{
    // 2. one ranked ordinary fill, migration and non-migration together, the migration share limiting only competition.
    while(takenOrdinary.length<slots){
     const next=await ordinaryStream.next();
     if(next.done)break;
     const {row,migration:isMigration}=next.value;
     if(isMigration){if(migration>=cap){skipped.push(next.value);continue;}migration++;}
     takenOrdinary.push(row.film_id);
    }
   }catch(error){limited=guard(error);reasons.push(String(error.message||error).slice(0,200));}
  }
  const frontierEmpty=takenOrdinary.length<slots;
  let outcome=takenRecovery.length+takenOrdinary.length>=size?'filled':'exhausted';
  if(frontierEmpty&&limited)outcome=limited;
  else if(frontierEmpty&&ordinaryCounters.frontierEmpty){
   // 3. work-conserving fill, ONLY on a proven exhaustion: the skipped migration Films in ranked order (M2), then the remaining recovery candidates in recovery order (R2).
   try{
    for(const item of skipped){if(takenOrdinary.length+takenRecovery.length>=size)break;takenOrdinary.push(item.row.film_id);}
    while(takenOrdinary.length+takenRecovery.length<size){const next=await recoveryStream.next();if(next.done)break;takenRecovery.push(next.value.row.film_id);}
    outcome=takenOrdinary.length+takenRecovery.length>=size?'filled':'exhausted';
   }catch(error){outcome=guard(error);reasons.push(String(error.message||error).slice(0,200));}
  }else if(frontierEmpty&&!limited)outcome='unknown';
  const ids=[...takenRecovery,...takenOrdinary];
  return {ids,recovery:takenRecovery,ordinary:takenOrdinary,outcome,unfilled:size-ids.length,
   skippedMigration:skipped.map(item=>item.row.film_id).filter(id=>!ids.includes(id)),
   // `filled` stops without scanning the rest: the tail is reported as unclassified, never as empty or clean
   unclassifiedTail:outcome==='filled'&&!ordinaryCounters.frontierEmpty,
   dryRun:true,writes:0,reasons,
   measured:{statements:stats.statements,rowsReturned:stats.rows,ordinary:{...ordinaryCounters},recovery:{...recoveryCounters}}};
 }

 // ---- inspection of named Films (diagnostics and the P0 classification capability): the same predicates, no ordering, bounded by the ids given -------------------------------------------------------------
 async function inspect(filmIds,context){
  const active=activeOf(context);
  if(!Array.isArray(filmIds)||!filmIds.length)return [];
  const {text,binds}=factsCte(active);
  const rows=await run(`${text}\nSELECT ${COLS} FROM r WHERE film_id IN (SELECT value FROM json_each(?)) ORDER BY film_id`,[...binds,JSON.stringify(filmIds)]);
  let verdicts=new Map();
  if(verdictOf&&rows.length){const answer=await verdictOf(rows.map(factsOfRow));verdicts=answer instanceof Map?answer:new Map(Object.entries(answer||{}));}
  return rows.map(row=>{
   const verdict=verdicts.get(row.film_id)||null;
   let work=null;
   if(row.ptr_state!=='present')work='missing';
   else if(row.refresh_proven===1)work='refresh';
   else if(row.profile_differs===1)work=!verdict?null:verdict.verdict==='compatible'?null:'refresh';
   return {filmId:row.film_id,eligible:row.eligible===1,ready:row.ready===1,category:CATEGORY_OF_TIER[row.tier],tier:row.tier,work,possibly:row.possibly===1,
    recoveryDenied:row.recovery_denied===1,migration:verdict?.migration===true,exhausted:row.exhausted===1,inBackoff:row.backoff===1,staged:row.staged===1,
    modelInputReady:row.model_input_ready===1,verdictUnavailable:row.profile_differs===1&&row.refresh_proven!==1&&!verdict};
  });
 }

 // ---- counts of waiting work by category (indexed aggregates; nothing is stored) --------------------------------------------------------------------------------------------------------------------------
 // `possibly` is the SQL frontier (a necessary condition, so an upper bound of the work); `missing` and `provenRefresh` are exact; the rest of the frontier needs the residual verdict of the page.
 // `oldestReadySinceMs` is derived: the latest of the Film's admission, the time its model input became available and the end of its last backoff (decision 3); nothing is stored for it.
 async function diagnostics(context){
  const active=activeOf(context);
  const {text,binds}=factsCte(active);
  const rows=await run(`${text}\nSELECT tier,COUNT(*) AS possibly,SUM(CASE WHEN ptr_state IS NULL OR ptr_state='conflict' THEN 1 ELSE 0 END) AS missing,SUM(refresh_proven) AS proven_refresh,
   MIN(MAX(discovered_ms,COALESCE(input_available_ms,0),COALESCE(CAST(strftime('%s',retry_at) AS INTEGER)*1000,0))) AS oldest_ready_since_ms
   FROM r WHERE ready=1 AND possibly=1 AND recovery_denied=0 GROUP BY tier ORDER BY tier`,binds);
  const out=Object.fromEntries(CATEGORIES.map(name=>[name,{possibly:0,missing:0,provenRefresh:0,oldestReadySinceMs:null,oldestAgeMs:null}]));
  for(const row of rows){
   const cell=out[CATEGORY_OF_TIER[row.tier]];
   cell.possibly+=row.possibly;cell.missing+=row.missing||0;cell.provenRefresh+=row.proven_refresh||0;
   cell.oldestReadySinceMs=cell.oldestReadySinceMs===null?row.oldest_ready_since_ms:Math.min(cell.oldestReadySinceMs,row.oldest_ready_since_ms);
  }
  for(const cell of Object.values(out))if(cell.oldestReadySinceMs!==null)cell.oldestAgeMs=active.now-cell.oldestReadySinceMs;
  const recovery=await run(`${text}\nSELECT COUNT(*) AS n FROM r WHERE ready=1 AND recovery_denied=1`,binds);
  return {categories:out,recoveryWaiting:recovery[0]?.n||0,measured:{statements:stats.statements,rowsReturned:stats.rows}};
 }

 // The statements behind the named plan evidence of the P0 harness (REQUIRED_QUERY_PLANS), for EXPLAIN QUERY PLAN.
 function planStatements(context){
  const active=activeOf(context);const {text,binds}=factsCte(active);
  return {
   ready_work_by_category:{text:`${text}\nSELECT ${COLS} FROM r WHERE ready=1 AND possibly=1 AND recovery_denied=0 ORDER BY ${KEY} LIMIT ?`,binds:[...binds,pageSize]},
   hot_candidates:{text:`${text}\nSELECT ${COLS} FROM r WHERE tier=0 AND ready=1 AND possibly=1 AND recovery_denied=0 ORDER BY ${KEY} LIMIT ?`,binds:[...binds,pageSize]},
   pointer_by_film_id:{text:'SELECT film_id,state,version_id,current_fingerprint_generation_id FROM film_prediction_pointer WHERE film_id IN (SELECT value FROM json_each(?))',binds:['[]']},
   held_stage_by_film_id:{text:'SELECT film_id,item_digest,held_by_run_id FROM prediction_batch_stage WHERE film_id=?',binds:['film:1']},
  };
 }
 return {select,inspect,diagnostics,page:(context,kind,after,limit=pageSize)=>page(activeOf(context),kind,after,limit),planStatements,stats,get pageSize(){return pageSize;}};
}
