// ADR 0236 O4: the OPERATOR contract that activates the Catalog Enrichment PERSON scope. DORMANT: nothing in the Worker
// imports it and a deploy never runs it. It is executed by the owner's production operation under an exact owner GO; it
// is not reachable from any route, flag or Scheduled Task, and it starts no production instance of its own.
//   - FAIL CLOSED: `personActivationPreflight` is read-only. It refuses on an incomplete Person Enrichment schema (the
//     person tables, emitters and the portrait source table), a Film/Person authority that is not actually `open`, a
//     Canonical Person authority that is not `canonical`, a control row that is not `active`, and a person scope row
//     that is not this operator's interrupted activation. Other Film scopes may already exist. A live Catalog Enrichment
//     Film drain lease is observed (`facts.lease`) and is not a refusal: person-scope insert and bootstrap proceed while
//     control is `active`. This operator never takes, renews or releases that lease. A malformed input (impossible
//     calendar instant, a missing GO link, a combined actor longer than the column) refuses before the database is
//     read. There is no cutoff: every Person row is eligible.
//   - THE APPROVED ENVELOPE (scope revision, Film/Person generation, Canonical Person generation, control still
//     `active`) is read once and asserted INSIDE every write that makes the activation true: the person-scope insert
//     and every bootstrap page. A change at any boundary applies nothing and is reported, never adopted. A live Film
//     drain lease is not part of the envelope.
//   - ORDER (no gap): (1) person scope row (live emitters on); (2) bootstrap of existing `person` rows into
//     `person_admitted` with cause `bootstrap`; (3) the wake of already-runnable work; (4) readback. The shared control
//     stays `active` (Film enrichment already runs); this operator never flips inactive→active and never pauses.
//   - OUTCOMES are never rounded up: `refused` (nothing written by this call), `stopped` (the person scope and/or
//     bootstrap effects exist, bootstrap is not done; the same call resumes), `uncertain` (a write was sent and its
//     outcome could not be read back), `activated` (the person scope is enabled under this operator with a done
//     bootstrap), `noop` (already enabled, bootstrap done).
//   - WAKE: after the person scope is confirmed the operator wakes the drainer through the EXISTING protocol
//     (`hasRunnable`, then `kick`). A REST binding has no Workflow, so the wake is `deferred` and the reconcile cron
//     is the safety net. A failed or deferred wake leaves the activation applied. A repeated call is a `noop` and wakes
//     again.
// It enables no other scope, sets no feature flag, creates no Scheduled Task, runs no AI and delivers no cron. Pause is
// the existing stop control (`POST /api/admin/settings/catalog-enrichment`), never a code rollback. Merging this module
// authorizes nothing.
import {failed,many,one,database,readAuthority} from './film-person-authority.js';
import {readControl,LEASE_PROJECTION} from './catalog-enrichment-store.js';
import {hasRunnable,kick} from './catalog-enrichment-workflow.js';
import {reconcilePerson} from './person-enrichment-executor.js';
import {personExecutorSelected} from './person-enrichment-lane.js';

export const ACTIVATION_SCOPE='person';
export const MIN_SCHEMA_VERSION=79;
export const BOOTSTRAP_PAGE=50;
export const BOOTSTRAP_MAX_PAGES=20;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const GO_REFERENCE=/^https:\/\/[^\s]{8,300}$/;
const TABLES=['enrichment_signal','catalog_enrichment_scope','catalog_enrichment_control','person_enrichment_state','person','person_redirect','canonical_person_authority','film_person_authority','projection_run','person_portrait_source','canonical_write_receipt'];
const TRIGGERS=['person_enrichment_admitted','catalog_enrichment_scope_fence_insert'];
const absent=error=>/no such (table|column)/i.test(String(error?.cause?.message||error?.message||error));
const instant=value=>typeof value==='string'&&ISO.test(value)&&!Number.isNaN(Date.parse(value))&&new Date(value).toISOString()===value;
const ACTOR_LIMIT=200;
const actor=(by,goReference)=>`${by} go:${goReference}`;

