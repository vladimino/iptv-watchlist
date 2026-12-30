// AIR-1089: admin_preview / admin_execute on /mcp/site. Built production bundle, real schema (every migration), the signed Access JWT of the site audience. For every recovery action: preview writes
// nothing; confirm issues one exact scope; run goes through the domain writer and answers a receipt and a readback; a forged, edited, re-targeted, expired or stale confirmation and an unauthorised
// caller change nothing; a lost reply is replayed, not written again.
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import * as Authority from '../src/discovery-authority.js';
import * as PublishedEpg from '../src/published-epg.js';
import {loadBundle,Probe,TEAM,AUD,OWNER,SITE} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {migratedCopyOf} from './schema-template.mjs';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';
import vm from 'node:vm';
import {scoped,scopedImports} from '../scripts/bundle-scope.mjs';
import {mcpPublicationSources} from '../scripts/mcp-publication-sources.mjs';
import * as Intent from '../src/prediction-recovery-intent.js';
import * as FilmPersonAuthority from '../src/film-person-authority.js';
import * as CanonicalCatalogReader from '../src/canonical-catalog-reader.js';
import {identityFenceOn} from './support/identity-fence-on.mjs';

const bundle=await loadBundle(),probe=Probe(bundle),jwt=await probe.jwt();
const access={MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER};
const rpc=async(env,method,params,{token=jwt,path:mcpPath='/mcp/site'}={})=>{
 const response=await bundle.worker.fetch(new Request(SITE+mcpPath,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25',...(token?{'Cf-Access-Jwt-Assertion':token}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}),env,{waitUntil(){}});
 return {status:response.status,body:await response.json().catch(()=>null)};
};
const tool=async(env,name,args)=>{const {body}=await rpc(env,'tools/call',{name,arguments:args});assert.ok(body?.result,JSON.stringify(body));return {error:body.result.isError===true,data:body.result.structuredContent??null,text:body.result.content?.[0]?.text};};
const preview=(env,args)=>tool(env,'admin_preview',args);
const confirm=(env,action,args,idempotencyKey)=>tool(env,'admin_execute',{action,step:'confirm',idempotencyKey,...args});
const run=(env,action,confirmation)=>tool(env,'admin_execute',{action,step:'run',confirmation});
let keys=0;const idem=()=>'mcp-key-'+String(++keys).padStart(12,'0');

// ---- discovery world ----
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-mcp-actions-'));
const file=path.join(root,'discovery.sqlite');migratedCopyOf(file,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort());
const db=d1Standin(file);
// The EPG-priority pause depends on the time of day; it is not what this test is about (tests/discovery-air697-*.mjs cover it).
db.sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1; DROP TABLE discovery_epg_priority; UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");
const bucket=new MemoryBucket();
const env={DB:db,BUCKET:bucket,...access};
const seedEnv={DB:db,BUCKET:bucket,discoveryLease:null};
seedEnv.discoveryLease=(await Authority.acquireLease(seedEnv,{programmeRunId:null,role:'epg'})).lease;
const now=Date.now(),RUN='11111111-1111-4111-8111-111111111111';
// A published programme on D1, the generation Discovery works on.
db.sql("UPDATE published_epg_authority SET mode='d1' WHERE id=1");
const programme={runId:RUN,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[],stats:{}};
assert.equal((await PublishedEpg.publishGeneration({DB:db,BUCKET:bucket},{programmeRunId:RUN,phase:'published',expectedProgrammeRunId:null,programme,watchlist:{updatedAt:programme.updatedAt,films:[]}},{now})).pointed,true);
const item=(title,year)=>({key:title+'|'+year,title,normalizedTitle:title,year,durations:[95],shows:[{channelId:'c1',channel:'Первый',start:now+3*3600000,end:now+5*3600000}],seenInLatestSnapshot:true,lastSeenAt:now-3600000,lastAiring:now+3*3600000});
const [recon,second,correct,groupA,groupB]=[item('тихий берег',2001),item('громкий берег',2002),item('яркий берег',1999),item('дальний берег',1998),item('дальний берег',1997)];
const items=[recon,second,correct,groupA,groupB];
await Authority.replaceLedger(seedEnv,{programmeRunId:RUN,items});
const terminal=entry=>({status:'no_confident_match',attempts:5,evidenceKey:Authority.evidenceKey(entry),terminalReason:'repeated_uncertain_match',retryAt:null});
const unsure=entry=>({status:'needs_verification',attempts:1,evidenceKey:Authority.evidenceKey(entry),terminalReason:null,retryAt:null,scoring:{acceptedTmdbId:'41'}});
await Authority.routeWrite(seedEnv,'epg/discovery-resolution.json',{[recon.key]:terminal(recon),[second.key]:terminal(second),[correct.key]:unsure(correct),[groupA.key]:{...unsure(groupA),scoring:{acceptedTmdbId:'55'}},[groupB.key]:{...unsure(groupB),scoring:{acceptedTmdbId:'55'}}});
const film=(id,title,extra={})=>({id:'tmdb_'+id,tmdbId:id,canonicalIdentity:'tmdb:'+id,title,year:1999,...extra});
await Authority.replaceCatalog(seedEnv,{tmdb_41:film('41','Яркий берег'),tmdb_55:film('55','Дальний берег',{year:1998}),tmdb_70:film('70','A Life',{year:2020,genres:['документальный']}),tmdb_82:film('82','Another Life',{year:2019,genres:['документальный']})},{lease:seedEnv.discoveryLease});
await Authority.releaseLease(seedEnv,seedEnv.discoveryLease);seedEnv.discoveryLease=null;
// Production state: both Discovery evidence writers are on, so every owner write below passes the ADR 0227 commit-time fence.
await identityFenceOn(env);

const count=table=>Number(Object.values(db.sql('SELECT COUNT(*) AS n FROM '+table)[0])[0]);
const image=()=>JSON.stringify([['discovery_decision_history','discovery_intent','discovery_admission'].map(table=>db.sql('SELECT * FROM '+table)),[...bucket.objects].map(([key,value])=>[key,value.text])]);
const unchanged=async work=>{const before=image(),result=await work();assert.equal(image(),before,'nothing may be written: '+JSON.stringify(result.data??result.text));return result;};
const refused=async(work,refusal)=>{const result=await unchanged(work);assert.equal(result.error,true,JSON.stringify(result));assert.equal(result.data?.refusal,refusal,JSON.stringify(result));return result;};

// Publication: both tools, closed schemas, the destructive annotation, and only on /mcp/site.
const listed=(await rpc(env,'tools/list',{})).body.result.tools;
const [previewTool,executeTool]=['admin_preview','admin_execute'].map(name=>listed.find(entry=>entry.name===name));
assert.deepEqual([previewTool.annotations.readOnlyHint,executeTool.annotations.readOnlyHint,executeTool.annotations.destructiveHint],[true,false,true]);
for(const entry of [previewTool,executeTool])assert.equal(entry.inputSchema.additionalProperties,false);
const ACTIONS=['catalog_policy_exclude','discovery_added_film_remove','discovery_answer_packet','discovery_identity_correct','discovery_identity_group_assign','discovery_identity_revoke','discovery_not_film','discovery_reconsider','prediction_recovery_cancel','prediction_recovery_intent'];
for(const entry of [previewTool,executeTool])assert.deepEqual(entry.inputSchema.properties.action.enum.filter(name=>ACTIONS.includes(name)).sort(),ACTIONS);
for(const mcpPath of ['/mcp','/mcp/ops'])assert.match(JSON.stringify((await rpc({...env,MCP_ACCESS_AUD:AUD,MCP_OPS_ACCESS_AUD:AUD},'tools/call',{name:'admin_execute',arguments:{}},{path:mcpPath})).body),/Unknown tool/);

// Unauthorised paths: no token, another identity, another audience, no configured owner or audience.
const attempt={name:'admin_execute',arguments:{action:'discovery_reconsider',step:'confirm',idempotencyKey:'mcp-unauthorised-0001',key:recon.key,pin:'D1.'+'0'.repeat(32)}};
for(const [variant,options] of [[env,{token:null}],[env,{token:await probe.token()}],[env,{token:await probe.token({aud:[AUD],email:'intruder@example.test'})}],[{...env,ADMIN_OWNER_EMAIL:''},{}],[{...env,MCP_SITE_ACCESS_AUD:''},{}]]){
 const before=image(),{status}=await rpc(variant,'tools/call',attempt,options);
 assert.ok([401,403,503].includes(status),'refused, got '+status);assert.equal(image(),before);
}
// Closed arguments.
for(const [args,pattern] of [[{action:'drop_table'},/"action" must be one of/],[{action:'discovery_reconsider',key:recon.key,url:'/x'},/accepts only/],[{action:'discovery_reconsider'},/requires "key"/]])assert.match((await preview(env,args)).text,pattern);
assert.match((await tool(env,'admin_execute',{action:'discovery_reconsider',step:'run',confirmation:{},key:recon.key})).text,/accepts only/);
assert.match((await tool(env,'admin_execute',{action:'discovery_reconsider',step:'now'})).text,/"step" must be/);
assert.match((await confirm(env,'discovery_reconsider',{key:recon.key,pin:'x'},'short')).text,/"idempotencyKey"/);

// ---- discovery_reconsider ----
const seen=await unchanged(()=>preview(env,{action:'discovery_reconsider',key:recon.key}));
assert.equal(seen.data.action.status,'eligible',JSON.stringify(seen.data));
await refused(()=>confirm(env,'discovery_reconsider',{key:recon.key,pin:'D1.'+'0'.repeat(32)},idem()),'stale_pin');
const reconKey=idem(),issued=await confirm(env,'discovery_reconsider',{key:recon.key,pin:seen.data.pin},reconKey);
assert.equal(issued.error,false,JSON.stringify(issued));
const confirmation=issued.data.confirmation;
assert.ok(Date.parse(confirmation.expiresAt)>Date.now());
// A lost confirm reply answers the same confirmation; the same key for another scope is refused.
assert.deepEqual((await unchanged(()=>confirm(env,'discovery_reconsider',{key:recon.key,pin:seen.data.pin},reconKey))).data.confirmation,confirmation);
await refused(()=>confirm(env,'discovery_reconsider',{key:second.key,pin:seen.data.pin},reconKey),'idempotency_conflict');
// Forged, edited, re-targeted: never reaches the writer.
await refused(()=>run(env,'discovery_reconsider',{...confirmation,expiresAt:'2099-01-01T00:00:00.000Z'}),'confirmation_mismatch');
await refused(()=>run(env,'discovery_reconsider',{...confirmation,idempotencyKey:'mcp-never-issued-01'}),'confirmation_missing');
await refused(()=>run(env,'discovery_identity_correct',confirmation),'confirmation_mismatch');
await refused(()=>run(env,'discovery_reconsider',{...confirmation,extra:1}),'invalid_request');
const history=count('discovery_decision_history');
const done=await run(env,'discovery_reconsider',confirmation);
assert.equal(done.error,false,JSON.stringify(done));
assert.equal(done.data.state,'applied');assert.equal(done.data.receipt.capability,'discovery_reconsider');assert.equal(done.data.readback.state,'applied');
assert.equal(count('discovery_decision_history'),history+1);
// Lost reply: the same call replays the stored receipt and writes nothing.
const replay=await unchanged(()=>run(env,'discovery_reconsider',confirmation));
assert.equal(replay.data.replayed,true);assert.deepEqual(replay.data.receipt,done.data.receipt);

// Expired confirmation, and a stale compare-and-swap (the decision moved after the confirmation).
const view=await preview(env,{action:'discovery_reconsider',key:second.key});
const expiring=(await confirm(env,'discovery_reconsider',{key:second.key,pin:view.data.pin},idem())).data.confirmation;
const RealNow=Date.now;
db.sql("UPDATE discovery_intent SET expires_at=1 WHERE idempotency_key='"+expiring.idempotencyKey+"'");
Date.now=()=>RealNow()+11*60000;
const RealDate=Date;
globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[RealNow()+11*60000]));}static now(){return RealNow()+11*60000;}};
try{await refused(()=>run(env,'discovery_reconsider',expiring),'confirmation_expired');}finally{globalThis.Date=RealDate;Date.now=RealNow;}
const stale=(await confirm(env,'discovery_reconsider',{key:second.key,pin:(await preview(env,{action:'discovery_reconsider',key:second.key})).data.pin},idem())).data.confirmation;
// Discovery itself decides the observation again between confirm and run.
const mover=await Authority.acquireLease(seedEnv,{programmeRunId:RUN,role:'epg'});
await Authority.routeWrite({...seedEnv,discoveryLease:mover.lease},'epg/discovery-resolution.json',{...(await Authority.routeRead(seedEnv,'epg/discovery-resolution.json')).value,[second.key]:{...terminal(second),attempts:6}});
await Authority.releaseLease(seedEnv,mover.lease);
const moved=await run(env,'discovery_reconsider',stale);
assert.equal(moved.error,true,JSON.stringify(moved));assert.ok(['record_changed','not_eligible'].includes(moved.data.refusal),moved.data.refusal);

