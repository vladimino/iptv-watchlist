#!/usr/bin/env node
// Owner-only operator of Canonical Person O3 (AIR-764, ADR 0236 decision 11 steps 6-7, ADR 0242, ADR 0253): the atomic authority
// transition. O3 flips ONE marker, canonical_person_authority.mode legacy -> canonical (generation +1), creates no claim (ADR 0242:
// claims are already a derived shadow) and pauses no writer. DORMANT until the owner's operation-specific GO: merging this file
// authorizes no production read or write. Every write command requires --confirm <command>, --at <ISO time> and
// --operator-sha256 <SHA-256 of this exact file> (printed by --status).
//
//   --status     strictly read-only: the authority marker, the operator pin and the consumer readiness registry.
//   --preflight  strictly read-only on production: verifies the retained V1 artifact against the Controller-accepted
//                evidence anchor (verifyRetained), copies it to a fresh private working copy (the original is never
//                opened for writing), follows the causal delta since its terminal fence with the V1 closure rules
//                (refreshWorkingCopy), revalidates the WHOLE working copy offline (O2 validation: claims parity,
//                validation SQL, losslessness against the O2 facts), replays the real S7 reader for every holder the
//                delta touched and grounds those holders and their keys live; a fence that moved during that work is
//                followed again (bounded rounds). It writes a plan file naming the validated watermark: the exact
//                Person/Film revision fingerprint, the markers and the per-table counts, and the authority generation.
//   --cutover    ONE D1 batch: CAS on the authority (legacy, the planned generation), on the validated revision
//                fingerprint (count and sum per kind; revisions only increase and rows are never deleted, so equal
//                count+sum means no revision moved), on every other marker and on every captured table count, then
//                the mode flip. Any writer that committed after the validated watermark fails the batch whole:
//                nothing is written, the result is o3_cas_failed and the next step is a new --preflight (bounded
//                delta), never a retry of the same plan. Readback: mode/generation, fingerprint and claims unchanged.
//   --rollback   ONE D1 batch: canonical -> legacy (generation +1) under a CAS on the generation it names. Every write
//                after O3 already exists in both shapes (the writers keep the legacy compatibility projection in the
//                same batch), so the rollback loses no post-switch write; it is its own owner-approved operation.
//
// Every in-flight writer batch asserts the authority mode/generation it read, so a batch planned before the flip fails
// closed after it and re-reads; no blanket writer pause and no Film pause. Code rollback does not revert D1. See
// docs/runbooks/canonical-person-reconciliation.md.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';
import {pacedFetch,runValidation} from './canonical-person-o2-production.mjs';
import {EXTRACT_TABLES,counted,fenceDiff,ground,loadO2State,readFence,readOnlyFetch,replayHolder} from './canonical-person-v1-parity.mjs';
import {RetainedRefusal,currentCompatibility,discardWorkingCopy,openWorkingCopy,refreshWorkingCopy} from './canonical-person-v1-retained.mjs';
import {stableJson,validKey} from '../src/canonical-person-key.js';
import {fenced} from '../src/canonical-mutations.js';
import {claimMapOf,RECONCILIATION_CLAIMS_SQL} from '../src/domain/canonical-person-reconciliation.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const OPERATOR_PATH=path.join(ROOT,'scripts/canonical-person-o3-production.mjs');
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const operatorSha256=(bytes=fs.readFileSync(OPERATOR_PATH))=>sha256(bytes);
export const O3_CONTRACT='canonical-person-o3-plan/1';
export const DEFAULT_MAX_ROUNDS=3;
export const DEFAULT_WITNESS_CAP=60;
const stop=(reason,details)=>new OperatorStop(reason,1,details);
const HEX64=/^[0-9a-f]{64}$/,HEX40=/^[0-9a-f]{40}$/,ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const rowsOf=async(binding,text,params=[])=>(await binding.prepare(text).bind(...params).all()).results;

