// AIR-605 (card C1; ADR 0211 decision 6 as amended by ADR 0219): the authenticated control and readback of the Catalog Enrichment Producer. DORMANT: the producer is inactive without a control row, and the routes only read it or move it
// between active and paused. NOT the page: `/admin/settings` (the checkbox UI) is card CU. Activation is an owner production operation (card C2) and is NOT reachable from here.
//  GET  /api/admin/settings                         the EFFECTIVE state, a pure read (registered in the GET write baseline): control, the last run, whether a run is still draining after a pause, counts, active upstream cooldowns,
//                                                   the Films in `identity_disagreement` or with a part in `needs_attention` / `deferred_repair`, with the lists the producer keeps for owner review.
//  GET  /api/admin/settings/values                  what /admin/settings shows, owner verified (AIR-1188)
//  POST /api/admin/settings/values                  {key, value|null, expectedRevision}: one owner setting (ADR 0291 amendment 5)
//  GET  /api/admin/settings?view=attention          those rows grouped per Film for «Панель управления», only once the attention index exists (AIR-1178)
//  POST /api/admin/settings/catalog-enrichment      {action:'pause'|'resume', expectedRevision, requestId}  or  {action:'retry', filmId, part?, source?, expectedRows, requestId}
// The Worker ITSELF verifies the Access JWT (signature, issuer, audience `ADMIN_ACCESS_AUD`, expiry, through the verifier `/mcp` uses) and the owner (`ADMIN_OWNER_EMAIL`), plus its own Origin, the action header and a JSON
// content type; unconfigured is closed (503). Pause and resume are ONE compare-and-swap on the control row's `revision` through the store's own function, and the answer is a READBACK: `applied`, `rejected` (409, the current
// state) or `uncertain` (503 with `outcome: unknown`, as the channel policy import). A retry has its own compare-and-swap on the state rows the owner saw (`expectedRows`: status and updated_at per row), never changes the
// control revision (so it cannot race pause or resume), resets the selected rows to `due`, raises `refresh_epoch` and the Film's `plan_epoch` (every batch of an older plan fails), keeps `due_since` and writes no metadata.
// It starts no run, no check and no Task.
const CATALOG_ENRICHMENT_SETTINGS_ACTION='catalog_enrichment_settings';
const CATALOG_ENRICHMENT_ATTENTION_LIMIT=50;
const CATALOG_ENRICHMENT_REQUEST_ID=/^[A-Za-z0-9:._-]{8,100}$/;
const CATALOG_ENRICHMENT_PARTS=['core','credits','localization'];
const CATALOG_ENRICHMENT_SOURCES=['letterboxd','tmdb','wikidata'];
// The attention rows (AIR-1178). The bounded form names the partial index of migrations/0111_catalog_enrichment_attention_index.sql; until that index is applied SQLite refuses the statement ("no such index") and nothing is read.
const CATALOG_ENRICHMENT_ATTENTION_INDEX='catalog_enrichment_state_attention';
// The status list is the index predicate: change both together, or the planner cannot use the index.
const catalogAttentionSql=hint=>`SELECT film_id,part,source,slot,status,reason,failure_class,failure_signature,failures,transport_streak,pending_since,retry_at,updated_at,film_json FROM catalog_enrichment_state ${hint}WHERE status IN ('identity_disagreement','needs_attention','deferred_repair') AND ${FilmRemoval.notRemoved('catalog_enrichment_state.film_id')} ORDER BY updated_at DESC,film_id LIMIT ?`;
const CATALOG_ENRICHMENT_DUE_CAP=5000;
const catalogAbsentIndex=error=>/no such index/i.test(String(error?.cause?.message||error?.message||error));
const catalogAbsentTable=error=>/no such table/i.test(String(error?.cause?.message||error?.message||error));