export function timeProblems(at){
 const problems=[];
 if(!instant(at))problems.push('invalid_time');
 return problems;
}
export function activePersonConfigurationReasons(scopes){
 const reasons=[];
 const own=scopes.find(row=>row.scope===ACTIVATION_SCOPE);
 if(!own){reasons.push('scope_missing');return reasons;}
 if(Number(own.activated)!==1||Number(own.enabled)!==1)reasons.push('scope_not_enabled');
 if((own.cutoff_at??own.cutoffAt)!=null)reasons.push('scope_cutoff_present');
 if((own.bootstrap_state??own.bootstrapState)!=='done')reasons.push('bootstrap_not_done');
 return reasons;
}
function validInput({by,at,goReference}){
 const problems=timeProblems(at);
 if(typeof goReference!=='string'||!GO_REFERENCE.test(goReference))problems.push('go_reference_missing');
 if(typeof by!=='string'||!by||by.length>120)problems.push('invalid_operator');
 else if(typeof goReference==='string'&&GO_REFERENCE.test(goReference)&&actor(by,goReference).length>ACTOR_LIMIT)problems.push('actor_too_long');
 return problems;
}

const scopeView=row=>({scope:row.scope,activated:Number(row.activated),enabled:Number(row.enabled),cutoffAt:row.cutoff_at??null,bootstrapState:row.bootstrap_state,revision:Number(row.revision)});
const SCOPE_SQL='SELECT scope,activated,enabled,cutoff_at,bootstrap_state,bootstrap_cursor,revision,updated_at FROM catalog_enrichment_scope ORDER BY scope';
const PERSON_SCOPE_SQL="SELECT scope,activated,enabled,cutoff_at,bootstrap_state,bootstrap_cursor,revision,updated_at FROM catalog_enrichment_scope WHERE scope='person'";
// authority open at the generation read; Canonical Person canonical at its generation. A live Film drain lease is not a
// write fence: insert and bootstrap must succeed while the shared control is `active`. Parameters: filmPerson generation, person generation.
const READINESS=`EXISTS (SELECT 1 FROM film_person_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?) AND EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND mode='canonical' AND generation=?)`;
const INSERT_SCOPE=`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,bootstrap_state,bootstrap_cursor,revision,updated_at) SELECT 'person',1,1,NULL,'none',NULL,1,? WHERE ${READINESS} AND EXISTS (SELECT 1 FROM catalog_enrichment_control WHERE id=1 AND state='active' AND revision=?) AND NOT EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE scope='person')`;