// ---- identity assign, then revoke ----
const offered=await unchanged(()=>preview(env,{action:'discovery_identity_correct',key:correct.key}));
const assign={key:correct.key,pin:offered.data.pin,effect:'assign',tmdbId:'41',basis:'poster and year match'};
const assignKey=idem(),assignment=await confirm(env,'discovery_identity_correct',assign,assignKey);
assert.equal(assignment.error,false,JSON.stringify(assignment));
const assigned=await run(env,'discovery_identity_correct',assignment.data.confirmation);
assert.equal(assigned.data.state,'applied',JSON.stringify(assigned));assert.equal(assigned.data.readback.state,'applied');
assert.equal((await unchanged(()=>run(env,'discovery_identity_correct',assignment.data.confirmation))).data.replayed,true);
const revocable=await unchanged(()=>preview(env,{action:'discovery_identity_revoke',key:correct.key,requestId:assignKey}));
assert.equal(revocable.data.available,true,JSON.stringify(revocable.data));
const revocation=await confirm(env,'discovery_identity_revoke',{key:correct.key,pin:revocable.data.pin,requestId:assignKey,basis:'wrong film'},idem());
assert.equal(revocation.error,false,JSON.stringify(revocation));
const revoked=await run(env,'discovery_identity_revoke',revocation.data.confirmation);
assert.equal(revoked.data.state,'applied',JSON.stringify(revoked));
assert.equal((await unchanged(()=>run(env,'discovery_identity_revoke',revocation.data.confirmation))).data.replayed,true);