// ---- consumer readiness: what the flip activates, and whether it is wired to act on it ----
// The mode is read by the Person writers (each batch asserts the mode/generation it read) and by the 0058 second-owner triggers. A consumer that
// should switch with the authority but does not read it would leave the legacy answer in place after O3; the cutover refuses until every entry is
// ready. tests/canonical-person-o3-production.mjs pins this registry against the code (a newly wired reader must update it).
export const CONSUMERS=Object.freeze([
 Object.freeze({id:'person_writers',kind:'writer',ready:true,basis:'every Person writer batch asserts the authority mode/generation it read and keeps writing the legacy shape and the shadow in the same batch (compatibility projection, rollback retains post-switch writes)'}),
 Object.freeze({id:'claim_enforcement',kind:'schema',ready:true,basis:'migration 0058 second-owner and duplicate-native triggers are gated on mode=canonical; claims already exist as the derived shadow, none is created at the flip'}),
 Object.freeze({id:'person_reader',kind:'reader',ready:false,basis:'src/canonical-person-reader.js (S7) serves no read route: its only runtime importer is the dormant O4 Person Enrichment lane (scope off); no user-facing Person read switches to the canonical model on mode, so the flip would not move read authority'}),
]);
export function consumerReadiness(consumers=CONSUMERS){
 const blockers=consumers.filter(item=>item.ready!==true).map(item=>({id:item.id,kind:item.kind,basis:item.basis}));
 return {ready:blockers.length===0,consumers:consumers.map(({id,kind,ready})=>({id,kind,ready:ready===true})),blockers};
}

// ---- the validated watermark and its SQL CAS ----
export async function readAuthority(binding){
 const rows=await rowsOf(binding,'SELECT mode,generation FROM canonical_person_authority WHERE id=1');
 if(rows.length!==1)throw stop('o3_authority_unreadable');
 return {mode:rows[0].mode,generation:Number(rows[0].generation)};
}
export function fingerprintOf(fence){
 const of=map=>{let n=0,s=0;for(const value of Object.values(map)){n++;s+=value;}if(!Number.isSafeInteger(s))throw stop('o3_fingerprint_overflow');return {n,s};};
 return {person:of(fence.revisions.person),film:of(fence.revisions.film)};
}
const FINGERPRINT_SQL="SELECT kind,COUNT(*) AS n,COALESCE(SUM(revision),0) AS s FROM canonical_revision WHERE kind IN ('person','film') GROUP BY kind";
export async function readFingerprint(binding){
 const out={person:{n:0,s:0},film:{n:0,s:0}};
 for(const row of await rowsOf(binding,FINGERPRINT_SQL))out[row.kind]={n:Number(row.n),s:Number(row.s)};
 return out;
}
const countSql=spec=>'(SELECT COUNT(*) FROM '+spec.name+(spec.where?' WHERE '+spec.where:'')+')=?';
// Every marker except the one O3 changes, compared with what the plan validated (row equality of the exact marker rows the fence reads).
function markerAssertions(markers){
 const out=[];
 const fpa=markers.filmPerson?.[0],fpb=markers.filmBaseline?.[0],own=markers.owner?.[0],sc=markers.schemaContract?.[0];
 if(!fpa||!fpb||!own||!sc)throw stop('o3_plan_markers_incomplete');
 out.push(["EXISTS (SELECT 1 FROM film_person_authority WHERE id=1 AND mode IS ? AND cutover IS ? AND generation IS ?)",[fpa.mode,fpa.cutover,fpa.generation]]);
 out.push(["EXISTS (SELECT 1 FROM film_person_baseline WHERE id=1 AND state IS ? AND reference IS ? AND updated_at IS ?)",[fpb.state,fpb.reference,fpb.updated_at]]);
 out.push(["EXISTS (SELECT 1 FROM owner_review_authority WHERE id=1 AND mode IS ? AND generation IS ? AND writes IS ?)",[own.mode,own.generation,own.writes]]);
 out.push(["EXISTS (SELECT 1 FROM schema_contract WHERE id=1 AND version IS ?)",[sc.version]]);
 return out;
}
export function cutoverStatements(plan,{at}){
 const v=plan.validated,g=plan.authority.generation;
 const conditions=[
  ["EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND mode='legacy' AND generation=?)",[g]],
  ["(SELECT COUNT(*) FROM canonical_revision WHERE kind='person')=? AND (SELECT COALESCE(SUM(revision),0) FROM canonical_revision WHERE kind='person')=?",[v.fingerprint.person.n,v.fingerprint.person.s]],
  ["(SELECT COUNT(*) FROM canonical_revision WHERE kind='film')=? AND (SELECT COALESCE(SUM(revision),0) FROM canonical_revision WHERE kind='film')=?",[v.fingerprint.film.n,v.fingerprint.film.s]],
  ...markerAssertions(v.markers),
  ...EXTRACT_TABLES.map(spec=>[countSql(spec),[v.counts[spec.name]]]),
 ];
 return [
  ...conditions.map(([condition,params])=>[fenced.assertSql(condition),params]),
  ["UPDATE canonical_person_authority SET mode='canonical',generation=generation+1,updated_at=? WHERE id=1 AND mode='legacy' AND generation=?",[at,g]],
  [fenced.assertSql('changes()=1'),[]],
 ];
}
export function rollbackStatements({expectedGeneration,at}){
 return [
  [fenced.assertSql("EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND mode='canonical' AND generation=?)"),[expectedGeneration]],
  ["UPDATE canonical_person_authority SET mode='legacy',generation=generation+1,updated_at=? WHERE id=1 AND mode='canonical' AND generation=?",[at,expectedGeneration]],
  [fenced.assertSql('changes()=1'),[]],
 ];
}

