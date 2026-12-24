// AIR-922 (ADR 0245 node P8, gap G1): the REAL loader (AIR-923, src/prediction-legacy-holder-loader.js) -> the REAL P4 comparator -> the REAL lease-free import writer, on a legacy-writer-shaped world and the real
// 0064/0068 chain. The legacy world helpers below are a copy of the AIR-923 fixture (independent fixtures, no shared test module); nothing here is a mirror of a loader output shape: the holders are what the loader emits.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import * as L from '../src/prediction-legacy-holder-loader.js';
import * as Rec from '../src/film-prediction-reconciler.js';
import * as SB from '../src/prediction-shadow-backfill.js';
import {fingerprintIdentityOf} from '../src/film-prediction-repository.js';
import {fingerprintKey} from '../src/prediction-d1.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {assess as assessRaw,fingerprintFixture} from './prediction-p0/assessor.mjs';
const ASSESSOR='assessor-v1';
const PROFILE='a'.repeat(64);   // the real profile hash is a SHA-256 hex digest (the stored column is constrained to it)
const assess=Object.assign((...a)=>assessRaw(...a),{contract:ASSESSOR});
import * as R from '../src/film-prediction-repository.js';
import * as MC from '../src/prediction-migration-control.js';

const clockBase=Date.parse('2026-12-10T12:00:00.000Z');let tick=0;const clock=()=>new Date(clockBase+(tick++)*1000).toISOString();
const T='2026-12-10T10:00:00.000Z';
const H=value=>sha256Hex(canonicalJson(value));
const q=text=>"'"+String(text).replace(/'/g,"''")+"'";
const lit=v=>v==null?'NULL':typeof v==='number'?String(v):q(v);
const utf8=text=>new TextEncoder().encode(text).length;

// ---- a legacy world: real tables, legacy-writer-shaped objects -----------------------------------------------------------------------------------------------------------------------------------
function legacyWorld({schema=Infinity}={}){
 const file=migrated(schema),objects=new Map(),seen=[],stats={reads:0,keys:[]};
 const db=d1Standin(file,{onQuery:text=>{seen.push(text);}});
 // the bounded reader contract: null for a missing object, {bytes,text} with text null over the limit (the size is known before any allocation)
 const readObject=async(key,{maxBytes}={})=>{
  stats.reads++;stats.keys.push(key);
  if(!objects.has(key))return null;
  const text=objects.get(key),bytes=utf8(text);
  return {bytes,text:bytes>maxBytes?null:text};
 };
 const put=(key,value)=>{objects.set(key,typeof value==='string'?value:JSON.stringify(value));};
 const insert=(table,row)=>sql(file,'INSERT INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(lit).join(',')+')');
 // the legacy writer: body={...content,filmId}, hash over the canonical body without its own hash (evidence INCLUDED), content-addressed key, digest of the canonical stored body
 const fingerprintOf=(id,label,{supported=10,evidence=true,schemaVersion=1,prompt=1}={})=>{
  const {fingerprintHash:_h,...content}=fingerprintFixture({label,supported,notApplicable:2,evidence});
  const body={...content,filmId:id};body.fingerprintHash=H({...content,filmId:id});
  return {body,hash:body.fingerprintHash,key:fingerprintKey(id,body.fingerprintHash),digest:H(body),schemaVersion,prompt};
 };
 // the committed row as `saveFingerprint` writes it: features_json is `featuresOf(value)` (provenance included; the immutable body omits it)
 const featuresJson=(fp,{generatedAt,produced='generated',previous=null,fields})=>JSON.stringify({fingerprintHash:fp.hash,fingerprintSchemaVersion:fp.schemaVersion,fingerprintPromptVersion:fp.prompt,invalidatedAt:null,generatedAt,produced,previous,plotMechanics:[],moodLabels:[],execution:{},...(fields?{fields}:{})});
 const writeFingerprintRow=(id,fp,{generatedAt='2026-11-01T10:00:00.000Z',invalidatedAt=null,produced='generated',previous=null,fields,features}={})=>{
  put(fp.key,fp.body);
  insert('prediction_fingerprint',{film_id:id,fingerprint_hash:fp.hash,schema_version:fp.schemaVersion,prompt_version:fp.prompt,generated_at:generatedAt,invalidated_at:invalidatedAt,r2_key:fp.key,content_sha256:fp.digest,features_json:features??featuresJson(fp,{generatedAt,produced,previous,fields})});
 };
 const recordOf=(id,fp,generatedAt,extra={})=>({filmId:id,fingerprintHash:fp.hash,fingerprintSchemaVersion:fp.schemaVersion,fingerprintPromptVersion:fp.prompt,generatedAt,produced:'generated',previous:null,...extra});
 const recordKey=(id,fp)=>'enrichment/films/'+encodeURIComponent(id)+'/fingerprint-generations/'+fp.hash+'-s'+fp.schemaVersion+'-p'+fp.prompt+'.json';
 const retainFingerprint=(id,fp,generatedAt,extra)=>{put(fp.key,fp.body);put(recordKey(id,fp),recordOf(id,fp,generatedAt,extra));};
 // a stored prediction body; its content hash is the canonical digest and the R2 key is by that digest
 const predictionOf=(id,fp,{rating=3.5,at='2026-11-02T10:00:00.000Z',run='run-1',profile=PROFILE,omit=[]}={})=>{
  const payload={filmId:id,predictedRating:rating,probability4Plus:0.4,confidence:'medium',generatedAt:at,tasteProfileVersion:3,tasteProfileHash:profile,fingerprintHash:fp.hash,fingerprintSchemaVersion:fp.schemaVersion,fingerprintPromptVersion:fp.prompt,predictionPromptVersion:2,runId:run,trigger:'scheduled'};
  for(const k of omit)delete payload[k];
  const digest=H(payload),key='enrichment/films/'+encodeURIComponent(id)+'/predictions/'+digest+'.json';
  return {payload,digest,key,at,profile};
 };
 const writePointer=(id,p,fp,{store=true,display}={})=>{
  if(store)put(p.key,p.payload);
  insert('prediction_pointer',{film_id:id,taste_profile_version:3,taste_profile_hash:p.profile,fingerprint_hash:fp.hash,fingerprint_schema_version:fp.schemaVersion,prediction_prompt_version:2,predicted_rating:p.payload.predictedRating,r2_key:p.key,content_sha256:p.digest,updated_at:p.at,display_json:display??JSON.stringify(p.payload)});
 };
 const writeLineage=(id,p,fp,{replacedAt,store=true,rating,display}={})=>{
  if(store)put(p.key,p.payload);
  insert('prediction_lineage',{film_id:id,replaced_at:replacedAt,predicted_rating:rating??p.payload.predictedRating,taste_profile_version:3,fingerprint_hash:fp.hash,r2_key:p.key,content_sha256:p.digest,display_json:display??JSON.stringify({...p.payload,replacedAt})});
 };
 return {file,db,objects,seen,stats,readObject,put,insert,fingerprintOf,writeFingerprintRow,retainFingerprint,recordOf,recordKey,predictionOf,writePointer,writeLineage};
}
// identity: tmdb_1 -> film:1; tmdb_2 and lid_2 -> film:2; tmdb_9 unproven; tmdb_8 conflict
const IDENTITY={tmdb_1:'film:1',tmdb_2:'film:2',lid_2:'film:2',tmdb_4:'film:4',tmdb_5:'film:5'};
const FENCES={tmdb_9:'identity_unproven',tmdb_8:'identity_conflict'};
const resolve=key=>FENCES[key]?{fence:FENCES[key]}:IDENTITY[key]?{filmId:IDENTITY[key]}:{fence:'identity_unproven'};
const spellingsOf=filmId=>Object.entries(IDENTITY).filter(([,f])=>f===filmId).map(([k])=>k);
const MAPPING='mapping-digest-1';
// the REAL ADR 0035 rule of src/domain, loaded as the Worker bundle loads it, with pinned inputs
const domain=vm.runInNewContext(['profile-impact','prediction-compatibility','fingerprint-compatibility'].map(f=>fs.readFileSync('src/domain/'+f+'.js','utf8')).join('\n')+'\n;({predictionTransitionCompatibility})',{});
const BASE=JSON.parse(fs.readFileSync('src/enrichment.js','utf8').split('\n').find(line=>line.startsWith('const FINGERPRINT_SCHEMA_BASE=')).replace('const FINGERPRINT_SCHEMA_BASE=','').replace(/;\s*$/,''));
const ruleOf=(target={fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:2},profile={version:3,profileHash:PROFILE,lineage:[{version:3,profileHash:PROFILE,changeImpact:null}]},extra={})=>
 L.ruleCompatibility({evaluate:domain.predictionTransitionCompatibility,registry:[],target,profile,mode:{fingerprint:'strict',prompt:'strict',profile:'strict'},options:{vocabulary:BASE,digest:()=>null},optionsContract:'fingerprint-options-v1',evaluatorVersion:'adr0035-v1',metadataRevision:'genres-r1',assessorContract:ASSESSOR,...extra});
const CMP=ruleOf().pin;
const pinOf=async(w,mapping=MAPPING,mappingNow=()=>mapping,comparison=CMP)=>({identity:await L.readInventoryIdentity(w.db),mappingDigest:mapping,readMappingDigest:async()=>mappingNow(),comparison});
// a stub provider carries a pin too (the comparison context is part of the source pin)
const stubProvider=fn=>Object.assign(fn,{pin:CMP,assessorContract:ASSESSOR});
const options=async(w,extra={})=>{const compatibility=extra.compatibility??ruleOf();return {db:w.db,readObject:w.readObject,resolve,spellingsOf,compatibility,pin:await pinOf(w,MAPPING,undefined,compatibility.pin??CMP),...extra};};

// the standard corpus: film:1 clean; film:2 two spellings with a repeated ref and an older lineage version whose generation record is retained; tmdb_9 fenced; film:4 current fingerprint only
async function corpus(){
 const w=legacyWorld();
 const f1=w.fingerprintOf('tmdb_1','f1'),p1=w.predictionOf('tmdb_1',f1);
 w.writeFingerprintRow('tmdb_1',f1,{fields:['plotMechanics']});w.writePointer('tmdb_1',p1,f1);
 const f2a=w.fingerprintOf('tmdb_2','f2-old',{supported:2}),f2b=w.fingerprintOf('tmdb_2','f2-new',{supported:10});
 w.retainFingerprint('tmdb_2',f2a,'2026-10-01T09:00:00.000Z');
 w.writeFingerprintRow('tmdb_2',f2b,{generatedAt:'2026-11-05T09:00:00.000Z',previous:{fingerprintHash:f2a.hash,fingerprintSchemaVersion:1,fingerprintPromptVersion:1}});
 const p2old=w.predictionOf('tmdb_2',f2a,{rating:2.5,at:'2026-10-02T10:00:00.000Z',run:'run-0'}),p2=w.predictionOf('tmdb_2',f2b,{rating:4,at:'2026-11-06T10:00:00.000Z',run:'run-2'});
 w.writePointer('tmdb_2',p2,f2b);w.writeLineage('tmdb_2',p2old,f2a,{replacedAt:'2026-11-06T10:00:00.000Z'});w.writeLineage('tmdb_2',p2old,f2a,{replacedAt:'2026-11-06T10:00:01.000Z'});
 const f2c=w.fingerprintOf('lid_2','f2-lid',{supported:6}),p2lid=w.predictionOf('lid_2',f2c,{rating:3,at:'2026-11-08T10:00:00.000Z',run:'run-x'});
 w.writeFingerprintRow('lid_2',f2c);w.writePointer('lid_2',p2lid,f2c);
 const f9=w.fingerprintOf('tmdb_9','f9'),p9=w.predictionOf('tmdb_9',f9);
 w.writeFingerprintRow('tmdb_9',f9);w.writePointer('tmdb_9',p9,f9);w.writeLineage('tmdb_9',p9,f9,{replacedAt:'2026-11-07T00:00:00.000Z'});
 const f4=w.fingerprintOf('tmdb_4','f4');w.writeFingerprintRow('tmdb_4',f4);
 return {w,f1,p1,f2a,f2b,p2old,p2,f2c,p2lid,f9,p9,f4};
}
const drain=async iterable=>{const out=[];for await(const item of iterable)out.push(item);return out;};
const opOf=(token,seed)=>SB.operationBinding({token,manifestDigest:sha256Hex('p8g1:manifest:'+seed),counts:{films:2,inventoried:4,recorded:4,unaccounted:0,fenced:0,unavailable:0},limits:{pageLimit:50,maxPages:100}});
let SOURCE_PIN=null;   // the pin of the REAL loader run (its loaderVersion and inventory digest), assigned before the operation is built
function relWorld({films=4,options={},repoOptions={}}={}){
 const file=migrated();
 sql(file,'INSERT INTO film (id,contract_version,original_title,updated_at) VALUES '+Array.from({length:films},(_,i)=>`('film:${i+1}',1,'Film ${i+1}','${T}')`).join(','));
 sql(file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1");sql(file,"UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1");sql(file,"UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1");
 sql(file,`UPDATE prediction_migration_control SET journal_active=1,main_gen0=(SELECT generation FROM prediction_domain_authority WHERE id=1),aux_gen0=(SELECT generation FROM prediction_aux_authority WHERE id=1),recovery_rev0=(SELECT revision FROM prediction_recovery_revision WHERE id=1) WHERE id=1`);
 const db=d1Standin(file,options);
 const base=R.createFilmPredictionRepository(db,{now:clock,...repoOptions});
 // the shadow operation as the P8 token pins it, read from the live control row and both markers (the activation is on, as an authorized shadow phase is)
 const pin=(seed='op',tok={})=>{const c=sql(file,'SELECT activated_seq a,main_gen0 m,aux_gen0 x,recovery_rev0 r,fence_epoch e FROM prediction_migration_control WHERE id=1')[0];
  const body={version:SB.SHADOW_BACKFILL_VERSION,passId:'pass-'+seed,activatedSeq:c.a,baselines:{main:c.m,aux:c.x,recovery:c.r},counters:{main:0,aux:0,recovery:0},journalHigh:0,fenceEpoch:c.e,modes:{main:'d1',aux:'d1'},identityDigest:'a'.repeat(64),source:SOURCE_PIN,...tok};
  return opOf({...body,digest:MC.digestOf(body)},seed);};
 const fence=(extra={},operation=pin())=>({control:{journalActive:true,operation:typeof operation==='string'?pin(operation):operation},...extra});
 // the writer seam's observation is the loader's own source pin (assigned from the real run); a key given explicitly is never defaulted
 const withSource=x=>({sourceObservation:SOURCE_PIN,...x,provider:x.provider&&!('sourcePin' in x.provider)?{...x.provider,sourcePin:SOURCE_PIN}:x.provider});
 const repo={...base,planHistoricalImport:x=>base.planHistoricalImport(withSource(x)),importHistorical:x=>base.importHistorical(withSource(x))};
 const current=async film=>R.expectedFromOutcome((await repo.readCurrent([film]))[film]);
 const op=pin();
 return {file,db,repo,fence,pin,current,op};
}

// ---- loader output -> P4 -> real import writer -----------------------------------------------------------------------------------------------------------------------------------------------------
const {w:legacy,f1,p1}=await corpus();
{const o=await options(legacy);SOURCE_PIN=L.sourcePinOf(o.pin.identity,o.pin.mappingDigest,o.pin.comparison);assert.match(SOURCE_PIN.inventoryDigest,/^[0-9a-f]{64}$/);}
const items=await drain(L.createInventory(await options(legacy)).items);
const reconcileOf=item=>Rec.reconcileHolders({film:item.film,holders:item.holders},{resolve,assess});
const rel=relWorld({films:6});
const results={};
for(const item of items){
 if(!item.film)continue;
 const out=reconcileOf(item);
 const filmId=item.film;
 const res=await rel.repo.importHistorical({filmId,expected:{state:'absent'},holders:item.holders,reconciled:out,identity:{spellings:spellingsOf(filmId)},provider:{recompute:async()=>reconcileOf(item)},fence:rel.fence()});
 results[filmId]={outcome:out.result.outcome,res};
}
const count=(file,table,film)=>sql(file,'SELECT COUNT(*) n FROM '+table+" WHERE film_id='"+film+"'")[0].n;
// film:1 (clean): the loader's own output imports as one canonical Film: pointer, the occurrence with its bound identity, the verified source digest
assert.equal(results['film:1'].res.ok,true,JSON.stringify(results['film:1'].res));assert.equal(results['film:1'].outcome,'chosen');
assert.deepEqual([count(rel.file,'film_prediction_pointer','film:1'),count(rel.file,'film_prediction_fingerprint_generation','film:1'),count(rel.file,'film_prediction_version','film:1')],[1,1,1]);
const gen=sql(rel.file,"SELECT origin,prompt_version_source,produced FROM film_prediction_fingerprint_generation WHERE film_id='film:1'")[0];
assert.deepEqual([gen.origin,gen.prompt_version_source],['legacy_import','recorded']);
assert.equal(sql(rel.file,"SELECT version_id FROM film_prediction_pointer WHERE film_id='film:1'")[0].version_id,results['film:1'].res.decision.versionId);
// replay of the same loader output is a replay
const item1=items.find(i=>i.film==='film:1');
const again=await rel.repo.importHistorical({filmId:'film:1',expected:await (async()=>R.expectedFromOutcome((await rel.repo.readCurrent(['film:1']))['film:1']))(),holders:item1.holders,reconciled:reconcileOf(item1),identity:{spellings:spellingsOf('film:1')},provider:{recompute:async()=>reconcileOf(item1)},fence:rel.fence()});
assert.equal(again.outcome,'replay',JSON.stringify(again));
// film:2: a HISTORY-only version without a proven occurrence does not hold the Film back (ADR 0245 section 9 step 1): the current is imported, that version is kept only as an `unproven` observation, never as a version row
assert.equal(results['film:2'].outcome,'chosen');assert.equal(results['film:2'].res.ok,true,JSON.stringify(results['film:2'].res));
assert.equal(count(rel.file,'film_prediction_pointer','film:2'),1);{const u=sql(rel.file,"SELECT content_hash c, version_id v FROM film_prediction_reconciliation WHERE film_id='film:2' AND kind='prediction' AND classification='unproven'");
 assert.equal(u.length,1);assert.equal(u[0].v,null);assert.equal(sql(rel.file,"SELECT COUNT(*) n FROM film_prediction_version WHERE film_id='film:2' AND version_id='"+u[0].c+"'")[0].n,0);}
// film:4: the current fingerprint alone proves no prediction: evidence only, no pointer, the occurrence of its own (importable) is kept with its observation
assert.equal(results['film:4'].outcome,'unproven');assert.equal(count(rel.file,'film_prediction_pointer','film:4'),0);
// an evidence-only occurrence (importable:false, a first immutable record), exactly as the loader emits it, is never stored as an occurrence of a Film that DOES import and is never bound by the chosen plan
{
 const evOnly=items.find(i=>i.film==='film:2').holders.flatMap(h=>h.generations||[]).find(g=>g.importable===false);
 assert.ok(evOnly&&evOnly.importBlock==='evidence_only_first_record','the real loader emitted an evidence-only occurrence');
 const relB=relWorld({films:6});
 const holders=items.find(i=>i.film==='film:1').holders.map(h=>({...h,generations:[...h.generations,{...evOnly}]}));
 const out=Rec.reconcileHolders({film:'film:1',holders},{resolve,assess});
 const res=await relB.repo.importHistorical({filmId:'film:1',expected:{state:'absent'},holders,reconciled:out,identity:{spellings:spellingsOf('film:1')},provider:{recompute:async()=>out},fence:relB.fence()});
 assert.equal(res.ok,true,JSON.stringify(res));
 assert.equal(count(relB.file,'film_prediction_fingerprint_generation','film:1'),1,'the evidence-only occurrence is not stored');
 assert.ok(res.evidenceOnly.some(e=>e.ref===evOnly.eventId&&/generation_not_importable/.test(e.reason)),'it is reported as evidence only');
}
// the recovery source scope must be the inventory observation THIS operation pinned (the loader's own pin digest): the same digest is accepted, any other observation or a withdrawn mapping is typed unavailable
{
 const relC=relWorld({films:6}),item=items.find(i=>i.film==='film:1'),out=reconcileOf(item);
 const plan=async recovery=>relC.repo.planHistoricalImport({filmId:'film:1',expected:{state:'absent'},holders:item.holders,reconciled:out,identity:{spellings:spellingsOf('film:1')},provider:{recompute:async()=>out},controlRecords:{recovery},fence:relC.fence()});
 const proven=await plan({mapped:[],revision:1,complete:true,absenceProven:true,sourceScope:SOURCE_PIN.inventoryDigest});
 assert.equal(proven.ok,true,JSON.stringify(proven));assert.equal(proven.recovery.status,'none_proven');assert.equal(proven.recovery.sourceScope,SOURCE_PIN.inventoryDigest);
 const moved=await plan({mapped:[],revision:1,complete:true,absenceProven:true,sourceScope:sha256Hex('another observation')});
 assert.equal(moved.recovery.status,'unavailable');assert.equal(moved.recovery.blocker,'recovery_scope_mismatch');assert.equal(moved.recovery.receipt,false);
 // a closing observation that failed (the loader's own `withdrawn`) is never a proof
 const withdrawn=await plan({mapped:[],revision:1,complete:false,withdrawn:'mapping_moved',sourceScope:SOURCE_PIN.inventoryDigest});
 assert.equal(withdrawn.recovery.status,'unavailable');assert.equal(withdrawn.recovery.blocker,'recovery_withdrawn');
}
// the input observation must be the one the verified operation pinned: a valid operation B (the loader's own pin under ANOTHER canonical mapping, and under another comparison) with the holders, spellings and
// decision of the real observation A and NO recovery supplied is refused and non-executable, with no statements and nothing written
{
 const relD=relWorld({films:6}),item=items.find(i=>i.film==='film:1'),out=reconcileOf(item),o=await options(legacy);
 const base={filmId:'film:1',expected:{state:'absent'},holders:item.holders,reconciled:out,identity:{spellings:spellingsOf('film:1')},provider:{recompute:async()=>out,sourcePin:SOURCE_PIN},sourceObservation:SOURCE_PIN};
 const good=await relD.repo.planHistoricalImport({...base,fence:relD.fence()});
 assert.equal(good.ok,true,JSON.stringify(good));assert.ok(good.statements.length>0);
 const before=count(relD.file,'film_prediction_pointer','film:1');
 for(const [label,pin] of [['another canonical mapping',L.sourcePinOf(o.pin.identity,'another-mapping',o.pin.comparison)],['another comparison context',L.sourcePinOf(o.pin.identity,o.pin.mappingDigest,'another-comparison')]]){
  assert.notEqual(pin.inventoryDigest,SOURCE_PIN.inventoryDigest,label);
  const opB=relD.pin('opB-'+label,{source:pin});
  const plan=await relD.repo.planHistoricalImport({...base,fence:relD.fence({},opB)});
  assert.equal(plan.ok,false,label);assert.equal(plan.refusal,'fence_required',label);assert.match(plan.detail,/source_observation_mismatch/,label);assert.equal(plan.statements,undefined,'no statements are planned ('+label+')');
  const run=await relD.repo.importHistorical({...base,fence:relD.fence({},opB)});
  assert.equal(run.ok,false,label);assert.equal(count(relD.file,'film_prediction_pointer','film:1'),before,'nothing is written ('+label+')');
  // the observation of B beside the holders/provider of A is refused as well (the provider's pin is A's)
  const mixed=await relD.repo.planHistoricalImport({...base,sourceObservation:pin,fence:relD.fence({},opB)});
  assert.equal(mixed.ok,false,label);assert.match(mixed.detail,/provider_source_mismatch/,label);
 }
}
console.log('film-prediction-import-loader: ok');