// ---- the effective state: a pure read ----
// ADR 0214 decision 13 (AIR-633): the provenance mode and revision, the durable history count per reason, the language upgrades still waiting for enforce, and the per-field outcome counts summed over the retained outbox entries.
// Every read is bounded and honest about its coverage: the history reads at most PROVENANCE_HISTORY_CAP rows (`capped` says so), the outcome sum reads at most PROVENANCE_RUNS_CAP finished entries (`coverage` says how many were summed, how many
// carried counts and whether older ones were left out), and a failed read is `unavailable`, never zero. Read-only counts; schema absent -> {configured:false}. No Film id, value or field text.
const PROVENANCE_HISTORY_CAP=100000,PROVENANCE_RUNS_CAP=500;
async function catalogProvenanceTotals(first,all,db){
 let control;
 try{control=await first('SELECT mode,revision FROM film_metadata_provenance_control WHERE id=1');}
 catch(error){if(catalogAbsentTable(error))return {configured:false,reason:'schema_missing'};throw error;}
 if(!control)return {configured:false,reason:'control_missing'};
 let history={unavailable:true};
 try{
  const rows=await all('SELECT reason,COUNT(*) AS n FROM (SELECT reason FROM film_metadata_history LIMIT ?) GROUP BY reason',[PROVENANCE_HISTORY_CAP+1]);
  const byReason=Object.fromEntries(rows.map(row=>[row.reason,Number(row.n)]));
  const total=Object.values(byReason).reduce((sum,n)=>sum+n,0);
  history={byReason,total:Math.min(total,PROVENANCE_HISTORY_CAP),capped:total>PROVENANCE_HISTORY_CAP};
 }catch{/* reported as unavailable */}
 let waiting=null;
 try{waiting=Number((await first("SELECT COUNT(*) AS n FROM enrichment_signal WHERE state='pending' AND cause_ref='language_upgrade'"))?.n??0);}catch{waiting=null;}
 const totals={offered:0,fills:0,adoptions:0,replacements:0,agreed:0,source_absent:0,superseded_kept:0,same_rank_conflict:0,agreement_stale:0,provenance_mismatch:0,history:0,owner_actions:0,upgrades_waiting:0,refusals:{}};
 let outcomes={unavailable:true};
 try{
  const rows=await all("SELECT counts_json FROM catalog_enrichment_tick WHERE tick_id NOT LIKE 'person:%' AND state IN ('finished','stopped') ORDER BY started_at DESC LIMIT ?",[PROVENANCE_RUNS_CAP+1]);
  let summed=0,withCounts=0;
  for(const row of rows.slice(0,PROVENANCE_RUNS_CAP)){
   summed++;
   let counts=null;try{counts=JSON.parse(row.counts_json)?.provenance;}catch{counts=null;}
   if(!counts||typeof counts!=='object')continue;
   withCounts++;
   for(const key of Object.keys(totals))if(key!=='refusals')totals[key]+=Number(counts[key])||0;
   for(const [key,value] of Object.entries(counts.refusals||{}))totals.refusals[key]=(totals.refusals[key]||0)+(Number(value)||0);
  }
  outcomes={...totals,coverage:{finishedRunsSummed:summed,runsWithCounts:withCounts,olderRunsNotSummed:rows.length>PROVENANCE_RUNS_CAP,window:PROVENANCE_RUNS_CAP}};
 }catch{/* reported as unavailable */}
 // ADR 0244 node D3 (AIR-727): the receipt-derived lifetime beside the tick attempts above. Measurement is separate from attribution and from
 // attempts (decision 21): buckets are measured (attributed/unattributed), settled, unmeasured (mode off) and unknown (measure_state NULL: old
 // code or a gate-off interval) — unknown is beside the totals, never inside them, and never read as zero. One bounded aggregate by origin over
 // the partial attribution index; schema absent is honest `available:false`, a failed read stays unavailable.
 let receipts={unavailable:true};
 try{
  if(typeof CanonicalReceiptMeasure!=='undefined'&&db){
   const lifetime=await CanonicalReceiptMeasure.receiptLifetime(db);
   if(lifetime.available){
    const report={available:true,gate:await CanonicalReceiptMeasure.measureGateState(db),origins:lifetime.origins};
    // Bounded stored-freeze windows (ADR 0244 decision 20): the newest three EPG lineages by outcome time (stored cumulative
    // freezes + live residual, no recomputation by caller clock) and the newest closed C1 episode (stored seal freeze vs live
    // interval sum). Each is independently best-effort: a failed section reads null/unknown, never a guessed total.
    try{
     const latest=await all('SELECT programme_run_id,input_generation,at,id FROM canonical_producer_outcome ORDER BY rowid DESC LIMIT 24',[]);
     const seen=new Set(),epg=[];
     for(const row of latest){
      const key=row.programme_run_id+':'+row.input_generation;
      if(seen.has(key))continue;seen.add(key);
      const rep=await CanonicalReceiptMeasure.epgLineageReport(db,{programmeRunId:row.programme_run_id,inputGeneration:Number(row.input_generation)});
      if(rep.available)epg.push({lineage:rep.lineage,payloadPresent:rep.payloadPresent,frozen:rep.frozen,live:rep.live,residual:rep.residual,lastOutcome:rep.outcomes.at(-1)??null});
      if(epg.length>=3)break;
     }
     report.epg=epg;
    }catch{report.epg=null;}
    try{
     if(typeof CatalogEnrichmentEpisodeD1!=='undefined'&&await CatalogEnrichmentEpisodeD1.episodeSchema(db)==='active'){
      const episode=await first('SELECT lower_gen,closed_through,provenance_json,closed_at FROM catalog_enrichment_episode WHERE closed_through IS NOT NULL ORDER BY closed_through DESC LIMIT 1');
      if(episode){
       let frozen=null;try{frozen=episode.provenance_json?JSON.parse(episode.provenance_json):null;}catch{frozen=null;}
       const live=await CanonicalReceiptMeasure.episodeProvenance(db,{lower:Number(episode.lower_gen),upper:Number(episode.closed_through)});
       report.c1Episode={lowerGen:Number(episode.lower_gen),closedThrough:Number(episode.closed_through),closedAt:episode.closed_at,frozen,live:live.available?live:null,residual:frozen&&frozen.counts&&live.available?CanonicalReceiptMeasure.provenanceMinus(live,frozen):null};
      }else report.c1Episode=null;
     }else report.c1Episode=null;
    }catch{report.c1Episode=null;}
    receipts=report;
   }else receipts={available:false,reason:lifetime.reason||'unavailable'};
  }
 }catch{/* reported as unavailable */}
 return {configured:true,mode:control.mode,revision:Number(control.revision),history,languageUpgradesWaiting:waiting,outcomes,receipts};
}
// -> {indexed, rows}. `rows` is the bounded read, or null when the index is not there (`indexed:false`) or the read failed.
async function catalogAttentionBounded(all){
 try{return {indexed:true,rows:await FilmRemoval.removalAware(sql=>all(sql(catalogAttentionSql('INDEXED BY '+CATALOG_ENRICHMENT_ATTENTION_INDEX+' ')),[CATALOG_ENRICHMENT_ATTENTION_LIMIT+1]))};}
 catch(error){return {indexed:!catalogAbsentIndex(error),rows:null};}
}
function catalogAttentionRow(row){
 let film=null;try{film=row.film_json?JSON.parse(row.film_json):null;}catch{film=null;}
 return {filmId:row.film_id,part:row.part,source:row.source,slot:Number(row.slot),status:row.status,reason:row.reason,failureClass:row.failure_class,failureSignature:row.failure_signature,failures:Number(row.failures),transportStreak:Number(row.transport_streak),pendingSince:row.pending_since,retryAt:row.retry_at,updatedAt:row.updated_at,
  lists:film?{fallbackFill:film.fallbackFill||[],unconfirmedAgreement:film.unconfirmedAgreement||[],writtenUnderSupersededAnchor:film.writtenUnderSupersededAnchor||[],supersededKept:film.supersededKept||[],disagreement:film.disagreement||null}:null,retry:{action:'retry',filmId:row.film_id,part:row.part==='film'?undefined:row.part,source:row.source==='*'?undefined:row.source}};
}
// Films with due part work. With the index applied the read stops after CATALOG_ENRICHMENT_DUE_CAP rows of the runnable index (held rows are not runnable and are not counted); `capped` then marks `films` as a lower bound.
async function catalogDue(first,indexed){
 if(!indexed)return first("SELECT COUNT(DISTINCT film_id) AS films,MIN(due_since) AS oldest FROM catalog_enrichment_state WHERE part<>'film' AND status IN ('due','deferred_repair')").then(row=>({films:Number(row?.films??0),oldestDueSince:row?.oldest??null}));
 const row=await first("SELECT COUNT(*) AS n,COUNT(DISTINCT film_id) AS films,MIN(due_since) AS oldest FROM (SELECT film_id,due_since FROM catalog_enrichment_state INDEXED BY catalog_enrichment_state_runnable WHERE part<>'film' AND status IN ('due','deferred_repair') AND held=0 LIMIT ?)",[CATALOG_ENRICHMENT_DUE_CAP+1]);
 const capped=Number(row?.n??0)>CATALOG_ENRICHMENT_DUE_CAP;
 return {films:Number(row?.films??0),oldestDueSince:capped?null:row?.oldest??null,...(capped?{capped:true}:{})};
}
async function catalogEnrichmentEffective(env){
 const db=env.DB;
 if(!db)return {configured:false,reason:'no_database'};
 const first=async(sql,params=[])=>(await db.prepare(sql).bind(...params).first())||null;
 const all=async(sql,params=[])=>(await db.prepare(sql).bind(...params).all()).results||[];
 let control;
 try{control=await first('SELECT state,generation,revision,updated_at,updated_by FROM catalog_enrichment_control WHERE id=1');}
 catch(error){if(catalogAbsentTable(error))return {configured:false,reason:'schema_missing',state:'inactive'};throw error;}
 const out={configured:true,control:control?{state:control.state,generation:Number(control.generation),revision:Number(control.revision),updatedAt:control.updated_at,updatedBy:control.updated_by}:{state:'inactive',generation:0,revision:0,updatedAt:null,updatedBy:null}};
 out.scopes=(await all('SELECT scope,activated,enabled,cutoff_at,bootstrap_state,revision FROM catalog_enrichment_scope ORDER BY scope')).map(row=>({scope:row.scope,activated:!!row.activated,enabled:!!row.enabled,cutoffAt:row.cutoff_at,bootstrapState:row.bootstrap_state,revision:Number(row.revision)}));
 const tick=await first("SELECT tick_id,started_at,finished_at,state,counts_json FROM catalog_enrichment_tick WHERE tick_id NOT LIKE 'person:%' ORDER BY started_at DESC LIMIT 1");
 // ADR 0290: the Person executor: its lease and newest run
 out.personExecutor=await (async()=>{
  const held=await first("SELECT lease_until FROM projection_run WHERE projection='person_enrichment' AND lease_id IS NOT NULL");
  const last=await first("SELECT tick_id,started_at,finished_at,state,json_extract(counts_json,'$.msPerStatement') AS ms FROM catalog_enrichment_tick INDEXED BY catalog_enrichment_tick_recent WHERE started_at>=? AND tick_id>='person:' AND tick_id<'person;' ORDER BY started_at DESC LIMIT 1",[new Date(Date.now()-86400000).toISOString()]);
  return {leaseUntil:held?.lease_until??null,lastRun:last?{tickId:last.tick_id,startedAt:last.started_at,finishedAt:last.finished_at,state:last.state,msPerStatement:last.ms??null}:null};
 })().catch(()=>null);
 out.lastRun=tick?{tickId:tick.tick_id,startedAt:tick.started_at,finishedAt:tick.finished_at,state:tick.state,counts:(()=>{try{return JSON.parse(tick.counts_json);}catch{return null;}})()}:null;
 // after a pause a run may still be draining: its entry has not been written as stopped, and its lease is live
 const lease=await first("SELECT lease_id,lease_until FROM projection_run WHERE projection='catalog_enrichment' AND lease_id IS NOT NULL").catch(()=>null);
 out.draining=out.control.state==='paused'&&!!out.lastRun&&out.lastRun.state==='started'?{leaseUntil:lease?.lease_until??null}:null;
 out.signals=await first("SELECT COUNT(*) AS pending,MIN(armed_at) AS oldest FROM enrichment_signal WHERE state='pending'").then(row=>({pending:Number(row?.pending??0),oldestArmedAt:row?.oldest??null})).catch(()=>null);
 const bounded=await catalogAttentionBounded(all);
 out.due=await catalogDue(first,bounded.indexed).catch(()=>null);
 // ADR 0260: the owner switch of the Letterboxd resource-class cooldown, read apart from the mode (an absent column or row is null: isolation is off); class rows are listed with their `scope` key like any other.
 out.resourceIsolation=await all('SELECT resource_isolation FROM upstream_coordination WHERE id = 1').then(rows=>rows[0]?.resource_isolation??null).catch(()=>null);
 out.cooldowns=await all('SELECT scope,until_at,reason FROM upstream_cooldown ORDER BY scope').then(rows=>rows.map(row=>({scope:row.scope,untilAt:Number(row.until_at),reason:row.reason}))).catch(()=>[]);
 // before the index is applied the page keeps the earlier unbounded read, so it shows the same list as before
 const attention=bounded.indexed?bounded.rows:await FilmRemoval.removalAware(sql=>all(sql(catalogAttentionSql('')),[CATALOG_ENRICHMENT_ATTENTION_LIMIT+1])).catch(()=>null);
 out.attention=attention&&attention.slice(0,CATALOG_ENRICHMENT_ATTENTION_LIMIT).map(catalogAttentionRow);
 out.attentionTruncated=!!attention&&attention.length>CATALOG_ENRICHMENT_ATTENTION_LIMIT;
 out.provenance=await catalogProvenanceTotals(first,all,db);
 return out;
}