// ---- the delta closure: every holder a moved Person/Film or a changed claim touches ----
async function affectedOf(db,{persons,films,claimsBefore}){
 const holders=new Set(),keys=new Set();
 const membership=new Map((await rowsOf(db,'SELECT record_id,person_id FROM person_record')).map(row=>[row.record_id,row.person_id]));
 const holderIds=new Set(membership.values());
 const redirect=new Map((await rowsOf(db,'SELECT from_id,to_person_id FROM person_redirect')).map(row=>[row.from_id,row.to_person_id]));
 const holderOf=id=>{let current=id;for(let hop=0;hop<8&&!holderIds.has(current)&&redirect.has(current);hop++)current=redirect.get(current);return holderIds.has(current)?current:null;};
 for(const id of persons){const h=holderOf(id);if(h)holders.add(h);}
 for(const film of films)for(const row of await rowsOf(db,'SELECT DISTINCT r.person_id AS person_id FROM film_person_credit_record c JOIN person_record r ON r.record_id=c.record_id WHERE c.film_id=?',[film]))holders.add(row.person_id);
 const claimsAfter=claimMapOf(await rowsOf(db,RECONCILIATION_CLAIMS_SQL));
 for(const token of new Set([...Object.keys(claimsBefore),...Object.keys(claimsAfter)])){
  if(claimsBefore[token]===claimsAfter[token])continue;
  keys.add(token);
  for(const id of [claimsBefore[token],claimsAfter[token]]){const h=id&&holderOf(id);if(h)holders.add(h);}
 }
 for(const holder of holders)for(const row of await rowsOf(db,'SELECT scheme,value FROM person_key_claim WHERE person_id=?',[holder]))keys.add(row.scheme+':'+row.value);
 return {holders:[...holders].sort(),keys:[...keys].sort()};
}
async function holderCounts(db,holders){
 const counts=new Map();
 for(const id of holders){
  const [films]=await rowsOf(db,'SELECT COUNT(DISTINCT c.film_id) AS n FROM film_person_credit_record c JOIN person_record r ON r.record_id=c.record_id WHERE r.person_id=?',[id]);
  const [aliases]=await rowsOf(db,'SELECT COUNT(*) AS n FROM person_record_alias a JOIN person_record r ON r.record_id=a.record_id WHERE r.person_id=?',[id]);
  counts.set(id,{films:Number(films.n),aliases:Number(aliases.n)});
 }
 return counts;
}
const keyClass=token=>/^(tmdb_person|letterboxd_person):/.test(token)?'native_key':'bridge_key';

