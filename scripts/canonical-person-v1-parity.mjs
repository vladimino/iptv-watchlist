#!/usr/bin/env node
// Owner-gated STRICTLY READ-ONLY runner of Canonical Person V1 (AIR-763, ADR 0236 decision 11 step 5, ADR 0242): live shadow
// parity on the reconciled data. It collects ONE consistent snapshot of the legacy tables, the shadow, the S3 claims, redirects
// and facts, drives the real S7 reader (readCanonicalPerson, fully traversed readPersonFilmography, resolvePersonByKey) over
// the snapshot's holders, and hands everything to the pure S8 harness (src/domain/canonical-person-parity.js: compareParity).
// DORMANT until the owner's scoped GO: merging this file authorizes no production read. `--verify` also requires
// --operator-sha256 <SHA-256 of this exact file> (printed by --status), so the GO names the exact bytes.
//
//   --status    read-only: schema/authority/markers, counts and the operator pin. A handful of cheap reads.
//   --estimate  read-only: exact table counts and the request estimate of --verify (snapshot pages, reader requests), so the
//               scope, estimated reads, consistency and stop conditions can be approved before the live run.
//   --verify    read-only: one snapshot (reused O2 reader: authority, owner generation and every Person revision read before and
//               after, retried then refused), the independent legacy population, redirects, facts, the S7 reader per holder, the
//               claim key probes, a final stability re-check, then compareParity. The O2 baseline.json/facts.json in --state-dir
//               are READ and never rewritten; the report goes to stdout and optionally a NEW local file (--report-file).
//
// Nothing here writes D1, R2, flags or Tasks: every request is a single SELECT/WITH statement (anything else is refused
// before it leaves the process), every read response must state zero written rows, and no provider is called. V1 passes
// only when compareParity returns passed:true (see docs/runbooks/canonical-person-reconciliation.md, V1 section).
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';
import {isOverloadError,PACING_MIN_INTERVAL_MS,pacedFetch,readFacts,readSnapshot,READ_RETRY_DELAYS} from './canonical-person-o2-production.mjs';
import {readPersonSchema,stableJson,validKey} from '../src/canonical-person-key.js';
import {readOwnerPersonSnapshot} from '../src/canonical-person-owner.js';
import {FILMOGRAPHY_MAX_LIMIT,readCanonicalPerson,readPersonFilmography,resolvePersonByKey} from '../src/canonical-person-reader.js';
import {deriveClaims,membershipDigest,RECONCILIATION_VERSION,snapshotDigest} from '../src/domain/canonical-person-reconciliation.js';
import {compareParity,PARITY_VERSION} from '../src/domain/canonical-person-parity.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const OPERATOR_PATH=path.join(ROOT,'scripts/canonical-person-v1-parity.mjs');
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const operatorSha256=(bytes=fs.readFileSync(OPERATOR_PATH))=>sha256(bytes);
const PAGE_SIZE=2000;
const stop=(reason,details={})=>new OperatorStop(reason,3,details);
const realSleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// Scope of the S7 reader coverage. `all` is the only scope that can pass: compareParity judges coverage against every holder
// of the membership. `multi` (only holders of two or more records, where a merge happened) is a DIAGNOSTIC subset: the
// harness reports the other holders as reader_coverage_missing (incomplete), so `passed` stays false by construction.
export const READER_SCOPES=Object.freeze(['all','multi']);
// Which stored claims the reader resolves back. Claim parity itself (stored vs derived) is judged for EVERY claim by the harness;
// the probe only checks the reader's holder function against it. `competing` = keys the resolver reports as competing (the
// ambiguous cases); `multi` adds every claim held by a multi-record Person; `claims` probes every stored claim.
export const KEY_PROBE_SCOPES=Object.freeze(['competing','multi','claims']);