// ---- the writes ----
function catalogEnrichmentRequest(body){
 const action=body.action;
 if(!['pause','resume','retry'].includes(action))return {error:'invalid_action'};
 if(typeof body.requestId!=='string'||!CATALOG_ENRICHMENT_REQUEST_ID.test(body.requestId))return {error:'invalid_request_id'};
 if(action!=='retry'){
  if(!Number.isInteger(body.expectedRevision)||body.expectedRevision<0)return {error:'invalid_expected_revision'};
  const extra=Object.keys(body).filter(key=>!['action','expectedRevision','requestId'].includes(key));
  return extra.length?{error:'unknown_field'}:{action,expectedRevision:body.expectedRevision,requestId:body.requestId};
 }
 if(typeof body.filmId!=='string'||!/^film:[A-Za-z0-9:._-]{1,190}$/.test(body.filmId))return {error:'invalid_film'};
 if(body.part!==undefined&&!CATALOG_ENRICHMENT_PARTS.includes(body.part))return {error:'invalid_part'};
 if(body.source!==undefined&&!CATALOG_ENRICHMENT_SOURCES.includes(body.source))return {error:'invalid_source'};
 if(!Array.isArray(body.expectedRows)||!body.expectedRows.length||body.expectedRows.length>60)return {error:'invalid_expected_rows'};
 const rows=body.expectedRows.map(row=>({part:row?.part,source:row?.source,slot:Number.isInteger(row?.slot)?row.slot:0,status:row?.status,updatedAt:row?.updatedAt}));
 if(rows.some(row=>!['film',...CATALOG_ENRICHMENT_PARTS].includes(row.part)||!['*',...CATALOG_ENRICHMENT_SOURCES].includes(row.source)||typeof row.status!=='string'||typeof row.updatedAt!=='string'||row.updatedAt.length!==24))return {error:'invalid_expected_rows'};
 const extra=Object.keys(body).filter(key=>!['action','filmId','part','source','expectedRows','requestId'].includes(key));
 return extra.length?{error:'unknown_field'}:{action,filmId:body.filmId,part:body.part,source:body.source,expectedRows:rows,requestId:body.requestId};
}
// The owner retry of rows the owner saw. Each selected row is matched on its status and updated_at; a moved row refuses the whole request before anything is written.
async function catalogEnrichmentRetry(env,input,by,at){
 const db=env.DB;
 // a unique SERVER-SIDE token for THIS attempt (a client request id may be reused for different operations, so it is never evidence)
 const attempt=crypto.randomUUID();
 // ADR 0311: no retry of a removed Film.
 if((await FilmRemoval.removedFilmIds(env,[input.filmId])).has(input.filmId))return {status:404,body:{error:'not_found',outcome:'rejected'}};
 const stored=(await db.prepare('SELECT part,source,slot,status,updated_at,refresh_epoch,plan_epoch FROM catalog_enrichment_state WHERE film_id=?').bind(input.filmId).all()).results||[];
 const keyOf=row=>[row.part,row.source,Number(row.slot||0)].join('|');
 const byKey=new Map(stored.map(row=>[keyOf(row),row]));
 const selected=input.expectedRows.filter(row=>(input.part===undefined||row.part===input.part||row.part==='film')&&(input.source===undefined||row.source===input.source||row.source==='*'));
 if(!selected.length)return {status:409,body:{error:'stale_rows',outcome:'rejected'}};
 for(const row of selected){
  const current=byKey.get(keyOf(row));
  if(!current||current.status!==row.status||current.updated_at!==row.updatedAt)return {status:409,body:{error:'stale_rows',outcome:'rejected',filmId:input.filmId,current:stored.filter(item=>item.part!=='release').map(item=>({part:item.part,source:item.source,slot:Number(item.slot),status:item.status,updatedAt:item.updated_at}))}};
 }
 const retryable=['needs_attention','deferred_repair','identity_disagreement'];
 const targets=selected.filter(row=>retryable.includes(row.status));
 if(!targets.length)return {status:409,body:{error:'nothing_to_retry',outcome:'rejected'}};
 // THE WHOLE REQUEST IS ONE COMPARE-AND-SWAP. The first statement of the batch asserts, inside the same transaction as the effects, that EVERY selected row (targets and not) still has the status and updated_at the owner saw; the
 // existing batch fence (`film_person_cas`, a CHECK that fails the whole batch) turns a moved row into a rollback of everything, so a competing tick or retry between the read above and this batch can neither reset the other targets
 // nor advance the Film epoch for a request that was refused.
 // ONE assertion over a bound JSON array (two parameters whatever the size of the request, so the supported 60 rows stay far below the 100 variables D1 allows per statement): no selected row may lack a stored row with the status
 // and updated_at the owner saw.
 const seen=JSON.stringify(selected.map(row=>({part:row.part,source:row.source,slot:row.slot,status:row.status,updatedAt:row.updatedAt})));
 const whole="NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM catalog_enrichment_state s WHERE s.film_id=? AND s.part=json_extract(j.value,'$.part') AND s.source=json_extract(j.value,'$.source') AND s.slot=json_extract(j.value,'$.slot') AND s.status=json_extract(j.value,'$.status') AND s.updated_at=json_extract(j.value,'$.updatedAt')))";
 const statements=[db.prepare('INSERT INTO film_person_cas (id,ok) VALUES (1,(SELECT CASE WHEN EXISTS (SELECT 1 FROM film_person_cas WHERE id=1) AND ('+whole+') THEN 1 ELSE 0 END)) ON CONFLICT(id) DO UPDATE SET ok=excluded.ok').bind(seen,input.filmId)];
 // every effect is correlated to THIS request: the Film row carries the request id (`ownerRetry`) and the request's timestamp, so a readback can tell this request's commit from anybody else's
 const mark="film_json=json_set(json_remove(COALESCE(film_json,'{}'),'$.nameLink'),'$.ownerRetry',?)";
 for(const row of targets){
  if(row.part==='film')statements.push(db.prepare("UPDATE catalog_enrichment_state SET status='active',reason='check_anchors',plan_epoch=plan_epoch+1,updated_at=?,film_json=json_set(json_set(json_remove(COALESCE(film_json,'{}'),'$.nameLink'),'$.disagreement',json('null')),'$.ownerRetry',?) WHERE film_id=? AND part='film' AND source='*' AND status=? AND updated_at=?").bind(at,attempt,input.filmId,row.status,row.updatedAt));
  else statements.push(db.prepare("UPDATE catalog_enrichment_state SET status='due',reason=NULL,failures=0,transport_streak=0,failure_class=NULL,pending_since=NULL,retry_at=NULL,expected_json=CASE WHEN part='credits' THEN NULL ELSE expected_json END,refresh_epoch=refresh_epoch+1,updated_at=? WHERE film_id=? AND part=? AND source=? AND slot=? AND status=? AND updated_at=?").bind(at,input.filmId,row.part,row.source,row.slot,row.status,row.updatedAt));
 }
 // every selected part's Film also raises its plan epoch (inside the asserted transaction), so every batch of an older plan fails even with unchanged anchors
 if(!targets.some(row=>row.part==='film'))statements.push(db.prepare("UPDATE catalog_enrichment_state SET plan_epoch=plan_epoch+1,updated_at=?,"+mark+" WHERE film_id=? AND part='film' AND source='*'").bind(at,attempt,input.filmId));

 // EVIDENCE, never a guess. A returned batch is a known commit. A failed assertion is a confirmed rollback. After a failure whose answer was lost, the ONLY proof of a commit is this attempt's own token on the Film row (written in the
 // same transaction as the effects); nothing else is evidence, and the absence of the token proves nothing (an ambiguous write can still settle later, and a later writer can overwrite the marker), so the outcome is then unknown.
 const commitEvidence=list=>{const film=list.find(item=>item.part==='film');return !!film&&film.owner_retry===attempt;};
 const readState=async()=>(await db.prepare('SELECT part,source,slot,status,updated_at,refresh_epoch,plan_epoch,json_extract(film_json,\'$.ownerRetry\') AS owner_retry FROM catalog_enrichment_state WHERE film_id=?').bind(input.filmId).all()).results||[];
 const view=list=>list.filter(item=>item.part!=='release').map(item=>({part:item.part,source:item.source,slot:Number(item.slot),status:item.status,updatedAt:item.updated_at}));
 let batchError=null;
 try{await db.batch(statements);}catch(error){batchError=error;}
 if(batchError){
  // a moved row fails the assertion and the batch rolls back whole: confirmed rollback, nothing of this request was stored
  if(/CHECK constraint failed/i.test(String(batchError?.message||batchError))){
   let current=null;try{current=await readState();}catch{/* the refusal does not depend on the read */}
   return {status:409,body:{error:'stale_rows',outcome:'rejected',filmId:input.filmId,...(current?{current:view(current)}:{})}};
  }
  // any other failure: the answer was lost, so the commit is decided by the evidence above, and only by it
  let lost;try{lost=await readState();}catch{return {status:503,body:{error:'storage_unavailable',outcome:'unknown',recovery:'Reload the state: the retry may or may not have been stored.'}};}
  if(commitEvidence(lost))return {status:200,body:{ok:true,outcome:'applied',action:'retry',requestId:input.requestId,filmId:input.filmId,retried:targets.map(row=>({part:row.part,source:row.source,slot:row.slot})),readback:view(lost),note:'the answer of the write was lost; this attempt\'s own marker proves it committed'}};
  return {status:503,body:{error:'storage_unavailable',outcome:'unknown',recovery:'The retry may or may not have been stored: reload the state.',filmId:input.filmId,current:view(lost)}};
 }
 // the batch RETURNED: the whole request committed, and that fact is never re-decided by what another writer did afterwards. The readback only shows the current state, which may already be newer than this request's own effects.
 let after=null;
 try{after=await readState();}catch{/* the commit is known; only the readback is unavailable */}
 return {status:200,body:{ok:true,outcome:'applied',action:'retry',requestId:input.requestId,filmId:input.filmId,retried:targets.map(row=>({part:row.part,source:row.source,slot:row.slot})),readback:after?view(after):null,...(after?{}:{readbackUnavailable:true})}};
}