// ---- preflight (read-only on production) ----
export async function preflight({live,retained,o2,workDir,consumers=CONSUMERS,maxRounds=DEFAULT_MAX_ROUNDS,witnessCap=DEFAULT_WITNESS_CAP,now=()=>new Date().toISOString(),sleep,progress=()=>{}}){
 const prod=counted(live);
 const authority=await readAuthority(prod.binding);
 if(authority.mode!=='legacy')throw stop('o3_authority_not_legacy',{mode:authority.mode,generation:authority.generation});
 let working;
 try{working=await openWorkingCopy({dir:retained.dir,workDir,acceptedEvidenceSha256:retained.acceptedEvidenceSha256,reportFile:retained.reportFile,expected:retained.expected});}
 catch(error){if(error instanceof RetainedRefusal)throw stop(error.reason,error.details);throw error;}
 try{
  const claimsBefore=claimMapOf(await rowsOf(working.db,RECONCILIATION_CLAIMS_SQL));
  const touched={persons:new Set(),films:new Set()};
  const rounds=[];
  let validation,affected,replay,grounded;
  for(let round=1;;round++){
   if(round>maxRounds)throw stop('o3_delta_not_converged',{rounds});
   let refreshed;
   try{refreshed=await refreshWorkingCopy({live:prod.binding,working,freshFence:await readFence(prod.binding,{now}),now,reason:'o3_delta_moved'});}
   catch(error){if(error instanceof RetainedRefusal)throw stop(error.reason,error.details);throw error;}
   for(const id of refreshed.touched.persons)touched.persons.add(id);
   for(const id of refreshed.touched.films)touched.films.add(id);
   // the whole working copy against the O2 contract: claims parity (derived = stored, exact), validation SQL, lossless facts vs the O2 facts
   const checked=await runValidation(working.db,{factsBefore:o2.factsBefore,now});
   validation={ok:checked.ok,complete:checked.complete,failed:checked.checks.filter(check=>!check.ok).map(check=>check.name),violations:checked.violations,competingClaims:checked.competingClaims,factsComparison:checked.factsComparison};
   if(!checked.ok)throw stop('o3_validation_failed',validation);
   affected=await affectedOf(working.db,{persons:[...touched.persons],films:[...touched.films],claimsBefore});
   const env={DB:working.db};
   replay={holders:affected.holders.length,unserved:[]};
   for(const id of affected.holders){const out=await replayHolder(env,id);if(out.unserved)replay.unserved.push(out.unserved);}
   if(replay.unserved.length)throw stop('o3_reader_unserved',{count:replay.unserved.length,sample:replay.unserved.slice(0,20)});
   const counts=await holderCounts(working.db,affected.holders);
   const witnesses=[...affected.holders.map(id=>({class:(counts.get(id)?.films??0)>0?'merged':'singleton',id})),...affected.keys.filter(token=>{const at=token.indexOf(':');return validKey(token.slice(0,at),token.slice(at+1));}).map(token=>({class:keyClass(token),id:token}))];
   if(witnesses.length>witnessCap)throw stop('o3_delta_too_large',{witnesses:witnesses.length,cap:witnessCap});
   grounded=witnesses.length?await ground({live:prod.binding,replica:working.db,witnesses,counts,sleep,progress}):null;
   if(grounded&&grounded.failures.length)throw stop('o3_grounding_failed',{failures:grounded.failures.slice(0,20).map(({class:c,id,call,reason})=>({class:c,id,call,reason})),count:grounded.failures.length});
   const closing=await readFence(prod.binding,{now});
   const diff=fenceDiff(working.reflected,closing);
   rounds.push({round,changed:refreshed.changed,touchedPersons:refreshed.touched.persons.length,touchedFilms:refreshed.touched.films.length,affectedHolders:affected.holders.length,witnessCalls:grounded?grounded.observed.attempted:0,closingMoved:diff.moved});
   if(!diff.moved)break;
  }
  const fence=working.reflected;
  const personAuthority=fence.markers.personAuthority?.[0];
  if(!personAuthority||personAuthority.mode!=='legacy'||Number(personAuthority.generation)!==authority.generation)throw stop('o3_authority_moved');
  const plan={
   contract:O3_CONTRACT,operatorSha256:operatorSha256(),
   retained:{evidenceSha256:working.evidenceSha256,manifestBodySha256:working.manifestBodySha256,fileSha256:working.fileSha256},
   o2:{baselineFileSha256:o2.baselineFileSha256,factsFileSha256:o2.factsFileSha256},
   authority:{mode:'legacy',generation:authority.generation},
   validated:{at:fence.at,fingerprint:fingerprintOf(fence),personDigest:fence.personDigest,filmDigest:fence.filmDigest,markersDigest:fence.markersDigest,countsDigest:fence.countsDigest,markers:fence.markers,counts:fence.counts},
   delta:{rounds,touchedPersons:touched.persons.size,touchedFilms:touched.films.size,affectedHolders:affected.holders.length,affectedKeys:affected.keys.length,readerReplayed:replay.holders},
   validation,
   grounding:grounded?{calls:grounded.observed.attempted,observed:grounded.observed.observed,failures:0,recordsSha256:sha256(stableJson(grounded.records))}:{calls:0,observed:0,failures:0,note:'no holder moved since the retained V1: its grounding stands'},
   consumers:consumerReadiness(consumers),
  };
  return {operation:'preflight',writes:false,writeState:'none',production:{logicalStatements:prod.counts.statements,rowsRead:prod.counts.rows,writes:0},plan,planSha256:sha256(stableJson(plan))};
 }finally{discardWorkingCopy(working);}
}