// ---- the read-only transport guard (innermost operator-local layer; the shared adapter and the O2 operator are untouched) ----
// A request leaves the process only if it is a GET (describe) or a POST of ONE SELECT/WITH statement. Anything else (a batch, a
// write verb, a second statement) is refused before sending. The O2 accounting wrapper already proves zero written rows for
// SELECT bodies; this layer applies the same proof to WITH bodies (the S7 filmography seek is a recursive WITH).
const READ_STATEMENT=/^\s*(select|with)\b/i;
const FORBIDDEN=/\b(insert|update|delete|replace|drop|alter|create|attach|detach|vacuum|pragma|reindex)\b/i;
export const isReadOnlyRequest=init=>{
 const method=String(init?.method??'GET').toUpperCase();
 if(method==='GET')return init?.body===undefined||init?.body===null;
 if(method!=='POST'||typeof init?.body!=='string')return false;
 let body;
 try{body=JSON.parse(init.body);}catch{return false;}
 if(!body||typeof body!=='object'||Object.keys(body).some(key=>key!=='sql'&&key!=='params')||typeof body.sql!=='string')return false;
 const text=body.sql.trim().replace(/;+$/,'');
 return READ_STATEMENT.test(text)&&!text.includes(';')&&!FORBIDDEN.test(text.replace(/'(?:[^']|'')*'/g,"''"));
};
export function readOnlyFetch(fetchImpl){
 return async(url,init)=>{
  if(!isReadOnlyRequest(init))throw stop('read_only_violation');
  const response=await fetchImpl(url,init);
  let body=null;try{body=init?.body===undefined?null:JSON.parse(init.body);}catch{body=null;}
  if(!body||typeof body.sql!=='string'||/^\s*select\b/i.test(body.sql))return response; // SELECT bodies are accounted by accountedFetch
  let payload=null;try{payload=await response.json();}catch{payload=null;}
  const results=Array.isArray(payload?.result)?payload.result:null;
  const bad=response.ok&&payload?.success!==false&&(!results||results.some(item=>item?.success===true&&item?.meta?.rows_written!==0));
  const out=bad?{success:false,errors:[{message:'read_accounting'}]}:payload;
  return {ok:bad?false:response.ok,status:bad?500:response.status,json:async()=>out};
 };
}

// ---- strict reads over a binding ----
const rowsOf=async(binding,sql,params=[])=>{
 const out=await binding.prepare(sql).bind(...params).all();
 if(!Array.isArray(out?.results))throw stop('unknown_state');
 return out.results;
};
const countOf=async(binding,sql)=>{
 const rows=await rowsOf(binding,sql);
 const n=rows[0]?.n;
 if(rows.length!==1||typeof n!=='number'||!Number.isSafeInteger(n)||n<0)throw stop('unknown_state');
 return n;
};
async function readPaged(binding,build,next,initial){
 const out=[];let cursor=initial;
 for(;;){
  const [sql,params]=build(cursor);
  const rows=await rowsOf(binding,sql,params);
  out.push(...rows);
  if(rows.length<PAGE_SIZE)break;
  const advanced=next(rows[rows.length-1]);
  if(advanced===null||stableJson(advanced)===stableJson(cursor))throw stop('unknown_state');
  cursor=advanced;
 }
 return out;
}
// Reader calls are idempotent reads; a WITH statement is not retried by the O2 pacing layer, so an explicit overload is retried here.
async function retried(fn,{sleep=realSleep}={}){
 for(let attempt=0;;attempt++){
  try{return await fn();}
  catch(error){
   if(isOverloadError(error)&&attempt<READ_RETRY_DELAYS.length){await sleep(READ_RETRY_DELAYS[attempt]);continue;}
   throw error;
  }
 }
}