// Best-effort wake AFTER a successful owner action commits (never inside a transaction, never blocking the answer): a resume or a retry makes work runnable, and an uncertain outcome is recovered by the same kick.
async function catalogEnrichmentWake(env){
 if(typeof CatalogEnrichmentRunner==='undefined')return null;
 try{return await CatalogEnrichmentRunner.kick(env);}catch{return null;}
}

// The page names the Films of the attention rows (AIR-1157): the canonical display title, else the original title, by point reads of at most the listed ids. A failed title read leaves null and never fails the state.
async function catalogAttentionTitles(env,state){
 const ids=[...new Set((state.attention||[]).map(row=>row.filmId))];
 if(!ids.length)return state;
 let titles=new Map(),originals=new Map();
 try{titles=(await CanonicalReadModel.displayTitles(env,ids)).titles;}catch{/* the original title is shown */}
 try{originals=new Map((await env.DB.prepare('SELECT id,original_title FROM film WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).all()).results.map(row=>[row.id,row.original_title]));}catch{/* no name */}
 state.attention=state.attention.map(row=>({...row,title:titles.get(row.filmId)?.value||originals.get(row.filmId)||null}));
 return state;
}
// GET /api/admin/settings?view=attention: the read for the per-Film «Повторить» of «Панель управления». Only the bounded read: without the index it answers `index_missing` and scans nothing. `films[].rows` are the `expectedRows`
// of one retry of that Film (POST /api/admin/settings/catalog-enrichment); a Film cut by the row limit carries only the rows listed.
async function catalogAttentionFilms(env){
 if(!env.DB)return {available:false,reason:'no_database',films:null};
 const bounded=await catalogAttentionBounded(async(sql,params)=>(await env.DB.prepare(sql).bind(...params).all()).results||[]);
 if(!bounded.indexed)return {available:false,reason:'index_missing',films:null};
 if(!bounded.rows)return {available:false,reason:'read_failed',films:null};
 const {attention}=await catalogAttentionTitles(env,{attention:bounded.rows.slice(0,CATALOG_ENRICHMENT_ATTENTION_LIMIT).map(catalogAttentionRow)});
 const films=new Map();
 for(const row of attention){
  if(!films.has(row.filmId))films.set(row.filmId,{filmId:row.filmId,title:row.title??null,rows:[]});
  films.get(row.filmId).rows.push({part:row.part,source:row.source,slot:row.slot,status:row.status,reason:row.reason,failures:row.failures,updatedAt:row.updatedAt});
 }
 // AIR-1190: a Film stopped as not found names the TMDB id that is not found. A failed read leaves it out, never the list.
 try{
  const dead=[...films.values()].filter(film=>film.rows.some(row=>row.part==='core'&&row.source==='tmdb'&&row.reason==='not_found_stopped'));
  if(dead.length){
   const ids=(await env.DB.prepare("SELECT film_id,value FROM film_external_id WHERE scheme='tmdb' AND trusted=1 AND conflicting=0 AND film_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM enrichment_signal g WHERE g.kind='anchor_changed' AND g.subject=film_external_id.film_id AND g.acked_version<g.version)").bind(JSON.stringify(dead.map(film=>film.filmId))).all()).results||[];
   for(const row of ids)films.get(row.film_id).missingTmdbId=String(row.value);
  }
 }catch{/* the row is shown without the id */}
 return {available:true,films:[...films.values()],truncated:bounded.rows.length>CATALOG_ENRICHMENT_ATTENTION_LIMIT};
}
// AIR-1188: the values shown on /admin/settings. Owner only, verified in the Worker. A secret or an address answers only whether it is set; no other binding is read.
// ADR 0291 amendment 5: the thresholds, the reminder days and the programme address are the owner's to change (table `owner_setting`). `editable` carries the revision of each
// and, for a number, the value in force and its default; the address itself is never answered. An unreadable store is said, and no value is guessed.
const OWNER_SETTING_ACTION='owner_setting';
const OWNER_RULE_KEYS={'find.rating':'findRating','find.high_rating':'findHighRating','reminder.gap_days':'gapDays','reminder.anticipated_gap_days':'anticipatedGapDays'};
const ownerRuleDefault=key=>NotificationReconciler.NOTIFICATION_RULE_DEFAULTS[OWNER_RULE_KEYS[key]];
// The owner's numbers: the notification rules above and the home «Находки» block of /admin/settings, and the «Списки» limits of /admin/collections.
const ownerNumberNames=()=>({...OWNER_RULE_KEYS,...OwnerSettings.HOME_FINDS_KEYS,...OwnerSettings.COLLECTION_LIMIT_KEYS});
const ownerNumberDefault=key=>key in OWNER_RULE_KEYS?ownerRuleDefault(key):key in OwnerSettings.HOME_FINDS_KEYS?OwnerSettings.HOME_FINDS_DEFAULTS[OwnerSettings.HOME_FINDS_KEYS[key]]:OwnerSettings.COLLECTION_LIMIT_DEFAULTS[OwnerSettings.COLLECTION_LIMIT_KEYS[key]];
async function ownerSettingsState(env){
 try{return await OwnerSettings.readOwnerSettings(env);}catch{return {available:false,reason:'unreadable',rows:{}};}
}
async function adminSettingsValuesOf(env,owner){
 const text=name=>typeof env[name]==='string'?env[name].trim():'',https=name=>/^https:\/\/\S+$/.test(text(name));
 const flag=name=>FEATURE_FLAGS.find(item=>item.name===name).effective(env),username=text('LETTERBOXD_USERNAME');
 const stored=await ownerSettingsState(env),row=key=>stored.rows[key],unread=stored.reason==='unreadable';
 const effective=key=>row(key)?.value??ownerNumberDefault(key);
 const items=Object.fromEntries(Object.keys(ownerNumberNames()).map(key=>[key,{value:effective(key),default:ownerNumberDefault(key),custom:row(key)?.value!=null,revision:row(key)?.revision??0}]));
 items['epg.xml_url']={custom:row('epg.xml_url')?.value!=null,revision:row('epg.xml_url')?.revision??0};
 return {contract:'admin-settings-values/1',owner,
  set:{access:!!(text('ADMIN_ACCESS_AUD')&&text('MCP_ACCESS_TEAM_DOMAIN')),epgXmlUrl:row('epg.xml_url')?.value!=null?true:unread?null:https('EPG_XML_URL'),tmdbToken:!!text('TMDB_API_READ_ACCESS_TOKEN'),telegram:!!(text('MONITOR_TELEGRAM_BOT_TOKEN')&&text('MONITOR_TELEGRAM_CHAT_ID')),heartbeat:https('MONITOR_HEARTBEAT_URL')},
  letterboxdUsername:/^[a-zA-Z0-9_-]{1,80}$/.test(username)?username:null,
  schedule:{epg:{...OrchestrationPolicy.EPG_SCHEDULE},letterboxd:LetterboxdSlots.LETTERBOXD_SLOT_TIMES.map(time=>({...time}))},
  rules:unread?null:Object.fromEntries(Object.entries(ownerNumberNames()).map(([key,name])=>[name,effective(key)])),
  editable:stored.available?{available:true,items}:{available:false,reason:stored.reason},
  features:{monitor:flag('MONITOR'),monitorTransport:flag('MONITOR_TRANSPORT'),archiveImport:flag('LETTERBOXD_ARCHIVE_IMPORT'),personNameCheck:flag('PERSON_NAME_CHECK'),localization:flag('LIFECYCLE_LOCALIZATION')},
  technical:{footerTimeoutMs:Number(env.FOOTER_SOURCE_TIMEOUT_MS)>0?Number(env.FOOTER_SOURCE_TIMEOUT_MS):FOOTER_SOURCE_TIMEOUT_MS}};
}
// One owner change of one setting: {key, value (null: back to the default), expectedRevision}. Answers with the values read back.
async function adminSettingsWrite(request,env,url){
 if(request.headers.get('Origin')!==url.origin)return adminError('origin_not_allowed',403);
 if(request.headers.get('X-IPTV-Admin-Action')!==OWNER_SETTING_ACTION)return adminError('action_not_allowed',403);
 if(mcpMediaType(request.headers.get('Content-Type'))!=='application/json')return adminError('content_type_not_json',415);
 const access=await identityOwnerAccess(request,env);
 if(!access.ok)return adminError(access.code,access.status);
 const parsed=await identityOwnerBody(request);
 if(parsed.error)return adminError(parsed.error,400);
 const body=parsed.value,keys=body&&typeof body==='object'&&!Array.isArray(body)?Object.keys(body).sort().join():'';
 const {key,value,expectedRevision}=keys==='expectedRevision,key,value'?body:{};
 if(typeof key!=='string'||!Object.hasOwn(OwnerSettings.OWNER_SETTINGS,key)||!Number.isSafeInteger(expectedRevision)||expectedRevision<0)return adminError('invalid_request',400);
 if(value!==null&&!OwnerSettings.validOwnerSetting(key,value))return adminError('invalid_value',400);
 const before=await ownerSettingsState(env);
 if(!before.available)return adminError(before.reason,before.reason==='schema_missing'?409:503);
 if(key in OWNER_RULE_KEYS){
  const others=Object.fromEntries(Object.keys(OWNER_RULE_KEYS).map(name=>[name,before.rows[name]?.value??ownerRuleDefault(name)]));
  const other=OwnerSettings.ownerSettingConflict(key,value??ownerRuleDefault(key),others);
  if(other)return json({error:'conflicting_values',code:'conflicting_values',other,otherValue:others[other]},400);
 }
 let outcome;
 try{outcome=await OwnerSettings.writeOwnerSetting(env,{key,value,expectedRevision,by:access.by});}
 catch{return json({ok:false,outcome:'unknown'},503);}
 return json({ok:outcome==='applied',outcome:outcome==='applied'?'applied':'rejected',values:await adminSettingsValuesOf(env,access.by)},outcome==='applied'?200:409);
}
async function adminSettingsRoute(request,env,url){
 if(url.pathname==='/api/admin/settings/values'){
  if(request.method==='POST')return adminSettingsWrite(request,env,url);
  if(request.method!=='GET'&&request.method!=='HEAD')return adminError('method_not_allowed',405);
  const access=await identityOwnerAccess(request,env);
  if(!access.ok)return adminError(access.code,access.status);
  return json(await adminSettingsValuesOf(env,access.by));
 }
 if(url.pathname==='/api/admin/settings'){
  if(request.method!=='GET'&&request.method!=='HEAD')return adminError('method_not_allowed',405);
  try{return json(url.searchParams.get('view')==='attention'?await catalogAttentionFilms(env):await catalogAttentionTitles(env,await catalogEnrichmentEffective(env)));}catch{return adminError('unavailable',503);}
 }
 if(url.pathname!=='/api/admin/settings/catalog-enrichment')return adminError('not_found',404);
 if(request.method!=='POST')return adminError('method_not_allowed',405);
 if(request.headers.get('Origin')!==url.origin)return adminError('origin_not_allowed',403);
 if(request.headers.get('X-IPTV-Admin-Action')!==CATALOG_ENRICHMENT_SETTINGS_ACTION)return adminError('action_not_allowed',403);
 if(mcpMediaType(request.headers.get('Content-Type'))!=='application/json')return adminError('content_type_not_json',415);
 const access=await identityOwnerAccess(request,env);
 if(!access.ok)return adminError(access.code,access.status);
 const parsed=await identityOwnerBody(request);
 if(parsed.error)return adminError(parsed.error,400);
 const input=catalogEnrichmentRequest(parsed.value);
 if(input.error)return adminError(input.error,400);
 return catalogEnrichmentApply(env,input,access.by);
}
// The write of an already validated request by an already verified owner: shared by the route above and by /mcp/site (AIR-1091).
async function catalogEnrichmentApply(env,input,by){
 if(!env.DB)return adminError('unavailable',503);
 const at=new Date().toISOString();
 if(input.action==='retry'){const outcome=await catalogEnrichmentRetry(env,input,by,at);if(outcome.status===200||outcome.body?.outcome==='unknown')await catalogEnrichmentWake(env);return json(outcome.body,outcome.status);}
 if(typeof CatalogEnrichmentStore==='undefined')return adminError('control_unavailable',503);
 let result;
 try{result=await CatalogEnrichmentStore.changeControl(env,{action:input.action,expectedRevision:input.expectedRevision,by,at});}
 catch(error){
  if(error?.code==='catalog_enrichment_schema_missing')return adminError('schema_missing',503);
  return json({error:'storage_unavailable',outcome:'unknown',recovery:'Reload the state: the change may or may not have been stored.'},503);
 }
 if(result.outcome==='uncertain'){if(input.action==='resume')await catalogEnrichmentWake(env);return json({error:'readback_failed',outcome:'unknown',recovery:'Reload the state to see whether the change was stored.'},503);}
 if(result.outcome==='rejected')return json({ok:false,outcome:'rejected',action:input.action,requestId:input.requestId,control:result.control},409);
 if(input.action==='resume')await catalogEnrichmentWake(env);
 return json({ok:true,outcome:'applied',action:input.action,requestId:input.requestId,control:result.control});
}