// ---- cutover and rollback (one batch each) ----
function validatePlan(plan,planSha256){
 if(!HEX64.test(planSha256||'')||sha256(stableJson(plan))!==planSha256)throw stop('o3_plan_digest_mismatch');
 if(plan?.contract!==O3_CONTRACT)throw stop('o3_plan_contract_incompatible');
 if(plan.operatorSha256!==operatorSha256())throw stop('o3_plan_operator_mismatch');
 if(plan.authority?.mode!=='legacy'||!Number.isSafeInteger(plan.authority?.generation))throw stop('o3_plan_invalid',{field:'authority'});
 if(plan.validation?.ok!==true||plan.grounding?.failures!==0)throw stop('o3_plan_invalid',{field:'validation'});
 for(const spec of EXTRACT_TABLES)if(!Number.isSafeInteger(plan.validated?.counts?.[spec.name]))throw stop('o3_plan_invalid',{field:'counts'});
 return plan;
}
const casFailed=error=>/CHECK constraint failed|film_person_cas/i.test(String(error?.message??''))||/CHECK constraint failed/i.test(String(error?.cause?.message??''));
async function writeBatch(binding,statements,ctx,reason){
 ctx.track('unknown');
 try{await binding.batch(statements.map(([text,params])=>binding.prepare(text).bind(...params)));}
 catch(error){
  if(error instanceof OperatorStop)throw error;
  if(casFailed(error)){ctx.track('none');throw stop(reason,{next:'run a new --preflight (bounded delta); the plan is stale',writes:0});}
  throw stop(reason+'_uncertain',{code:error?.code??'error'});
 }
 ctx.track('committed');
}
export async function cutover({binding,plan,planSha256,at,consumers=CONSUMERS,ctx={track:()=>{}}}){
 validatePlan(plan,planSha256);
 const readiness=consumerReadiness(consumers);
 if(!readiness.ready)throw stop('o3_consumers_not_ready',{blockers:readiness.blockers});
 const claimsBefore=(await rowsOf(binding,'SELECT COUNT(*) AS n FROM person_key_claim'))[0].n;
 await writeBatch(binding,cutoverStatements(plan,{at}),ctx,'o3_cas_failed');
 const authority=await readAuthority(binding);
 const fingerprint=await readFingerprint(binding);
 const claimsAfter=(await rowsOf(binding,'SELECT COUNT(*) AS n FROM person_key_claim'))[0].n;
 const readback={authority,fingerprintAtReadback:fingerprint,claimsBefore,claimsAfter,flipped:authority.mode==='canonical'&&authority.generation===plan.authority.generation+1};
 if(!readback.flipped)throw stop('o3_readback_failed',readback);
 return {operation:'cutover',writes:true,writeState:'committed',operatorSha256:operatorSha256(),planSha256,readback,
  rollbackCheckpoint:{expectedGeneration:authority.generation,command:'--rollback --expected-generation '+authority.generation}};
}
export async function rollback({binding,expectedGeneration,at,ctx={track:()=>{}}}){
 if(!Number.isSafeInteger(expectedGeneration))throw stop('o3_rollback_generation_required');
 await writeBatch(binding,rollbackStatements({expectedGeneration,at}),ctx,'o3_rollback_cas_failed');
 const authority=await readAuthority(binding);
 if(authority.mode!=='legacy'||authority.generation!==expectedGeneration+1)throw stop('o3_readback_failed',{authority});
 return {operation:'rollback',writes:true,writeState:'committed',operatorSha256:operatorSha256(),authority};
}