// ---- the cohort and the estimate ----
// Holders = the distinct Persons of the snapshot membership (the cohort compareParity judges reader coverage against).
export function holdersOf(membership){
 const sizes=new Map();
 for(const personId of Object.values(membership))sizes.set(personId,(sizes.get(personId)??0)+1);
 const all=[...sizes.keys()].sort();
 return {all,multi:all.filter(id=>sizes.get(id)>1)};
}
const claimKey=token=>{const at=token.indexOf(':');return {scheme:token.slice(0,at),value:token.slice(at+1)};};
export function probeKeysOf({claims,competing,membership,scope}){
 const multi=new Set(holdersOf(membership).multi);
 const tokens=new Set(competing.map(item=>item.key));
 if(scope==='multi'||scope==='claims')for(const [token,personId] of Object.entries(claims))if(scope==='claims'||multi.has(personId))tokens.add(token);
 return [...tokens].sort().map(claimKey);
}
// Per holder the S7 reader costs a small, shape-dependent number of D1 requests (a holder with no credit skips two existence
// seeks) plus one filmography page request set per page. The bounds are measured by tests/canonical-person-v1-parity.mjs against
// the real reader (traced statement counts for every holder shape of the fixture), not guessed; production shapes outside the
// fixture (for example a Person above the alias or record caps) can exceed them, so the estimate is a planning figure and the
// run itself reports the filmography pages and keys it actually read.
export const READER_REQUESTS=Object.freeze({personMin:15,personMax:16,pageMin:9,pageMax:11,keyMin:8,keyMax:9});
export async function estimate(binding){
 const tables={
  legacyPerson:'person',legacyAlias:'person_alias',legacyExternalId:'person_external_id',legacyCredit:'film_person_credit',film:'film',filmExternalId:'film_external_id',
  shadowRecord:'person_record',shadowExternalId:'person_record_external_id',shadowAlias:'person_record_alias',shadowCredit:'film_person_credit_record',claim:'person_key_claim',redirect:'person_redirect',
  personRevision:'canonical_revision',merge:'person_merge',
 };
 const counts={};
 for(const [name,table] of Object.entries(tables))counts[name]=await countOf(binding,'SELECT COUNT(*) AS n FROM '+table);
 counts.holders=await countOf(binding,'SELECT COUNT(DISTINCT person_id) AS n FROM person_record');
 counts.multiRecordHolders=await countOf(binding,'SELECT COUNT(*) AS n FROM (SELECT person_id FROM person_record GROUP BY person_id HAVING COUNT(*)>1)');
 const pages=rows=>Math.max(1,Math.ceil(rows/PAGE_SIZE));
 const snapshotPageReads=2*pages(counts.personRevision)+pages(counts.legacyPerson)+pages(counts.shadowRecord)+pages(counts.shadowExternalId)+pages(counts.legacyExternalId)+pages(counts.shadowAlias)+pages(counts.legacyAlias)+2*pages(counts.shadowCredit)+pages(counts.legacyCredit)+pages(counts.film)+pages(counts.filmExternalId)+pages(counts.claim)+pages(counts.redirect)+pages(counts.legacyPerson)*2;
 const scoped=holders=>{
  const extraPagesMax=Math.floor(counts.shadowCredit/FILMOGRAPHY_MAX_LIMIT);
  return {holders,readerRequestsMin:holders*(READER_REQUESTS.personMin+READER_REQUESTS.pageMin),readerRequestsMax:holders*(READER_REQUESTS.personMax+READER_REQUESTS.pageMax)+extraPagesMax*READER_REQUESTS.pageMax};
 };
 return {
  counts,
  snapshotPageReads,
  readerScopes:{all:scoped(counts.holders),multi:scoped(counts.multiRecordHolders)},
  keyProbeRequestsPerKey:{min:READER_REQUESTS.keyMin,max:READER_REQUESTS.keyMax},
  keyProbeRequestsMax:{competing:'bounded by the resolver’s competing keys (counted with the snapshot)',multi:'claims held by multi-record Persons × per-key requests (≤ claims below)',claims:counts.claim*READER_REQUESTS.keyMax},
  pacingMinIntervalMs:PACING_MIN_INTERVAL_MS,
  note:'requests are serialized by the pacing layer; wall time ≈ requests × pacing interval plus D1 latency. snapshotPageReads counts keyset pages, not rows. Only scope `all` can pass.',
 };
}

// ---- the stability re-check (after the reader phase) ----
async function stabilityOf(binding){
 const schema=await readPersonSchema({DB:binding});
 const rows=await readPaged(binding,cursor=>["SELECT id,revision FROM canonical_revision WHERE kind='person' AND id>? ORDER BY id LIMIT "+PAGE_SIZE,[cursor]],row=>row.id,'');
 const revisions=Object.fromEntries(rows.map(row=>[row.id,row.revision]));
 const owners=await readOwnerPersonSnapshot({DB:binding});
 const film=(await rowsOf(binding,'SELECT mode,cutover,generation FROM film_person_authority WHERE id=1'))[0]??null;
 return {schema,revisions,ownerGeneration:owners.generation,film,revisionsDigest:sha256(stableJson(rows.map(row=>[row.id,row.revision])))};
}
export async function assertStable(binding,snap){
 const now=await stabilityOf(binding);
 // snap.revisions is the holder-only map buildInput derives; the stability proof compares EVERY Person revision row (retired holders too)
 const read=Object.fromEntries(snap.revRows.map(row=>[row.id,row.revision]));
 const moved=[...new Set([...Object.keys(read),...Object.keys(now.revisions)])].filter(id=>(read[id]??0)!==(now.revisions[id]??0)).sort();
 const markers=now.schema.verdict==='ready'&&now.schema.mode===snap.watermark.authority.mode&&now.schema.generation===snap.watermark.authority.generation
  &&now.ownerGeneration===snap.watermark.ownerGeneration&&now.film&&now.film.mode===snap.watermark.filmPerson.mode&&now.film.cutover===snap.watermark.filmPerson.cutover&&now.film.generation===snap.watermark.filmPerson.generation;
 if(!markers||now.revisionsDigest!==snap.watermark.revisionsDigest||moved.length)throw stop('snapshot_moved_during_verification',{markers:Boolean(markers),movedPersons:moved.length,moved:moved.slice(0,50)});
 return now.revisionsDigest;
}