export async function personActivationPreflight(env,{now=new Date().toISOString()}={}){
 const handle=database(env);
 if(!handle)throw failed('film_person_unavailable');
 const problems=[],facts={resume:false};
 try{
  const version=(await one(handle,'SELECT version FROM schema_contract WHERE id=1'))?.version;
  facts.schemaVersion=version==null?null:Number(version);
  const present=new Set((await many(handle,"SELECT name FROM sqlite_master WHERE type='table' AND name IN ("+TABLES.map(()=>'?').join(',')+")",TABLES)).map(row=>row.name));
  const triggers=new Set((await many(handle,"SELECT name FROM sqlite_master WHERE type='trigger' AND name IN ("+TRIGGERS.map(()=>'?').join(',')+")",TRIGGERS)).map(row=>row.name));
  facts.missingTables=TABLES.filter(name=>!present.has(name));
  facts.missingTriggers=TRIGGERS.filter(name=>!triggers.has(name));
  facts.personAdmittedTrigger=triggers.has('person_enrichment_admitted');
  if(!(facts.schemaVersion>=MIN_SCHEMA_VERSION)||facts.missingTables.length||facts.missingTriggers.length){problems.push('schema_not_applied');return {ok:false,problems,facts};}
  try{
   const gate=await readAuthority(env);
   facts.filmPersonMarker={state:gate.state,generation:gate.generation};
   if(gate.open!==true||gate.state!=='open')problems.push('film_person_marker_not_open');
  }catch{facts.filmPersonMarker={state:'unreadable',generation:null};problems.push('film_person_marker_not_open');}
  try{
   const person=await one(handle,'SELECT mode,generation FROM canonical_person_authority WHERE id=1');
   facts.personAuthority=person?{mode:person.mode,generation:Number(person.generation)}:{mode:null,generation:null};
   if(!person||person.mode!=='canonical')problems.push('person_authority_not_canonical');
  }catch{facts.personAuthority={mode:'unreadable',generation:null};problems.push('person_authority_not_canonical');}
  const lease=await one(handle,'SELECT lease_id,lease_until FROM projection_run WHERE projection=?',[LEASE_PROJECTION]);
  facts.lease=lease?.lease_id&&lease.lease_until&&lease.lease_until>now?{until:lease.lease_until}:null;
  const control=await readControl(env);
  facts.control={state:control.state,present:control.present,generation:control.generation,revision:control.revision};
  const scopes=await many(handle,SCOPE_SQL);
  facts.scopes=scopes.map(scopeView);
  const own=scopes.find(row=>row.scope===ACTIVATION_SCOPE);
  if(control.state!=='active')problems.push('control_not_active');
  else if(own){
   if(Number(own.activated)===1&&Number(own.enabled)===1&&own.cutoff_at==null)facts.resume=own.bootstrap_state!=='done';
   else problems.push('scope_already_present');
  }
 }catch(error){
  if(absent(error)){problems.push('schema_not_applied');return {ok:false,problems,facts};}
  throw failed('film_person_unavailable',error);
 }
 return {ok:problems.length===0,problems,facts};
}

async function wake(env,{kick:inject=null}){
 // ADR 0290: a selected Person executor is woken by its own reconcile
 if(!inject&&env?.PERSON_ENRICHMENT_WORKFLOW&&await personExecutorSelected(env).catch(()=>false)){
  const r=await reconcilePerson(env);
  return r.result==='created'||r.result==='running'?{outcome:'kicked',mode:r.result}:{outcome:'not_kicked',reason:r.reason??r.result};
 }
 const send=inject||(env?.CATALOG_ENRICHMENT_WORKFLOW?()=>kick(env):null);
 if(!send)return {outcome:'deferred',reason:'no_workflow_binding'};
 try{
  if(!inject&&!await hasRunnable(env,{now:new Date().toISOString()}))return {outcome:'nothing_runnable'};
  const result=await send();
  return result?.kicked?{outcome:'kicked',mode:result.mode??null}:{outcome:'not_kicked',reason:result?.reason??'unknown'};
 }catch(error){return {outcome:'failed',reason:String(error?.message||error).slice(0,200)};}
}

async function finish(env,{outcome,effects,deps,extra={}}){
 return {outcome,effects,wake:await wake(env,deps),...extra,...(await readPersonActivation(env))};
}

async function readPersonScope(env){
 return one(database(env),PERSON_SCOPE_SQL);
}