export async function execute(command,{binding,params={},ctx={track:()=>{}},now=()=>new Date().toISOString(),sleep,consumers=CONSUMERS,migrationsDir}={}){
 if(command==='status'){
  return {operation:'status',writes:false,writeState:'none',operatorSha256:operatorSha256(),authority:await readAuthority(binding),consumers:consumerReadiness(consumers)};
 }
 if(command==='preflight'){
  const expected={approved:{operatorSha256:params.approvedOperatorSha256,tree:params.approvedTree},consumer:await currentCompatibility({migrationsDir})};
  const out=await preflight({live:binding,retained:{dir:params.retainedDir,acceptedEvidenceSha256:params.acceptedEvidenceSha256,reportFile:params.reportFile,expected},o2:loadO2State(params.stateDir),workDir:params.workDir,consumers,now,sleep});
  if(params.planFile){
   const fd=fs.openSync(params.planFile,'wx',0o600);
   try{fs.writeFileSync(fd,JSON.stringify({plan:out.plan,planSha256:out.planSha256}));}finally{fs.closeSync(fd);}
  }
  return out;
 }
 if(params.operatorSha256!==operatorSha256())throw stop('operator_sha256_mismatch');
 if(command==='cutover'){
  let saved;try{saved=JSON.parse(fs.readFileSync(params.planFile,'utf8'));}catch{throw stop('o3_plan_unreadable');}
  if(saved.planSha256!==params.planSha256)throw stop('o3_plan_digest_mismatch');
  return cutover({binding,plan:saved.plan,planSha256:params.planSha256,at:params.at,consumers,ctx});
 }
 if(command==='rollback')return rollback({binding,expectedGeneration:params.expectedGeneration,at:params.at,ctx});
 throw stop('unknown_command');
}