// ---- the independent legacy population (never read from the shadow) ----
async function readLegacyInput(binding,snap){
 const locals=await readPaged(binding,cursor=>["SELECT person_id,status,source,value,provenance_json FROM person_dimension WHERE dimension='localization' AND person_id>? ORDER BY person_id LIMIT "+PAGE_SIZE,[cursor]],row=>row.person_id,'');
 const conflicts=await readPaged(binding,cursor=>["SELECT entity_id,value,source,reason FROM localization_conflict WHERE entity_kind='person' AND (entity_id,value)>(?,?) ORDER BY entity_id,value LIMIT "+PAGE_SIZE,[cursor[0],cursor[1]]],row=>[row.entity_id,row.value],['','']);
 const byId=new Map(snap.tables.legacyIds.map(id=>[id,{id,original:null,aliases:[],localization:null,localizationConflicts:[],roleLinks:[]}]));
 // the d1IdentityPersons mapping: name facts in (person_id,kind,value) order, the first is `original`, the rest aliases
 for(const row of snap.tables.legacyAliases){
  const person=byId.get(row.person_id);
  if(!person||row.kind!=='name')continue;
  if(person.original===null)person.original=row.value;else person.aliases.push({kind:'name',value:row.value});
 }
 const seen=new Set();
 for(const row of locals){
  const person=byId.get(row.person_id);
  if(!person||seen.has(row.person_id))continue;
  seen.add(row.person_id);
  if((row.status==='reviewed'||row.status==='provisional')&&row.value){
   let provenance=null;try{provenance=row.provenance_json?JSON.parse(row.provenance_json):null;}catch{provenance=null;}
   person.localization={status:row.status,value:row.value,source:row.source??null,provenance};
  }
 }
 for(const row of conflicts)byId.get(row.entity_id)?.localizationConflicts.push({value:row.value,source:row.source??null,reason:row.reason});
 return {persons:[...byId.values()],credits:snap.tables.legacyCredits.map(row=>({filmId:row.film_id,personId:row.person_id,role:row.role})),films:snap.input.films,decisions:snap.input.decisions};
}

// ---- the S7 reader over the cohort ----
async function readHolder(env,personId,{sleep}){
 let read;
 try{read=await retried(()=>readCanonicalPerson(env,personId),{sleep});}
 catch(error){if(isOverloadError(error))throw error;return {unserved:{personId,code:error?.code??error?.message??'reader_error'}};}
 if(!read.found)return {unserved:{personId,code:'reader_holder_not_found'}};
 const films=[];
 let cursor=null,complete=false,pages=0;
 while(!complete){
  let page;
  try{page=await retried(()=>readPersonFilmography(env,{personId,limit:FILMOGRAPHY_MAX_LIMIT,...(cursor?{cursor}:{})}),{sleep});}
  catch(error){if(isOverloadError(error))throw error;return {unserved:{personId,code:error?.code??error?.message??'reader_error',filmId:error?.filmId}};}
  pages++;
  films.push(...page.films);
  complete=page.complete===true;
  if(!complete){
   if(!page.nextCursor||page.nextCursor===cursor)return {unserved:{personId,code:'filmography_cursor_stalled'}};
   cursor=page.nextCursor;
  }
 }
 return {pages,snapshot:{personId:read.id,requestedId:read.requestedId,redirected:read.redirected,recordIds:read.records.map(item=>item.recordId),formerIds:read.formerIds,partial:read.partial,aliases:read.aliases,filmography:films,filmographyComplete:true}};
}