// One keyset page over `person` by id. Live emitters are already on; overlap with a causal `person_admitted` is
// `ON CONFLICT DO NOTHING` so a Person created during the bootstrap keeps its live-tail cause (`new`), never
// rewritten as history. Every write of the page asserts the pin and the readiness extra.
async function bootstrapPage(env,{at,pageSize,pin,extra}){
 const handle=database(env);
 const row=await readPersonScope(env);
 if(!row||Number(row.activated)!==1||Number(row.enabled)!==1)return {outcome:'stopped',reason:'scope_not_enabled',committed:false,rows:0,cursor:row?.bootstrap_cursor??null,state:row?.bootstrap_state??'none'};
 if(Number(row.revision)!==pin.revision||(row.cutoff_at??null)!==null)return {outcome:'stopped',reason:'configuration_changed',committed:false,rows:0,cursor:row.bootstrap_cursor??null,state:row.bootstrap_state};
 if(row.bootstrap_state==='done')return {outcome:'done',committed:false,rows:0,cursor:row.bootstrap_cursor??null,state:'done'};
 const revision=Number(row.revision),cursor=row.bootstrap_cursor??null;
 const page=await many(handle,'SELECT id FROM person WHERE id>? ORDER BY id LIMIT ?',[cursor??'',pageSize]);
 const last=page.length?page[page.length-1].id:cursor;
 const done=page.length<pageSize;
 const fence="EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE scope='person' AND revision=? AND cutoff_at IS NULL AND activated=1 AND enabled=1 AND bootstrap_state IN ('none','running') AND bootstrap_cursor IS ?)";
 const fenceParams=[revision,cursor];
 const readiness=` AND (${extra.sql})`,readinessParams=extra.params;
 const statements=page.map(item=>[`INSERT INTO enrichment_signal (kind,subject,source,part,version,acked_version,state,cause_ref,armed_at,attempts) SELECT 'person_admitted',?,'','',1,0,'pending','bootstrap',?,0 WHERE ${fence}${readiness} ON CONFLICT (kind,subject,source,part) DO NOTHING`,[item.id,at,...fenceParams,...readinessParams]]);
 statements.push([`UPDATE catalog_enrichment_scope SET bootstrap_cursor=?,bootstrap_state=?,updated_at=? WHERE scope='person' AND revision=? AND cutoff_at IS NULL AND activated=1 AND enabled=1 AND bootstrap_state IN ('none','running') AND bootstrap_cursor IS ?${readiness}`,[last,done?'done':'running',at,revision,cursor,...readinessParams]]);
 await handle.batch(statements.map(([sql,params])=>handle.prepare(sql).bind(...params)));
 const after=await readPersonScope(env);
 const advanced=(after?.bootstrap_cursor??null)===(last??null)&&after?.bootstrap_state===(done?'done':'running');
 const unchanged=Number(after?.revision)===revision;
 const committed=advanced&&((last??null)!==(cursor??null)||(done?'done':'running')!==row.bootstrap_state);
 if(!advanced||!unchanged)return {outcome:'stopped',reason:!unchanged?'revision_moved':'cursor_moved',committed,rows:advanced?page.length:0,cursor:after?.bootstrap_cursor??null,state:after?.bootstrap_state??'none'};
 return {outcome:done?'done':'advanced',committed,rows:page.length,cursor:last,state:done?'done':'running'};
}

async function runPersonBootstrap(env,{at,pageSize=BOOTSTRAP_PAGE,maxPages=BOOTSTRAP_MAX_PAGES,pin,extra}){
 let pages=0,rows=0,committed=0,last={outcome:'advanced',cursor:null,state:'none'};
 while(pages<maxPages){
  last=await bootstrapPage(env,{at,pageSize,pin,extra});
  rows+=last.rows;
  if(last.committed)committed++;
  if(last.outcome==='stopped')break;
  pages++;
  if(last.outcome==='done')break;
 }
 return {outcome:last.outcome,pages,rows,committed,cursor:last.cursor,state:last.state,...(last.reason?{reason:last.reason}:{})};
}