// ---- arguments ----
const OPTIONS={'--target':'target','--confirm':'confirm','--operator-sha256':'operatorSha256','--at':'at','--plan-file':'planFile','--plan-sha256':'planSha256','--expected-generation':'expectedGeneration',
 '--retained-dir':'retainedDir','--accepted-evidence-sha256':'acceptedEvidenceSha256','--report-file':'reportFile','--approved-operator-sha256':'approvedOperatorSha256','--approved-tree':'approvedTree','--state-dir':'stateDir','--work-dir':'workDir'};
const COMMANDS=['--status','--preflight','--cutover','--rollback'];
const ALLOWED={status:[],preflight:['retainedDir','acceptedEvidenceSha256','reportFile','approvedOperatorSha256','approvedTree','stateDir','workDir','planFile'],cutover:['confirm','operatorSha256','at','planFile','planSha256'],rollback:['confirm','operatorSha256','at','expectedGeneration']};
export function parseArgs(argv){
 const usage=()=>{throw new OperatorStop('usage',2);};
 const args=argv.slice(2);
 const commands=args.filter(arg=>COMMANDS.includes(arg));
 if(commands.length>1)usage();
 const parsed={};
 for(let index=0;index<args.length;index++){
  const arg=args[index];
  if(COMMANDS.includes(arg))continue;
  if(!OPTIONS[arg])usage();
  const next=args[index+1];
  if(next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)usage();
  parsed[OPTIONS[arg]]=next;index++;
 }
 const command=commands[0]?commands[0].slice(2):'status';
 if(parsed.target===undefined){
  if(command!=='status')throw new OperatorStop('target_required',2);
  return {report:{configured:false,writes:false,writeState:'none'}};
 }
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 const {target,...rest}=parsed;
 for(const key of Object.keys(rest))if(!ALLOWED[command].includes(key))usage();
 const params={...rest};
 if(command==='preflight'){
  for(const key of ALLOWED.preflight)if(params[key]===undefined)usage();
  if(!HEX64.test(params.acceptedEvidenceSha256)||!HEX64.test(params.approvedOperatorSha256)||!HEX40.test(params.approvedTree))usage();
 }
 if(command==='cutover'||command==='rollback'){
  if(params.confirm!==command)throw new OperatorStop('confirm',2);
  if(!HEX64.test(params.operatorSha256||'')||!ISO.test(params.at||''))usage();
  delete params.confirm;
 }
 if(command==='cutover'&&(!params.planFile||!HEX64.test(params.planSha256||'')))usage();
 if(command==='rollback'){
  if(!/^\d+$/.test(params.expectedGeneration||''))usage();
  params.expectedGeneration=Number(params.expectedGeneration);
 }
 return {command,params};
}

export async function runCanonicalPersonO3Production({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null}={}){
 const ctx={writeState:'none',track(state){ctx.writeState=state;}};
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  let binding;
  if(deps)({binding}=deps);
  else{
   const target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw stop('account_mismatch');
   const write=parsed.command==='cutover'||parsed.command==='rollback';
   // read commands cannot send anything but a read: the V1 read-only fetch refuses any other request before it leaves the process
   const transport=write?pacedFetch(fetchImpl):readOnlyFetch(pacedFetch(fetchImpl));
   const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:accountedFetch(transport),retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw stop('target_identity_mismatch');
   binding=exactBinding(createPublishedBinding(trackProductionWrites(adapter,{writeState:'none'})),adapter);
  }
  const result=await execute(parsed.command,{binding,params:parsed.params,ctx,now:deps?.now,sleep:deps?.sleep,consumers:deps?.consumers,migrationsDir:deps?.migrationsDir});
  return {exit:0,result};
 }catch(error){
  const stopError=normalize(error);
  const writeState=ctx.writeState==='committed'||ctx.writeState==='unknown'?ctx.writeState:'none';
  return {exit:stopError.exit,result:{reason:stopError.reason,writeState,writes:writeState==='committed'?true:writeState==='unknown'?null:false,...(stopError.details&&Object.keys(stopError.details).length?{details:stopError.details}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runCanonicalPersonO3Production();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