// ---- the O2 state (read only; never rewritten) ----
export function loadO2State(stateDir){
 const baselinePath=path.join(stateDir,'baseline.json'),factsPath=path.join(stateDir,'facts.json');
 if(!fs.existsSync(baselinePath)||!fs.existsSync(factsPath))throw stop('o2_state_missing');
 let baselineFile,facts;
 try{baselineFile=JSON.parse(fs.readFileSync(baselinePath,'utf8'));facts=JSON.parse(fs.readFileSync(factsPath,'utf8'));}
 catch{throw stop('o2_state_unreadable');}
 const plan=baselineFile?.plan;
 if(!plan||plan.version!==RECONCILIATION_VERSION||typeof plan.snapshot!=='string'||!plan.manifest||!Array.isArray(plan.units))throw stop('baseline_unreadable');
 if(baselineFile.diagnostics&&baselineFile.diagnostics.missingRecords>0)throw stop('baseline_before_seed',{missingRecords:baselineFile.diagnostics.missingRecords});
 for(const key of ['records','externalIds','aliases','credits'])if(!Array.isArray(facts?.[key]))throw stop('o2_state_unreadable');
 return {baselinePlan:plan,factsBefore:facts,baselineWatermark:baselineFile.watermark??null};
}

// ---- verify ----
export async function verify(binding,{o2,readerScope='all',keyProbes='competing',now=()=>new Date().toISOString(),sleep=realSleep,progress=()=>{}}={}){
 if(!READER_SCOPES.includes(readerScope)||!KEY_PROBE_SCOPES.includes(keyProbes))throw stop('scope_invalid');
 const snap=await readSnapshot(binding,{now,});
 if(snap.diagnostics.missingRecords>0)throw stop('seed_incomplete',{missingRecords:snap.diagnostics.missingRecords});
 const legacyInput=await readLegacyInput(binding,snap);
 const redirects=(await readPaged(binding,cursor=>['SELECT from_id,to_person_id FROM person_redirect WHERE from_id>? ORDER BY from_id LIMIT '+PAGE_SIZE,[cursor]],row=>row.from_id,'')).map(row=>({fromId:row.from_id,toId:row.to_person_id}));
 const factsAfter=await readFacts(binding);
 const digest={digest:await snapshotDigest(snap.input),membershipDigest:await membershipDigest(snap.input,snap.membership)};
 const cohort=holdersOf(snap.membership);
 const targets=readerScope==='all'?cohort.all:cohort.multi;
 const env={DB:binding};
 const persons=[],unserved=[];
 let pagesRead=0;
 for(const [index,personId] of targets.entries()){
  const out=await readHolder(env,personId,{sleep});
  if(out.unserved)unserved.push(out.unserved);else{persons.push(out.snapshot);pagesRead+=out.pages;}
  if((index+1)%500===0)progress({holders:index+1,of:targets.length});
 }
 const probes=[];let skippedKeys=0;
 const competing=deriveClaims(snap.input,snap.membership).competing;
 for(const key of probeKeysOf({claims:snap.storedClaims,competing,membership:snap.membership,scope:keyProbes})){
  if(!validKey(key.scheme,key.value)){skippedKeys++;continue;}
  probes.push(await retried(()=>resolvePersonByKey(env,key),{sleep}));
 }
 const finalRevisionsDigest=await assertStable(binding,snap);
 const report=await compareParity({
  input:snap.input,membership:snap.membership,storedClaims:snap.storedClaims,legacyInput,facts:{before:o2.factsBefore,after:factsAfter},redirects,
  reader:{persons,keys:probes},snapshot:digest,baseline:o2.baselinePlan,revisions:snap.revisions,
 });
 return {
  operation:'verify',writes:false,writeState:'none',operatorSha256:operatorSha256(),harnessVersion:PARITY_VERSION,
  ok:report.ok,passed:report.passed&&unserved.length===0,
  scope:{reader:readerScope,keyProbes,passEligible:readerScope==='all',holders:targets.length,cohortHolders:cohort.all.length,multiRecordHolders:cohort.multi.length,filmographyPages:pagesRead,keyProbed:probes.length,keysSkippedInvalid:skippedKeys},
  watermark:snap.watermark,finalRevisionsDigest,snapshot:report.snapshot,diagnostics:snap.diagnostics,
  readerUnserved:unserved,
  baseline:{manifest:report.manifest,watermark:o2.baselineWatermark},
  summary:report.summary,groups:report.groups,credits:report.credits,claims:report.claims,facts:report.facts,validation:report.validation,reader:report.reader,candidates:report.candidates,issues:report.issues,ownerSamePending:report.ownerSamePending,findings:report.findings,
 };
}