// ---- group assign ----
const group=await unchanged(()=>preview(env,{action:'discovery_identity_group_assign',tmdbId:'55'}));
assert.equal(group.data.available,true,JSON.stringify(group.data));
const selected=group.data.rows.filter(row=>row.selectable).map(row=>row.key);
assert.ok(selected.length>=1,JSON.stringify(group.data.rows));
const grouped=await confirm(env,'discovery_identity_group_assign',{tmdbId:'55',pin:group.data.pin,keys:selected,basis:'same title'},'mcp-group-key-000001');
assert.equal(grouped.error,false,JSON.stringify(grouped));
const applied=await run(env,'discovery_identity_group_assign',grouped.data.confirmation);
assert.equal(applied.data.state,'applied',JSON.stringify(applied));assert.equal(applied.data.readback.complete,true,JSON.stringify(applied.data.readback));
assert.equal((await unchanged(()=>run(env,'discovery_identity_group_assign',grouped.data.confirmation))).data.replayed,true);

// ---- policy exclude ----
const policy=await unchanged(()=>preview(env,{action:'catalog_policy_exclude',filmId:'tmdb_70'}));
assert.equal(policy.data.available,true,JSON.stringify(policy.data));
const exclusion=await confirm(env,'catalog_policy_exclude',{filmId:'tmdb_70'},idem());
assert.equal(exclusion.error,false,JSON.stringify(exclusion));
await refused(()=>run(env,'catalog_policy_exclude',{...exclusion.data.confirmation,scopeFingerprint:'00000000'}),'invalid_request');
globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[RealNow()+11*60000]));}static now(){return RealNow()+11*60000;}};
try{await refused(()=>run(env,'catalog_policy_exclude',exclusion.data.confirmation),'confirmation_expired');}finally{globalThis.Date=RealDate;}
const excluded=await run(env,'catalog_policy_exclude',exclusion.data.confirmation);
assert.equal(excluded.data.state,'applied',JSON.stringify(excluded));assert.equal(excluded.data.readback.reason,'already_applied');
const again=await run(env,'catalog_policy_exclude',exclusion.data.confirmation);
assert.equal(again.data.replayed,true,JSON.stringify(again));
// Also after the expiry: the exclusion landed, so the lost reply is still answered.
globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[RealNow()+11*60000]));}static now(){return RealNow()+11*60000;}};
try{assert.equal((await unchanged(()=>run(env,'catalog_policy_exclude',exclusion.data.confirmation))).data.replayed,true);}finally{globalThis.Date=RealDate;}