export async function activatePerson(env,{by,at,goReference,maxPages=BOOTSTRAP_MAX_PAGES,pageSize=BOOTSTRAP_PAGE}={},deps={}){
 const effects={scopeInserted:false,bootstrapRows:0,bootstrapPages:0};
 const input=validInput({by,at,goReference});
 if(input.length)return {outcome:'refused',effects,problems:input};
 const handle=database(env);
 const before=await readControl(env);
 if(before.tables===false)return {outcome:'refused',effects,problems:['schema_not_applied']};

 if(before.state==='active'){
  const scopes=await many(handle,SCOPE_SQL);
  const reasons=activePersonConfigurationReasons(scopes);
  if(!reasons.length)return finish(env,{outcome:'noop',effects,deps,extra:{reason:'already_active',operator:actor(by,goReference)}});
 }

 const preflight=await personActivationPreflight(env,{now:at});
 if(!preflight.ok)return {outcome:'refused',effects,problems:preflight.problems,facts:preflight.facts};
 const filmPersonGeneration=preflight.facts.filmPersonMarker.generation;
 const personGeneration=preflight.facts.personAuthority.generation;
 const approvedRevision=preflight.facts.resume?preflight.facts.scopes.find(row=>row.scope===ACTIVATION_SCOPE).revision:1;
 const notes={};

 if(!preflight.facts.resume){
  let sendError=null;
  try{await handle.batch([handle.prepare(INSERT_SCOPE).bind(at,filmPersonGeneration,personGeneration,before.revision)]);}catch(error){sendError=error;}
  let own;
  try{own=await readPersonScope(env);}catch{return {outcome:'uncertain',effects:{...effects,scopeInserted:'unknown'},reason:'scope_outcome_unknown'};}
  if(!own){
   if(sendError)throw failed('film_person_unavailable',sendError);
   return {outcome:'refused',effects,problems:['scope_not_written'],...(await readPersonActivation(env))};
  }
  const ours=Number(own.revision)===1&&Number(own.activated)===1&&Number(own.enabled)===1&&own.cutoff_at==null&&own.bootstrap_state==='none'&&own.bootstrap_cursor==null&&own.updated_at===at;
  if(!ours)return {outcome:'stopped',effects:{...effects,scopeInserted:'unknown'},reason:'scope_changed_after_insert',...(await readPersonActivation(env))};
  effects.scopeInserted=true;
  if(sendError)notes.scopeNote='scope_insert_reply_lost';
 }else{
  const row=await readPersonScope(env);
  if(!row||Number(row.revision)!==approvedRevision||row.cutoff_at!=null||Number(row.activated)!==1||Number(row.enabled)!==1)return {outcome:'stopped',effects,reason:'configuration_changed',...(await readPersonActivation(env))};
 }

 const pin={revision:approvedRevision};
 const extra={sql:READINESS,params:[filmPersonGeneration,personGeneration]};
 const bootstrap=await runPersonBootstrap(env,{at,pageSize,maxPages,pin,extra});
 effects.bootstrapRows=bootstrap.rows;
 effects.bootstrapPages=bootstrap.committed;
 if(bootstrap.outcome!=='done')return {outcome:'stopped',effects,reason:bootstrap.reason||'bootstrap_incomplete',bootstrap,...(await readPersonActivation(env))};
 return finish(env,{outcome:'activated',effects,deps,extra:{bootstrap,operator:actor(by,goReference),...notes}});
}

export async function readPersonActivation(env){
 const handle=database(env);
 const control=await readControl(env);
 const scopes=await many(handle,SCOPE_SQL);
 const own=scopes.find(row=>row.scope===ACTIVATION_SCOPE);
 const signals=await many(handle,"SELECT kind,state,COUNT(*) AS n FROM enrichment_signal WHERE kind IN ('person_admitted','person_changed') GROUP BY kind,state ORDER BY kind,state");
 let personCount=null,personAuthority=null;
 try{personCount=Number((await one(handle,'SELECT COUNT(*) AS n FROM person'))?.n||0);}catch{personCount=null;}
 try{
  const row=await one(handle,'SELECT mode,generation FROM canonical_person_authority WHERE id=1');
  personAuthority=row?{mode:row.mode,generation:Number(row.generation)}:null;
 }catch{personAuthority=null;}
 const bootstrapped=own?Number((await one(handle,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='person_admitted' AND cause_ref='bootstrap'"))?.n||0):null;
 return {
  control:{state:control.state,generation:control.generation,revision:control.revision,updatedBy:control.updatedBy},
  scopes:scopes.map(scopeView),
  personScope:own?scopeView(own):null,
  personAuthority,
  signals:signals.map(row=>({kind:row.kind,state:row.state,count:Number(row.n)})),
  personCount,
  bootstrapSignals:bootstrapped,
  personScopeEnabled:!!own&&Number(own.activated)===1&&Number(own.enabled)===1
 };
}