// ---- status ----
export async function readStatus(binding){
 const schema=await readPersonSchema({DB:binding});
 const state={schemaVerdict:schema.verdict,...(schema.verdict==='ready'?{personAuthority:{mode:schema.mode,generation:schema.generation}}:{}),operatorSha256:operatorSha256()};
 if(schema.verdict!=='ready'){state.decision='schema_not_ready';return state;}
 state.legacyPersons=await countOf(binding,'SELECT COUNT(*) AS n FROM person');
 state.shadowRecords=await countOf(binding,'SELECT COUNT(*) AS n FROM person_record');
 state.missingRecords=await countOf(binding,'SELECT COUNT(*) AS n FROM person p WHERE NOT EXISTS (SELECT 1 FROM person_record r WHERE r.record_id=p.id)');
 state.merges=await countOf(binding,'SELECT COUNT(*) AS n FROM person_merge');
 state.decision=state.missingRecords>0?'seed_incomplete':'ready_for_estimate';
 return state;
}

export async function execute(command,{binding,params={},now=()=>new Date().toISOString(),sleep=realSleep,progress}={}){
 if(command==='status')return {operation:'status',writes:false,writeState:'none',...await readStatus(binding)};
 if(command==='estimate')return {operation:'estimate',writes:false,writeState:'none',operatorSha256:operatorSha256(),...await estimate(binding)};
 if(command==='verify'){
  if(params.operatorSha256!==operatorSha256())throw stop('operator_sha256_mismatch');
  const o2=loadO2State(params.stateDir);
  return verify(binding,{o2,readerScope:params.readerScope,keyProbes:params.keyProbes,now,sleep,progress});
 }
 throw stop('unknown_command');
}

// ---- arguments ----
const OPTIONS={'--target':'target','--operator-sha256':'operatorSha256','--state-dir':'stateDir','--reader-scope':'readerScope','--key-probes':'keyProbes','--report-file':'reportFile'};
const COMMANDS=['--status','--estimate','--verify'];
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
 const verify=command==='verify';
 if(!verify&&(parsed.operatorSha256!==undefined||parsed.stateDir!==undefined||parsed.readerScope!==undefined||parsed.keyProbes!==undefined||parsed.reportFile!==undefined))usage();
 const params={};
 if(verify){
  if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))usage();
  if(!parsed.stateDir)usage();
  if(parsed.readerScope!==undefined&&!READER_SCOPES.includes(parsed.readerScope))usage();
  if(parsed.keyProbes!==undefined&&!KEY_PROBE_SCOPES.includes(parsed.keyProbes))usage();
  // the O2 baseline/facts are never overwritten: the report file must be new and outside the O2 state directory
  if(parsed.reportFile!==undefined){
   const state=path.resolve(parsed.stateDir),file=path.resolve(parsed.reportFile);
   if(file===state||file.startsWith(state+path.sep))throw new OperatorStop('report_file_in_state_dir',2);
   params.reportFile=file;
  }
  params.operatorSha256=parsed.operatorSha256;params.stateDir=parsed.stateDir;
  params.readerScope=parsed.readerScope??'all';params.keyProbes=parsed.keyProbes??'competing';
 }
 return {command,params};
}

export async function runCanonicalPersonV1Parity({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null}={}){
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  let binding;
  if(deps)({binding}=deps);
  else{
   const target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw stop('account_mismatch');
   // chain (outer to inner): read-only guard -> zero-written-rows accounting for SELECT -> pacing + bounded read retry -> network
   const guarded=readOnlyFetch(accountedFetch(pacedFetch(fetchImpl,{sleep:deps?.sleep})));
   const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:guarded,retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw stop('target_identity_mismatch');
   binding=exactBinding(createPublishedBinding(trackProductionWrites(adapter,{writeState:'none'})),adapter);
  }
  const result=await execute(parsed.command,{binding,params:parsed.params,now:deps?.now,sleep:deps?.sleep,progress:deps?.progress});
  if(parsed.params?.reportFile){
   fs.mkdirSync(path.dirname(parsed.params.reportFile),{recursive:true});
   fs.writeFileSync(parsed.params.reportFile,JSON.stringify(result),{flag:'wx'});
  }
  return {exit:0,result};
 }catch(error){
  const stopError=normalize(error);
  return {exit:stopError.exit,result:{reason:stopError.reason,writes:false,writeState:'none',...(stopError.details&&Object.keys(stopError.details).length?{details:stopError.details}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runCanonicalPersonV1Parity({deps:null});
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