// Excluded by someone else: a confirmation that never ran proves nothing, so it does not reach the writer, inside its validity or after it.
const idle=(await confirm(env,'catalog_policy_exclude',{filmId:'tmdb_82'},idem())).data.confirmation;
assert.equal((await run(env,'catalog_policy_exclude',(await confirm(env,'catalog_policy_exclude',{filmId:'tmdb_82'},idem())).data.confirmation)).data.state,'applied');
await refused(()=>run(env,'catalog_policy_exclude',idle),'record_changed');
globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[RealNow()+11*60000]));}static now(){return RealNow()+11*60000;}};
try{await refused(()=>run(env,'catalog_policy_exclude',idle),'confirmation_expired');}finally{globalThis.Date=RealDate;}

// ---- prediction recovery intent and its cancel ----
const world=await flowWorld({films:4});
const T='2026-11-17T10:00:00.000Z';
sql(world.file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
const ids=[1,2,3,4];
sql(world.file,'INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES '+ids.map(n=>`('film:tmdb:${n}',1,'tmdb:${n}','Orig','${T}')`).join(','));
sql(world.file,'INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES '+ids.map(n=>`('film:tmdb:${n}','tmdb','${n}',1,0,NULL)`).join(','));
assert.equal((await world.api('queue/reconcile',{})).status,200);
const manifest=(await world.api('batch/start',{scope:'watchlist_all',mode:'queued',trigger:'scheduled'})).data;
assert.equal((await world.api('batch/submit',{runId:manifest.runId,epoch:manifest.lease.epoch,items:manifest.films.map(f=>({filmId:f.filmId,fingerprint:world.fingerprint,prediction:world.prediction}))})).status,200);
assert.equal((await world.api('complete',{runId:manifest.runId})).status,200);
// The prediction world runs the Worker modules in a vm context (as tests/prediction-recovery-intent.mjs does), so the MCP sources are loaded there; the transport and Access
// check are exercised above on the built bundle, here the registered publication is called directly with its verified principal.
Object.assign(world.ctx,{PredictionRecoveryIntent:Intent,FilmPersonAuthority,CanonicalCatalogReader,Headers,Uint32Array,DataView,atob,btoa,structuredClone,TextDecoder,ASSETS:{},INITIAL_PERSONAL_RATINGS:{},FILM_TITLE_DICTIONARY:[],PERSON_NAME_DICTIONARY:[]});
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+scopedImports('src/domain/admin-query.js','AdminQuery','const {normalizeFilmSearchText:fold}=FilmSearch;'),world.ctx);
for(const [source,name] of [['src/domain/data-health.js','DataHealth'],['src/domain/limbo-inventory.js','LimboInventory'],['src/domain/prediction-recovery.js','PredictionRecovery'],['src/domain/admin-actions.js','AdminActions']])vm.runInContext(scoped(source,name),world.ctx);
for(const source of ['src/admin/owner-reviews.js','src/admin/read.js','src/admin/limbo.js','src/prediction-diagnostics.js','src/admin/prediction-recovery.js','src/admin/prediction-recovery-intent.js','src/feature-flags.js','src/mcp.js'])vm.runInContext(fs.readFileSync(source,'utf8'),world.ctx);
vm.runInContext(mcpPublicationSources()+';globalThis.site=MCP_PUBLICATIONS["/mcp/site"];',world.ctx);
const predictionEnv=world.env;
const viaWorld=async(env,name,args)=>{const answered=await world.ctx.site.call({name,arguments:args},'2025-11-25',env,{waitUntil(){}},{email:OWNER,subject:'owner-identity'});assert.ok(answered.result,JSON.stringify(answered));return {error:answered.result.isError===true,data:answered.result.structuredContent??null,text:answered.result.content?.[0]?.text};};
const predictionConfirm=(action,args,idempotencyKey)=>viaWorld(predictionEnv,'admin_execute',{action,step:'confirm',idempotencyKey,...args});
const predictionRun=(action,confirmation)=>viaWorld(predictionEnv,'admin_execute',{action,step:'run',confirmation});
const intents=()=>sql(world.file,'SELECT film_id,state FROM prediction_recovery_intent ORDER BY film_id');
const assessed=await viaWorld(predictionEnv,'admin_preview',{action:'prediction_recovery_intent',films:'tmdb_1,tmdb_2',mode:'prediction_only'});
assert.equal(assessed.data.confirmable,true,JSON.stringify(assessed.data));assert.deepEqual(intents(),[]);
const request={films:'tmdb_1,tmdb_2',mode:'prediction_only',scopeHash:assessed.data.scopeHash};
assert.equal((await predictionConfirm('prediction_recovery_intent',{...request,scopeHash:'0'.repeat(64)},idem())).data.refusal,'stale_scope');
const stalled=await predictionConfirm('prediction_recovery_intent',{...request,films:'tmdb_3',scopeHash:(await viaWorld(predictionEnv,'admin_preview',{action:'prediction_recovery_intent',films:'tmdb_3',mode:'prediction_only'})).data.scopeHash},idem());
const cohort=await predictionConfirm('prediction_recovery_intent',request,idem());
assert.equal(cohort.error,false,JSON.stringify(cohort));assert.deepEqual(intents(),[],'a confirmation writes no intent');
const confirmed=await predictionRun('prediction_recovery_intent',cohort.data.confirmation);
assert.equal(confirmed.data.status,'confirmed',JSON.stringify(confirmed));assert.equal(confirmed.data.readback.cohort.state,'active');
assert.equal((await predictionRun('prediction_recovery_intent',cohort.data.confirmation)).data.status,'replayed');
assert.equal(intents().length,2);
// The first cohort moved the revision: the confirmation issued before it no longer matches (the writer's compare-and-swap).
assert.equal((await predictionRun('prediction_recovery_intent',stalled.data.confirmation)).data.refusal,'stale_scope');
assert.equal(intents().length,2);
const cohortId=confirmed.data.receipt.cohortId;
const cancellable=await viaWorld(predictionEnv,'admin_preview',{action:'prediction_recovery_cancel',cohortId});
assert.equal(cancellable.data.cohort.state,'active');
const cancel=await predictionConfirm('prediction_recovery_cancel',{cohortId},idem());
const unrun=await predictionConfirm('prediction_recovery_cancel',{cohortId},idem());
const cancelled=await predictionRun('prediction_recovery_cancel',cancel.data.confirmation);
assert.equal(cancelled.data.status,'cancelled',JSON.stringify(cancelled));assert.equal(cancelled.data.readback.cohort.state,'cancelled');
assert.equal((await predictionRun('prediction_recovery_cancel',cancel.data.confirmation)).data.status,'already_cancelled');
// After expiry only the confirmation that ran is replayed; another one for the same, now cancelled, cohort is refused.
const worldDate=world.ctx.Date;
world.ctx.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[RealNow()+11*60000]));}static now(){return RealNow()+11*60000;}};
assert.equal((await predictionRun('prediction_recovery_cancel',unrun.data.confirmation)).data.refusal,'confirmation_expired');
assert.equal((await predictionRun('prediction_recovery_cancel',cancel.data.confirmation)).data.status,'already_cancelled');
world.ctx.Date=worldDate;

probe.restore();
fs.rmSync(root,{recursive:true,force:true});
console.log('MCP admin actions: '+ACTIONS.length+' capabilities; preview writes nothing; forged, expired, re-targeted, stale and unauthorised calls change nothing; lost replies replay');
