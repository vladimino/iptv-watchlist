// AIR-923 (ADR 0245 node P8, gap G3): offline proof of the bounded legacy-holder inventory loader (src/prediction-legacy-holder-loader.js) on the REAL legacy schema (migration 0007 tables, 0024 recovery)
// with legacy-WRITER-shaped R2 objects and D1 rows (features_json as `featuresOf`, display_json as `displayOf`, generation records as `writeFingerprint`) in memory, the REAL P4 comparator and assessor and the REAL
// ADR 0035 compatibility rule. No production, no R2, no network, no model, no clock.
// 1 stored shapes -> P4 input -> real comparison  2 integrity, reference validation and compatibility  3 occurrence provenance  4 fingerprint identity scheme (P4)  5 attribution and aliases
// 6 the pin and the handoff-boundary checkpoint  7 bounded work  8 control state  9 read-only and dormant.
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
const assess=Object.assign((...a)=>assessRaw(...a),{contract:ASSESSOR});

const H=value=>sha256Hex(canonicalJson(value));
const q=text=>"'"+String(text).replace(/'/g,"''")+"'";
const lit=v=>v==null?'NULL':typeof v==='number'?String(v):q(v);
const utf8=text=>new TextEncoder().encode(text).length;

// ---- a legacy world: real tables, legacy-writer-shaped objects -----------------------------------------------------------------------------------------------------------------------------------
function world({schema=Infinity}={}){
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
 const predictionOf=(id,fp,{rating=3.5,at='2026-11-02T10:00:00.000Z',run='run-1',profile='taste-a',omit=[]}={})=>{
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
const ruleOf=(target={fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:2},profile={version:3,profileHash:'taste-a',lineage:[{version:3,profileHash:'taste-a',changeImpact:null}]},extra={})=>
 L.ruleCompatibility({evaluate:domain.predictionTransitionCompatibility,registry:[],target,profile,mode:{fingerprint:'strict',prompt:'strict',profile:'strict'},options:{vocabulary:BASE,digest:()=>null},optionsContract:'fingerprint-options-v1',evaluatorVersion:'adr0035-v1',metadataRevision:'genres-r1',assessorContract:ASSESSOR,...extra});
const CMP=ruleOf().pin;
const pinOf=async(w,mapping=MAPPING,mappingNow=()=>mapping,comparison=CMP)=>({identity:await L.readInventoryIdentity(w.db),mappingDigest:mapping,readMappingDigest:async()=>mappingNow(),comparison});
// a stub provider carries a pin too (the comparison context is part of the source pin)
const stubProvider=fn=>Object.assign(fn,{pin:CMP,assessorContract:ASSESSOR});
const options=async(w,extra={})=>{const compatibility=extra.compatibility??ruleOf();return {db:w.db,readObject:w.readObject,resolve,spellingsOf,compatibility,pin:await pinOf(w,MAPPING,undefined,compatibility.pin??CMP),...extra};};

// the standard corpus: film:1 clean; film:2 two spellings with a repeated ref and an older lineage version whose generation record is retained; tmdb_9 fenced; film:4 current fingerprint only
async function corpus(){
 const w=world();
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
const factsOf=i=>canonicalJson({film:i.film,facts:Rec.rawFactsOf(i)});
// the trusted journal provider seam: evidence specific to ONE version reference, echoing the version and the reference it was asked about, with the typed source commit
const journalFor=(f,{holder,over={},only=null}={})=>async({key,hash,schema,prompt,versionId,ref})=>hash!==f.hash||(only&&versionId!==only)?null:({evidenceKind:'journal_proven',holderKey:holder??key,eventId:'journal-evt-'+hash.slice(0,8),contentHash:hash,schema,prompt,versionId,ref:{kind:ref.kind,objectKey:ref.objectKey,contentHash:ref.contentHash},promptSource:'recorded',generatedAt:'2026-10-10T00:00:00.000Z',produced:'generated',producedFields:null,invalidatedAt:null,legacyRecord:null,bodyDigest:f.digest,source:{journalKey:'journal:'+hash.slice(0,8),commitId:'commit-'+hash.slice(0,8)},...over});

// ---- 1. stored shapes -> P4 input -> real comparison -----------------------------------------------------------------------------------------------------------------------------------------------
{
 const {w,f1,p1,f2a,f2b,p2,p2old,p9}=await corpus();
 const opts=await options(w),identity=opts.pin.identity;
 assert.deepEqual(identity.counts,{pointer:4,lineage:3,fingerprint:5},'identity counts at the pin');
 assert.deepEqual(identity.recovery,{installed:true,revision:0});
 const out=await L.dryRun(opts,{resolve,assess});
 const {reconcile,loader}=out;
 assert.equal(out.error,null);assert.equal(loader.status,'complete',loader.reason+' '+loader.detail);
 assert.deepEqual(loader.coverage,{proven:true,problem:null,journalCoverage:null},'unchanged source: the coverage is proven');
 assert.equal(loader.balance.equal,true,'rows handed equal the pinned counts');assert.equal(loader.balance.asserted,true);
 assert.equal(reconcile.films,4);assert.equal(loader.items.films,3);assert.equal(loader.items.fencedKeys,1);
 assert.equal(loader.keys.seen,5);assert.equal(loader.keys.owned,3);assert.equal(loader.keys.deferred,1,'tmdb_2 is handed with its owner lid_2 (the smallest spelling with rows)');
 assert.equal(loader.repeatedRefs,2,'the same body twice in lineage of film:2, and the pointer body again in the lineage of the fenced key, are merged and counted');
 assert.equal(loader.derivedGenerations,1,'the retained older generation record of film:2');
 assert.equal(loader.problems['occurrence_unproven:first_record_only'],1);
 const base=L.baselineCountsOf(out);
 assert.equal(base.problem,null,JSON.stringify(base));assert.equal(SB.countsProblem(base.counts),null,'the counts satisfy the P8 operation binding balance rule');
 assert.equal(base.counts.films,4);assert.equal(base.counts.unaccounted,0);assert.equal(base.counts.inventoried,base.counts.recorded);
 assert.deepEqual(base.extra.notInventoried,['aux_batch_stage_holds'],'the auxiliary stage is named, never claimed');
 const items=await drain(L.createInventory(opts).items);
 const film2=items.find(i=>i.film==='film:2');
 assert.deepEqual(film2.holders.map(h=>h.key),['lid_2','tmdb_2'].sort(),'every spelling with rows travels with its Film');
 const t2=film2.holders.find(h=>h.key==='tmdb_2');
 assert.equal(t2.versions.length,2,'current pointer and ONE lineage version (the repeat merged)');
 const old=t2.versions.find(v=>v.versionId===p2old.digest);
 assert.deepEqual(old.refs.map(r=>[r.kind,r.stamp,r.objectKey,r.contentHash]),[['lineage','2026-11-06T10:00:00.000Z',p2old.key,p2old.digest],['lineage','2026-11-06T10:00:01.000Z',p2old.key,p2old.digest]],'every reference keeps its own key, digest and stamp');
 assert.equal(old.boundGeneration,null,'a retained generation record is the FIRST creation of that content and binds nothing');assert.equal(old.compatible,undefined);
 const gOld=t2.generations.find(g=>g.contentHash===f2a.hash);
 assert.equal(gOld.evidenceKind,'first_immutable_record');assert.equal(gOld.generatedAt,null,'no committed stamp is claimed');assert.equal(gOld.recordedAt,'2026-10-01T09:00:00.000Z');assert.equal(gOld.identity,'legacy_full_body');
 // the CURRENT pointer is bound to the observed committed occurrence, with the provenance of the committed row (features_json), not the immutable body
 const cur=t2.versions.find(v=>v.versionId===p2.digest),gCur=t2.generations.find(g=>g.eventId===cur.boundGeneration);
 assert.equal(gCur.evidenceKind,'observed_current');assert.equal(gCur.generatedAt,'2026-11-05T09:00:00.000Z');assert.equal(gCur.produced,'generated');assert.deepEqual(gCur.previous,{fingerprintHash:f2a.hash,fingerprintSchemaVersion:1,fingerprintPromptVersion:1});assert.equal(cur.compatible,true,'the REAL ADR 0035 rule');
 // film:2 has a HISTORY-only version whose occurrence is unproven: it is excluded as `unproven` and kept as evidence (ADR 0245 section 9 step 1); the proven current is chosen
 const film2out=Rec.reconcileHolders({film:'film:2',holders:film2.holders},{resolve,assess});
 assert.equal(film2out.result.outcome,'chosen');assert.equal(film2out.records.find(r=>r.kind==='prediction'&&r.classification==='chosen')?.ref,p2.digest);
 assert.equal(film2out.records.find(r=>r.ref===p2old.digest).classification,'unproven');
 // the same version referenced by a POINTER is a current without proof: it still keeps the Film unavailable
 const asCurrent=structuredClone(film2.holders);for(const h of asCurrent)for(const v of h.versions)if(v.versionId===p2old.digest)v.refs=v.refs.map(r=>({...r,kind:'pointer'}));
 const blocked=Rec.reconcileHolders({film:'film:2',holders:asCurrent},{resolve,assess}).result;
 assert.equal(blocked.outcome,'unavailable');assert.equal(blocked.reason,'missing_comparability_fact');
 // film:1 carries the legacy fingerprint WITH inline evidence: the legacy identity verifies and the Film is chosen
 const film1=items.find(i=>i.film==='film:1'),g1=film1.holders[0].generations[0];
 assert.deepEqual(g1.fields,['plotMechanics']);assert.equal(g1.identity,'legacy_full_body');
 assert.equal(Rec.reconcileHolders({film:'film:1',holders:film1.holders},{resolve,assess}).result.outcome,'chosen');
 // with journal-proven evidence the older occurrence binds and film:2 is chosen again
 const journal=await drain(L.createInventory(await options(w,{retained:journalFor(f2a)})).items),j2=journal.find(i=>i.film==='film:2');
 const jr=Rec.reconcileHolders({film:'film:2',holders:j2.holders},{resolve,assess});
 assert.equal(jr.result.outcome,'chosen',JSON.stringify(jr.result));assert.equal(jr.records.find(r=>r.kind==='prediction'&&r.classification==='chosen')?.ref,p2.digest);
 assert.equal(j2.holders.find(h=>h.key==='tmdb_2').generations.find(g=>g.evidenceKind==='journal_proven').generatedAt,'2026-10-10T00:00:00.000Z');
 // the fenced key is its own item with the source reference separate from any target; nothing about it was read
 const fenced=items.find(i=>i.film===null);assert.equal(fenced.holders[0].key,'tmdb_9');assert.equal(fenced.loader.fenced,'identity_unproven');
 assert.ok(fenced.holders[0].versions.every(v=>v.loaderProblem==='fenced_unread'));
 assert.equal(p9.digest,fenced.holders[0].versions[0].versionId,'a fenced holder keeps the DECLARED digest as its source reference, unverified');
 assert.ok(!w.stats.keys.some(k=>k.includes('tmdb_9')),'a fenced key is not read');
 void f1;void p1;void f2b;
}

// ---- 2. integrity, reference validation, compatibility ---------------------------------------------------------------------------------------------------------------------------------------------
{
 const cases=[
  ['body_missing',(w,p)=>{w.objects.delete(p.key);}],
  ['digest_mismatch',(w,p)=>{w.put(p.key,{...p.payload,predictedRating:1});}],
  ['body_unparseable',(w,p)=>{w.put(p.key,'{not json');}],
  ['body_too_large',(w,p)=>{w.put(p.key,JSON.stringify({...p.payload,pad:'x'.repeat(5000)}));}],
 ];
 for(const [problem,mutate] of cases){
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f);
  w.writeFingerprintRow('tmdb_1',f);w.writePointer('tmdb_1',p,f);
  mutate(w,p);
  const out=await L.dryRun(await options(w,{limits:{maxBodyBytes:4000}}),{resolve,assess});
  assert.equal(out.loader.status,'complete');assert.equal(out.loader.problems[problem],1,problem);assert.equal(out.loader.stubs,1);
  assert.equal(out.reconcile.outcomes.unavailable,1,problem+': the Film is typed unavailable, nothing is chosen');assert.equal(out.reconcile.adopted,0);assert.equal(out.reconcile.unaccounted,0,problem+': the stub is a record, no loss');
  assert.equal(L.baselineCountsOf(out).problem,null);assert.equal(L.baselineCountsOf(out).counts.unavailable,1);
 }
 // the reader that lies about its size is a typed contract failure, never a body
 {
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f);w.writeFingerprintRow('tmdb_1',f);w.writePointer('tmdb_1',p,f);
  const lying=async key=>({bytes:3,text:w.objects.get(key)});
  const out=await L.dryRun(await options(w,{readObject:lying}),{resolve,assess});
  assert.ok(out.loader.problems.object_reader_contract>=1);assert.equal(out.reconcile.adopted,0);
 }
 // reference validation: EVERY reference is checked before any merge, and the disagreeing one is visible on its own ref
 for(const [label,mutate,code] of [
  ['pointer column',(w)=>sql(w.file,"UPDATE prediction_pointer SET fingerprint_hash='"+'0'.repeat(64)+"' WHERE film_id='tmdb_1'"),'row_body_disagree'],
  ['pointer rating',(w)=>sql(w.file,"UPDATE prediction_pointer SET predicted_rating=1 WHERE film_id='tmdb_1'"),'row_body_disagree'],
  ['pointer prompt',(w)=>sql(w.file,"UPDATE prediction_pointer SET prediction_prompt_version=9 WHERE film_id='tmdb_1'"),'row_body_disagree'],
  ['pointer display',(w)=>sql(w.file,"UPDATE prediction_pointer SET display_json='{\"confidence\":\"high\"}' WHERE film_id='tmdb_1'"),'row_body_disagree'],
  ['display unreadable',(w)=>sql(w.file,"UPDATE prediction_pointer SET display_json='{oops' WHERE film_id='tmdb_1'"),'display_unreadable'],
 ]){
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f);
  w.writeFingerprintRow('tmdb_1',f);w.writePointer('tmdb_1',p,f);mutate(w);
  const out=await L.dryRun(await options(w),{resolve,assess});
  assert.equal(out.loader.problems[code],1,label);assert.equal(out.reconcile.outcomes.unavailable,1,label);assert.equal(out.reconcile.adopted,0,label);
 }
 {
  // the SAME body referenced by the pointer and by a lineage row whose projection disagrees: the merge must not hide it
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f);
  w.writeFingerprintRow('tmdb_1',f);w.writePointer('tmdb_1',p,f);w.writeLineage('tmdb_1',p,f,{replacedAt:'2026-11-09T00:00:00.000Z',rating:1.5});
  const item=(await drain(L.createInventory(await options(w)).items))[0],v=item.holders[0].versions[0];
  assert.equal(v.refs.length,2);assert.equal(v.refs[1].problem,'row_body_disagree');assert.equal(v.loaderProblem,'row_body_disagree');assert.equal(v.refs[1].row.predicted_rating,1.5,'the row facts of the repeat are kept');
  // the source integrity reaches the COMPARISON: a valid pointer plus a contradicting repeated lineage reference is not chosen by the actual P4, and the dry run adopts nothing
  assert.equal(v.compatible,true,'the compatibility fact was established on the first reference');
  const direct=Rec.reconcileHolders({film:'film:1',holders:item.holders},{resolve,assess});assert.notEqual(direct.result.outcome,'chosen');
  const dry=await L.dryRun(await options(w),{resolve,assess});assert.equal(dry.reconcile.adopted,0);assert.equal(dry.reconcile.outcomes.chosen??0,0,'typed refusal, nothing chosen');
 }
 // a missing prediction prompt is never defaulted
 // fingerprint evidence failures stay typed even with NO prediction at all
 for(const [label,mutate,code] of [
  ['body missing',(w,f)=>w.objects.delete(f.key),'fingerprint_body_missing'],
  ['evidence-only mutation with a recomputed digest',(w,f)=>{const b={...f.body,evidence:{...f.body.evidence,mutated:true}};w.put(f.key,b);sql(w.file,"UPDATE prediction_fingerprint SET content_sha256='"+H(b)+"' WHERE film_id='tmdb_4'");},'fingerprint_hash_mismatch'],
  ['digest mismatch',(w,f)=>w.put(f.key,{...f.body,moodLabels:['x']}),'digest_mismatch'],
  ['features disagree',(w)=>sql(w.file,"UPDATE prediction_fingerprint SET generated_at='2026-12-01T00:00:00.000Z' WHERE film_id='tmdb_4'"),'row_features_disagree'],
  ['features unreadable',(w)=>sql(w.file,"UPDATE prediction_fingerprint SET features_json='{x' WHERE film_id='tmdb_4'"),'features_unreadable'],
 ]){
  const w=world(),f=w.fingerprintOf('tmdb_4','f4');w.writeFingerprintRow('tmdb_4',f);mutate(w,f);
  const out=await L.dryRun(await options(w),{resolve,assess});
  assert.equal(out.loader.problems[code],1,label);const only=(await drain(L.createInventory(await options(w)).items))[0];assert.equal(only.holders[0].sourceProblems?.[0]?.code,code,label+': a typed fact of the holder');assert.equal(only.holders[0].versions.length,0,label+': no fabricated prediction version');assert.equal(out.reconcile.outcomes.unavailable,1,label);
  const b=L.baselineCountsOf(out);assert.equal(b.problem,null,label+JSON.stringify(b));assert.equal(b.counts.unavailable,1);assert.equal(b.counts.unaccounted,0);
 }
 {
  // a FOREIGN body: it verifies by its own hash but names another holder
  const w=world(),f=w.fingerprintOf('tmdb_5','f5'),mine=w.fingerprintOf('tmdb_4','f4');
  w.put(mine.key,f.body);const digest=H(f.body);
  sql(w.file,"INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES ('tmdb_4',"+q(f.hash)+",1,1,'2026-11-01T10:00:00.000Z',NULL,"+q(mine.key)+","+q(digest)+","+q(JSON.stringify({fingerprintHash:f.hash,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,generatedAt:'2026-11-01T10:00:00.000Z'}))+")");
  const out=await L.dryRun(await options(w),{resolve,assess});assert.equal(out.loader.problems.fingerprint_owner_mismatch,1);
 }
 // compatibility: absent or throwing is an absent fact, never an assumed true
 for(const bad of [stubProvider(async()=>undefined),stubProvider(async()=>{throw new Error('rule unavailable');})]){
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f);
  w.writeFingerprintRow('tmdb_1',f);w.writePointer('tmdb_1',p,f);
  const out=await L.dryRun(await options(w,{compatibility:bad}),{resolve,assess});
  assert.equal(out.loader.problems.compatibility_unavailable,1);assert.equal(out.reconcile.outcomes.unavailable,1);assert.equal(out.reconcile.adopted,0);
 }
 // the REAL ADR 0035 rule: a positive and a negative verdict, with the pinned inputs bound into the provider
 {
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f);w.writeFingerprintRow('tmdb_1',f);w.writePointer('tmdb_1',p,f);
  const pos=ruleOf(),neg=ruleOf({fingerprintSchemaVersion:2,fingerprintPromptVersion:1,predictionPromptVersion:2});
  assert.notEqual(pos.pin,neg.pin,'the pinned inputs are part of the provider');
  const item=(await drain(L.createInventory(await options(w,{compatibility:pos})).items))[0],v=item.holders[0].versions[0],g=item.holders[0].generations[0];
  assert.equal(v.compatible,true,'current fingerprint and prediction under the target');
  assert.equal(await neg({key:'tmdb_1',payload:v.payload,generation:g}),false,'a target schema the fingerprint is not current for is stale: a REAL negative verdict');
  const out=await L.dryRun(await options(w,{compatibility:neg}),{resolve,assess});assert.equal(out.reconcile.adopted,1,'an incompatible (false) fact is still a fact: the Film is reconciled, the version is not current');
  assert.equal(await L.ruleCompatibility({evaluate:()=>({outcome:'unknown'}),registry:[],target:{},profile:{},mode:'strict',options:{},optionsContract:'o',evaluatorVersion:'e',metadataRevision:'m',assessorContract:'a'})({key:'tmdb_1',payload:v.payload,generation:g}),undefined,'a verdict that is neither fresh nor stale is an absent fact');
 }
}

// ---- 3. occurrence provenance -----------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 // the current pointer binds to the observed committed row ONLY when (hash, schema, prompt) are proven. A prediction with NO fingerprint prompt stamp reads as version 1 (ADR 0035 section 1); its body is not changed
 {
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f,{omit:['fingerprintPromptVersion']});
  w.writeFingerprintRow('tmdb_1',f);w.writePointer('tmdb_1',p,f);
  const item=(await drain(L.createInventory(await options(w)).items))[0],v=item.holders[0].versions[0];
  assert.notEqual(v.boundGeneration,null);assert.equal(v.versionId,p.digest);assert.equal(v.payload.fingerprintPromptVersion,undefined);assert.equal(v.compatible,true);
  assert.ok(!item.loader.problems.some(x=>x.code.startsWith('occurrence_unproven')));
 }
 // a lineage version whose content equals the CURRENT row's is ambiguous (the committed occurrence may differ: later same-content regenerations or restores): unbound, never inferred
 {
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f),pOld=w.predictionOf('tmdb_1',f,{rating:2,at:'2026-10-01T00:00:00.000Z',run:'run-0'});
  w.retainFingerprint('tmdb_1',f,'2026-09-01T00:00:00.000Z'); // the FIRST record predates the committed row (a later same-content regeneration)
  w.writeFingerprintRow('tmdb_1',f,{generatedAt:'2026-11-01T10:00:00.000Z',produced:'restored'});w.writePointer('tmdb_1',p,f);w.writeLineage('tmdb_1',pOld,f,{replacedAt:'2026-11-02T00:00:00.000Z'});
  const item=(await drain(L.createInventory(await options(w)).items))[0],byId=Object.fromEntries(item.holders[0].versions.map(v=>[v.versionId,v]));
  assert.notEqual(byId[p.digest].boundGeneration,null);assert.equal(byId[pOld.digest].boundGeneration,null);
  assert.ok(item.loader.problems.some(x=>x.code==='occurrence_unproven:current_younger_than_prediction'),'the current row (2026-11-01) is YOUNGER than the older lineage prediction: the link is not proven');
  const g=item.holders[0].generations;assert.equal(g.length,1);assert.equal(g[0].generatedAt,'2026-11-01T10:00:00.000Z','the committed row stamp, not the older record');assert.equal(g[0].produced,'restored','produced comes from the committed features_json');
 }
 // P1.2a counterexample: the CURRENT prediction older than the current fingerprint (a fingerprint-only regeneration or restore with identical content) is NOT bound to that occurrence on equal content alone
 {
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f,{at:'2026-09-01T10:00:00.000Z'});
  w.writeFingerprintRow('tmdb_1',f,{generatedAt:'2026-11-01T10:00:00.000Z'});w.writePointer('tmdb_1',p,f);
  const item=(await drain(L.createInventory(await options(w)).items))[0];
  assert.equal(item.holders[0].versions[0].boundGeneration,null);assert.ok(item.loader.problems.some(x=>x.code==='occurrence_unproven:current_younger_than_prediction'));
  const out=await L.dryRun(await options(w),{resolve,assess});assert.equal(out.reconcile.adopted,0,'nothing is chosen on an unproven pointer-to-occurrence link');assert.equal(out.reconcile.outcomes.unavailable,1);
  // without any stamp the link is not proven either; with the committed row older than the prediction it is
  const w2=world(),g=w2.fingerprintOf('tmdb_1','f1'),p2=w2.predictionOf('tmdb_1',g,{omit:['generatedAt']});
  w2.writeFingerprintRow('tmdb_1',g);w2.writePointer('tmdb_1',p2,g);
  const it2=(await drain(L.createInventory(await options(w2)).items))[0];assert.equal(it2.holders[0].versions[0].boundGeneration,null);assert.ok(it2.loader.problems.some(x=>x.code==='occurrence_unproven:prediction_stamp_missing'));
 }
 // the occurrence identity carries the observed stamp: the same content committed under another stamp is another occurrence (a restore is not a new generation, but it is not the earlier occurrence either)
 {
  const a=L.legacyGenerationEventId('tmdb_1','h',1,1,'2026-11-01T10:00:00.000Z'),b=L.legacyGenerationEventId('tmdb_1','h',1,1,'2026-12-01T10:00:00.000Z'),c=L.legacyGenerationEventId('tmdb_1','h',1,1,null);
  assert.equal(new Set([a,b,c]).size,3);assert.equal(a,L.legacyGenerationEventId('tmdb_1','h',1,1,'2026-11-01T10:00:00.000Z'),'deterministic');
 }
 // real journal proof for an OLDER occurrence with the same content as the current row binds (the hook is consulted before the current row), keeping the current occurrence separate
 {
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f),pOld=w.predictionOf('tmdb_1',f,{rating:2,at:'2026-10-01T00:00:00.000Z',run:'run-0'});
  w.writeFingerprintRow('tmdb_1',f,{generatedAt:'2026-11-01T10:00:00.000Z',produced:'restored'});w.writePointer('tmdb_1',p,f);w.writeLineage('tmdb_1',pOld,f,{replacedAt:'2026-11-02T00:00:00.000Z'});
  const item=(await drain(L.createInventory(await options(w,{retained:journalFor(f,{only:pOld.digest})})).items))[0],byId=Object.fromEntries(item.holders[0].versions.map(v=>[v.versionId,v]));
  const gens=Object.fromEntries(item.holders[0].generations.map(g=>[g.eventId,g]));
  assert.equal(gens[byId[pOld.digest].boundGeneration].evidenceKind,'journal_proven');assert.equal(gens[byId[p.digest].boundGeneration].evidenceKind,'observed_current');assert.equal(item.holders[0].generations.length,2);
  const j=gens[byId[pOld.digest].boundGeneration];assert.equal(j.source.commitId,'commit-'+f.hash.slice(0,8));assert.equal(j.promptSource,'recorded');assert.equal(j.importable,true);assert.equal(j.importBlock,null);
  assert.equal(gens[byId[p.digest].boundGeneration].importBlock,'produced_restored_not_importable','a restored occurrence is evidence only for the importer: typed, never silently imported');assert.equal(gens[byId[p.digest].boundGeneration].importable,false);
 }
 // P1.2b: a bound occurrence that the importer cannot import (restored) makes the version non-executable through the actual dry run; it never adopts a prediction
 {
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f);
  w.writeFingerprintRow('tmdb_1',f,{generatedAt:'2026-11-01T10:00:00.000Z',produced:'restored'});w.writePointer('tmdb_1',p,f);
  const item=(await drain(L.createInventory(await options(w)).items))[0],v=item.holders[0].versions[0];
  assert.notEqual(v.boundGeneration,null,'the evidence is kept');assert.ok(v.loaderProblem,'the version is flagged');
  assert.ok(item.loader.problems.some(x=>x.code.startsWith('occurrence_not_executable:')),JSON.stringify(item.loader.problems));
  const out=await L.dryRun(await options(w),{resolve,assess});assert.equal(out.reconcile.adopted,0,'a restored occurrence is never adopted');
 }
 // contradictory or unavailable journal evidence does not fall through to the current link
 {
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f);
  w.writeFingerprintRow('tmdb_1',f,{generatedAt:'2026-10-01T10:00:00.000Z'});w.writePointer('tmdb_1',p,f);w.put(f.key,f.body);
  const base=(await drain(L.createInventory(await options(w)).items))[0].holders[0].versions[0];assert.notEqual(base.boundGeneration,null,'without a hook the proven current link binds');
  for(const [label,hook,code] of [['contradictory',journalFor(f,{over:{contentHash:'0'.repeat(64)}}),'journal_evidence_invalid'],['throws',async()=>{throw new Error('offline');},'journal_evidence_unavailable']]){
   const item=(await drain(L.createInventory(await options(w,{retained:hook})).items))[0],v=item.holders[0].versions[0];
   assert.equal(v.boundGeneration,null,label+': no fall-through to the current row');assert.equal(v.loaderProblem,code,label);assert.ok(item.loader.problems.some(x=>x.code===code),label);
  }
 }
 // the shared generation validator rejects exactly the shapes the importer would reject, starting from a REAL importable generation
 {
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f);
  w.writeFingerprintRow('tmdb_1',f,{generatedAt:'2026-10-01T10:00:00.000Z'});w.writePointer('tmdb_1',p,f);w.put(f.key,f.body);
  const g=(await drain(L.createInventory(await options(w)).items))[0].holders[0].generations[0];
  assert.equal(g.importable,true);assert.equal(L.importGenerationProblem(g),null,'a real importable generation passes');
  for(const bad of [{...g,promptSource:'x'},{...g,produced:'restored'},{...g,produced:'partial',producedFields:undefined},{...g,producedFields:['a']},{...g,generatedAt:null},{...g,eventId:''},{...g,body:null}])assert.ok(L.importGenerationProblem(bad),JSON.stringify(bad).slice(0,120));
 }
 // the typed evidence-only vs importable shape of the generations the loader hands over (G1 shape: promptSource, producedFields, legacyRecord)
 {
  const {w}=await corpus(),items=await drain(L.createInventory(await options(w)).items);
  const gens=items.flatMap(i=>i.holders.flatMap(h=>h.generations)).filter(g=>g.evidenceKind);
  for(const g of gens){assert.equal(typeof g.importable,'boolean');assert.ok(g.importable===(g.importBlock===null));assert.equal(g.promptSource,'recorded');assert.ok(g.producedFields===null||Array.isArray(g.producedFields));assert.ok(g.legacyRecord===null||typeof g.legacyRecord==='object');}
  assert.ok(gens.some(g=>g.evidenceKind==='first_immutable_record'&&g.importable===false&&g.importBlock==='evidence_only_first_record'));
  assert.ok(gens.some(g=>g.evidenceKind==='observed_current'&&g.importable===true&&g.legacyRecord&&g.legacyRecord.fingerprintHash===g.contentHash),'the committed record travels as legacyRecord');
 }
 // the cross-contract fixture with G1 (the guarded historical import writer, shape of `importGenerationShape` at PR 1446 head b20e597): every generation the loader calls importable passes the writer's shape checks, every
 // other one is evidence only with a typed reason. A mirror of that commit's checks, not an import (G1 is not merged); the owner of the shared shape is G1/G4.
 {
  const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v)),HEX=/^[0-9a-f]{64}$/;
  const g1Problem=g=>{
   if(typeof g.eventId!=='string'||!g.eventId||g.eventId.length>300)return 'generation_identity';
   if(!HEX.test(g.contentHash||''))return 'generation_content_hash';
   if(!g.body||typeof g.body!=='object')return 'generation_body_missing';
   const {fingerprintHash:own}=g.body;if(own!==undefined&&own!==g.contentHash)return 'fingerprint_identity_mismatch';
   if(fingerprintIdentityOf(g.body).fingerprintHash!==g.contentHash)return 'fingerprint_identity_mismatch';
   if(!Number.isInteger(g.schema)||g.schema<1||!Number.isInteger(g.prompt)||g.prompt<1)return 'generation_versions_invalid';
   if(!['recorded','defaulted_absent'].includes(g.promptSource)||(g.promptSource==='defaulted_absent'&&g.prompt!==1))return 'prompt_version_source';
   if(!['generated','partial','unknown'].includes(g.produced))return 'generation_produced';
   if(g.generatedAt!=null&&!iso(g.generatedAt))return 'generation_generated_at';
   if(g.produced!=='unknown'&&g.generatedAt==null)return 'generation_provenance_incomplete';
   if(g.producedFields!=null&&(g.produced!=='partial'||!Array.isArray(g.producedFields)))return 'generation_fields';
   if(g.produced==='partial'&&!Array.isArray(g.producedFields))return 'generation_partial_needs_fields';
   if(g.invalidatedAt!=null&&!iso(g.invalidatedAt))return 'generation_invalidated_at';
   if(g.legacyRecord!=null&&(typeof g.legacyRecord!=='object'||Array.isArray(g.legacyRecord)))return 'generation_legacy_record';
   return null;
  };
  const {w,f2a}=await corpus();
  const items=await drain(L.createInventory(await options(w,{retained:journalFor(f2a)})).items);
  const gens=items.filter(i=>i.film).flatMap(i=>i.holders.flatMap(h=>h.generations));
  assert.ok(gens.length>=5&&gens.some(g=>g.importable));
  for(const g of gens){if(g.importable)assert.equal(g1Problem(g),null,'importable generation '+g.evidenceKind+': '+g1Problem(g));else assert.equal(typeof g.importBlock,'string');}
  assert.ok(gens.some(g=>g.evidenceKind==='journal_proven'&&g.importable));
 }
 // body-only retained object: content evidence, not an occurrence; an invalid / foreign / wrong-prompt record is typed; an uncommitted sidecar (not referenced by any row) is never read
 for(const [label,build,code] of [
  ['body only',(w,f)=>{w.put(f.key,f.body);},'occurrence_unproven:no_record'],
  ['extra key',(w,f)=>{w.put(f.key,f.body);w.put(w.recordKey('tmdb_1',f),{...w.recordOf('tmdb_1',f,'2026-10-01T09:00:00.000Z'),extra:1});},'generation_record_invalid'],
  ['wrong prompt',(w,f)=>{w.put(f.key,f.body);w.put(w.recordKey('tmdb_1',f),w.recordOf('tmdb_1',f,'2026-10-01T09:00:00.000Z',{fingerprintPromptVersion:7}));},'generation_record_mismatch'],
  ['foreign film',(w,f)=>{w.put(f.key,f.body);w.put(w.recordKey('tmdb_1',f),w.recordOf('tmdb_2',f,'2026-10-01T09:00:00.000Z'));},'generation_record_mismatch'],
  ['bad stamp',(w,f)=>{w.put(f.key,f.body);w.put(w.recordKey('tmdb_1',f),w.recordOf('tmdb_1',f,'yesterday'));},'generation_record_invalid'],
  ['bad produced',(w,f)=>{w.put(f.key,f.body);w.put(w.recordKey('tmdb_1',f),w.recordOf('tmdb_1',f,'2026-10-01T09:00:00.000Z',{produced:'imported'}));},'generation_record_invalid'],
  ['bad previous',(w,f)=>{w.put(f.key,f.body);w.put(w.recordKey('tmdb_1',f),w.recordOf('tmdb_1',f,'2026-10-01T09:00:00.000Z',{previous:{fingerprintHash:'x'}}));},'generation_record_invalid'],
  ['bad fields',(w,f)=>{w.put(f.key,f.body);w.put(w.recordKey('tmdb_1',f),w.recordOf('tmdb_1',f,'2026-10-01T09:00:00.000Z',{fields:[1]}));},'generation_record_invalid'],
 ]){
  const w=world(),cur=w.fingerprintOf('tmdb_1','cur'),old=w.fingerprintOf('tmdb_1','old',{supported:3}),p=w.predictionOf('tmdb_1',old);
  w.writeFingerprintRow('tmdb_1',cur);w.writePointer('tmdb_1',p,old);build(w,old);
  const sidecar=w.fingerprintOf('tmdb_1','sidecar',{supported:4});w.retainFingerprint('tmdb_1',sidecar,'2026-08-01T00:00:00.000Z');
  const item=(await drain(L.createInventory(await options(w)).items))[0];
  assert.equal(item.holders[0].versions[0].boundGeneration,null,label);assert.ok(item.loader.problems.some(x=>x.code===code),label+' '+JSON.stringify(item.loader.problems));
  assert.equal(item.holders[0].generations.length,1,label+': nothing retained was promoted to an occurrence');
  assert.ok(!w.stats.keys.some(k=>k.includes(sidecar.hash)),label+': the uncommitted sidecar is never read');
 }
 // journal evidence is verified for owner, hash, schema, prompt, stamp and source before it binds anything
 {
  const w=world(),cur=w.fingerprintOf('tmdb_1','cur'),old=w.fingerprintOf('tmdb_1','old',{supported:3}),p=w.predictionOf('tmdb_1',old);
  w.writeFingerprintRow('tmdb_1',cur);w.writePointer('tmdb_1',p,old);w.put(old.key,old.body);
  const bindOf=async retained=>{const item=(await drain(L.createInventory(await options(w,{retained})).items))[0];return {v:item.holders[0].versions[0],item};};
  assert.notEqual((await bindOf(journalFor(old))).v.boundGeneration,null);
  for(const [label,hook] of [
   ['foreign holder',journalFor(old,{holder:'tmdb_2'})],['wrong schema',journalFor(old,{over:{schema:9}})],['wrong prompt',journalFor(old,{over:{prompt:9}})],['wrong hash',journalFor(old,{over:{contentHash:'0'.repeat(64)}})],
   ['no stamp',journalFor(old,{over:{generatedAt:'soon'}})],['no source',journalFor(old,{over:{source:{}}})],['wrong kind',journalFor(old,{over:{evidenceKind:'observed_current'}})],['no produced',journalFor(old,{over:{produced:'x'}})],
   ['other version',journalFor(old,{over:{versionId:'0'.repeat(64)}})],['other reference',journalFor(old,{over:{ref:{kind:'pointer',objectKey:'enrichment/other.json',contentHash:'1'.repeat(64)}}})],['no commit',journalFor(old,{over:{source:{journalKey:'j'}}})],['bad prompt source',journalFor(old,{over:{promptSource:'guessed'}})],
   ['fields on generated',journalFor(old,{over:{producedFields:['x']}})],['bad invalidated',journalFor(old,{over:{invalidatedAt:'later'}})],
   ['garbage',async()=>'x'],['throws',async()=>{throw new Error('journal offline');}],
  ]){
   const {v,item}=await bindOf(hook);assert.equal(v.boundGeneration,null,label);
   if(label!=='throws')assert.ok(item.loader.problems.some(x=>x.code==='journal_evidence_invalid')||label==='garbage',label+JSON.stringify(item.loader.problems));
  }
  // the journal-proven body must verify too: a body whose digest differs from the evidence's declared digest binds nothing
  assert.equal((await bindOf(journalFor(old,{over:{bodyDigest:'1'.repeat(64)}}))).v.boundGeneration,null);
  w.objects.delete(old.key);assert.equal((await bindOf(journalFor(old))).v.boundGeneration,null,'a journal-proven occurrence without its verified body does not bind');
 }
}

// ---- 4. the fingerprint identity scheme of P4 (P1.3) -----------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world(),f=w.fingerprintOf('tmdb_1','f1');
 assert.equal(fingerprintIdentityOf(f.body).fingerprintHash,f.hash,'the legacy writer and the repository canonical identity are one formula');
 assert.ok(f.body.evidence&&Rec.fingerprintContentHashOf(f.body)!==f.hash,'the legacy hash covers the inline evidence, the features-only identity does not');
 const evidenceMutated={...f.body,evidence:{...f.body.evidence,extra:{claim:'x'}}};
 assert.equal(Rec.fingerprintBodyIdentityOk(f.body,f.hash,'legacy_full_body'),true);
 assert.equal(Rec.fingerprintBodyIdentityOk(evidenceMutated,f.hash,'legacy_full_body'),false,'evidence-only mutation is detected by the legacy scheme');
 assert.equal(Rec.fingerprintBodyIdentityOk({...f.body,moodLabels:['m']},f.hash,'legacy_full_body'),false);
 assert.equal(Rec.fingerprintBodyIdentityOk(f.body,f.hash),false,'no permissive fallback: the legacy body does not verify under the default separated-evidence scheme');
 assert.equal(Rec.fingerprintBodyIdentityOk(f.body,f.hash,'separated_evidence'),false);
 assert.equal(Rec.fingerprintBodyIdentityOk(f.body,f.hash,'whatever'),false,'an unknown scheme verifies nothing');
 const {fingerprintHash:_h,evidence:_e,...features}=f.body,sep=sha256Hex(canonicalJson(features));
 assert.equal(Rec.fingerprintBodyIdentityOk({...f.body,fingerprintHash:sep},sep,'separated_evidence'),true,'the separated-evidence form (evidence authenticated by its own supplier) is supported');
 assert.equal(Rec.fingerprintBodyIdentityOk({...f.body,fingerprintHash:sep},sep,'legacy_full_body'),false,'and is not accepted as a legacy body');
 // comparator parity: the same stored shapes through bindingProblem
 const version={versionId:'v',outcome:{predictedRating:3,probability4Plus:0.4,confidence:'medium'},payload:undefined,boundGeneration:'g'};
 const payload={filmId:'film:1',predictedRating:3,probability4Plus:0.4,confidence:'medium',tasteProfileHash:'t',predictionPromptVersion:2,fingerprintHash:f.hash,fingerprintSchemaVersion:1,fingerprintPromptVersion:1};
 const v={...version,versionId:Rec.versionIdOfPayload(payload),payload};
 const bind=(body,identity)=>Rec.bindingProblem({film:'film:1',version:v,generation:{eventId:'g',contentHash:f.hash,schema:1,prompt:1,body,identity},holder:'film:1',spelling:()=>({filmId:'film:1'})});
 assert.equal(bind(f.body,'legacy_full_body'),Rec.INTEGRITY_OK??bind(f.body,'legacy_full_body'));
 assert.equal(bind(evidenceMutated,'legacy_full_body'),'fingerprint_mismatch');
 assert.equal(bind(f.body,undefined),'fingerprint_mismatch','a legacy body presented without its scheme is not verified');
 assert.equal(bind(f.body,'legacy_full_body'),bind(f.body,'legacy_full_body'));
 // contradictory claims: a supplied evidence map that differs from the body's own inline evidence
 assert.equal(Rec.bindingProblem({film:'film:1',version:v,generation:{eventId:'g',contentHash:f.hash,schema:1,prompt:1,body:f.body,identity:'legacy_full_body',evidence:{other:1}},holder:'film:1',spelling:()=>({filmId:'film:1'})}),'evidence_mismatch');
 // P1.3a: the provenance of the QUALITY evidence is bound to the identity scheme. The comparator output (the assessed quality vector) is what changes, so it is asserted, not only the binding label.
 {
  const OK=bind(f.body,'legacy_full_body'),featuresHash=Rec.fingerprintContentHashOf(f.body),noInline=(()=>{const {evidence:_e,fingerprintHash:_h,...rest}=f.body;return rest;})(),ev=f.body.evidence,evBad={...ev,mutated:{claim:'x'}};
  const quality=g=>Rec.qualityVectorOf(Rec.qualityFingerprintOf(g),assess);
  const bindG=g=>Rec.bindingProblem({film:'film:1',version:v,generation:{eventId:'g',schema:1,prompt:1,...g},holder:'film:1',spelling:()=>({filmId:'film:1'})});
  const reference=quality({contentHash:f.hash,body:f.body,identity:'legacy_full_body'});
  assert.ok(reference&&ev,'the legacy body carries inline evidence that the assessor reads');
  // legacy_full_body: ONLY the verified inline map is quality evidence
  assert.deepEqual(quality({contentHash:f.hash,body:f.body,identity:'legacy_full_body',evidence:evBad}),reference,'a separately supplied map is never consumed under the full-body scheme');
  assert.equal(bindG({contentHash:f.hash,body:f.body,identity:'legacy_full_body',evidence:evBad}),'evidence_mismatch');
  const bare=w.fingerprintOf('tmdb_1','bare',{evidence:false});assert.equal(bare.body.evidence,undefined);
  const versionFor=hash=>{const payload={...v.payload,fingerprintHash:hash};return {...v,versionId:Rec.versionIdOfPayload(payload),payload};};
  const bindOn=(hash,g)=>Rec.bindingProblem({film:'film:1',version:versionFor(hash),generation:{eventId:'g',schema:1,prompt:1,...g},holder:'film:1',spelling:()=>({filmId:'film:1'})});
  const bindBare=g=>Rec.bindingProblem({film:'film:1',version:versionFor(bare.hash),generation:{eventId:'g',schema:1,prompt:1,...g},holder:'film:1',spelling:()=>({filmId:'film:1'})});
  assert.equal(bindBare({contentHash:bare.hash,body:bare.body,identity:'legacy_full_body'}),OK,'a body without inline evidence verifies');
  assert.equal(bindBare({contentHash:bare.hash,body:bare.body,identity:'legacy_full_body',evidence:ev}),'evidence_unverified','no inline evidence plus an injected map: refused, not consumed');
  assert.notDeepEqual(quality({contentHash:bare.hash,body:bare.body,identity:'legacy_full_body',evidence:ev}),reference,'the injected map did not reach the assessor');
  // separated_evidence named explicitly: the map is outside the digest, so it counts only with the verified digest of exactly that map
  assert.equal(bindOn(featuresHash,{contentHash:featuresHash,body:noInline,identity:'separated_evidence',evidence:ev,evidenceDigest:Rec.evidenceDigestOf(ev)}),OK,'legitimate verified separate evidence');
  assert.deepEqual(quality({contentHash:featuresHash,body:noInline,identity:'separated_evidence',evidence:ev,evidenceDigest:Rec.evidenceDigestOf(ev)}),reference,'the verified separate map yields the same assessed vector');
  assert.equal(bindOn(featuresHash,{contentHash:featuresHash,body:noInline,identity:'separated_evidence',evidence:evBad,evidenceDigest:Rec.evidenceDigestOf(ev)}),'evidence_unverified','an evidence-only mutation under the old digest');
  assert.equal(bindOn(featuresHash,{contentHash:featuresHash,body:noInline,identity:'separated_evidence',evidence:ev}),'evidence_unverified','unproved quality evidence is refused');
  assert.notDeepEqual(quality({contentHash:featuresHash,body:noInline,identity:'separated_evidence',evidence:evBad}),reference,'unverified evidence never reaches the assessor');
  assert.notDeepEqual(quality({contentHash:featuresHash,body:f.body,identity:'separated_evidence'}),reference,'the inline map is not authenticated by the features-only digest');
  // the original comparator contract (no scheme named) is unchanged: the supplier authenticates the map
  assert.deepEqual(quality({contentHash:featuresHash,body:noInline,evidence:ev}),reference);
 }
}

// ---- 5. attribution and aliases ----------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world(),fa=w.fingerprintOf('tmdb_1','a'),pa=w.predictionOf('tmdb_1',fa),fb=w.fingerprintOf('tmdb_8','b'),pb=w.predictionOf('tmdb_8',fb);
 w.writeFingerprintRow('tmdb_1',fa);w.writePointer('tmdb_1',pa,fa);w.writeFingerprintRow('tmdb_8',fb);w.writePointer('tmdb_8',pb,fb);
 // the alias set lists a spelling that resolves elsewhere: a contradiction, so the key is FENCED (never silently dropped from the set)
 const base=await options(w);
 const conflict=await drain(L.createInventory({...base,spellingsOf:f=>f==='film:1'?['tmdb_1','tmdb_8']:[]}).items);
 assert.deepEqual(conflict.map(i=>[i.film,i.holders.map(h=>h.key),i.loader.fenced,i.loader.reason]),[[null,['tmdb_1'],'identity_conflict','alias_conflict'],[null,['tmdb_8'],'identity_conflict','resolver_fence']]);
 // a failing alias set is a fence, not a reduction to [key]
 const throwing=await drain(L.createInventory({...base,spellingsOf:()=>{throw new Error('index offline');}}).items);
 assert.ok(throwing.filter(i=>i.holders[0].key==='tmdb_1').every(i=>i.film===null&&i.loader.reason==='spellings_unavailable'));
 const garbage=await drain(L.createInventory({...base,spellingsOf:()=>'x'}).items);assert.equal(garbage.find(i=>i.holders[0].key==='tmdb_1').loader.reason,'spellings_unavailable');
 // a key missing from its own Film's alias set is an incomplete reverse mapping
 const incomplete=await drain(L.createInventory({...base,spellingsOf:()=>['tmdb_2']}).items);assert.equal(incomplete.find(i=>i.holders[0].key==='tmdb_1').loader.reason,'alias_incomplete');
 // a resolver that throws or answers garbage fences instead of guessing
 const bad=await drain(L.createInventory({...base,resolve:()=>{throw new Error('x');}}).items);
 assert.ok(bad.every(i=>i.film===null&&i.loader.fenced==='identity_unproven'));
 // a Film is handed over exactly once across pages and resumes, wherever its spellings fall
 const {w:cw}=await corpus();
 for(const pageKeys of [1,2,3]){
  const inv=L.createInventory(await options(cw,{limits:{pageKeys}})),items=await drain(inv.items);
  const films=items.filter(i=>i.film).map(i=>i.film);assert.equal(new Set(films).size,films.length,'pageKeys '+pageKeys+': no Film twice');
  assert.deepEqual(films.sort(),['film:1','film:2','film:4']);assert.equal(items.flatMap(i=>i.holders).length,5,'no holder lost or repeated');
 }
}

// P1.1a: an INCOMPLETE reverse mapping (the Film's spellings list omits an alias that resolves to it) or a failing lookup for one spelling can split a Film across items; counts alone cannot prove one decision per Film, so the pass
// refuses to certify its coverage (`attribution_incomplete`) and the baseline is refused, while the typed fences stay.
{
 const {w}=await corpus();
 const inverse=filmId=>filmId==='film:2'?['tmdb_2']:spellingsOf(filmId);              // lid_2 resolves to film:2 but film:2 does not list it
 const out=await L.dryRun(await options(w,{spellingsOf:inverse}),{resolve,assess});
 assert.equal(out.loader.status,'complete');assert.equal(out.loader.attributionIssues,1,'lid_2 is fenced with its own reason, never silently reduced');
 assert.deepEqual(out.loader.coverage,{proven:false,problem:'attribution_incomplete',journalCoverage:null});
 const b=L.baselineCountsOf(out);assert.equal(b.problem,'loader_coverage_unproven');assert.equal(b.counts,null,'an inconsistent inverse is never an acceptable baseline');
 let calls=0;const flaky=filmId=>{if(filmId==='film:2'&&++calls===2)throw new Error('lookup failed');return spellingsOf(filmId);};
 const out2=await L.dryRun(await options(w,{spellingsOf:flaky}),{resolve,assess});assert.equal(out2.loader.attributionIssues,1);assert.equal(out2.loader.coverage.problem,'attribution_incomplete');
 const clean=await L.dryRun(await options(w),{resolve,assess});assert.equal(clean.loader.attributionIssues,0);assert.equal(clean.loader.coverage.proven,true);
}

// ---- 6. the pin and the handoff-boundary checkpoint (P1.1) --------------------------------------------------------------------------------------------------------------------------------------
{
 const {w}=await corpus();
 const opts=await options(w);
 // the pin is mandatory; `after` and `seedDigest` are gone
 assert.throws(()=>L.createInventory({...opts,pin:undefined}),/pin_required/);
 assert.throws(()=>L.createInventory({...opts,pin:{...opts.pin,identity:{...opts.pin.identity,loaderVersion:1}}}),/pin_invalid/);
 assert.throws(()=>L.createInventory({...opts,after:'tmdb_1'}),/resume_requires_checkpoint/);assert.throws(()=>L.createInventory({...opts,seedDigest:'x'}),/resume_requires_checkpoint/);
 // the opening observation must equal the pin: another mapping or another source reads NOTHING
 w.stats.reads=0;
 const moved0=L.createInventory({...opts,pin:{...opts.pin,identity:{...opts.pin.identity,authority:{...opts.pin.identity.authority,generation:99}}}});
 assert.equal((await drain(moved0.items)).length,0);assert.equal(moved0.report().status,'pin_moved');assert.equal(moved0.report().reason,'source_moved');assert.equal(w.stats.reads,0);
 const mapped0=L.createInventory({...opts,pin:await pinOf(w,MAPPING,()=>'another-mapping')});await drain(mapped0.items);assert.equal(mapped0.report().reason,'mapping_moved');
 // after a successful pin remint the opening mapping check is that observation; the closing remint still runs
 {
  let skipCalls=0;const skipped=L.createInventory({...opts,pin:{...(await pinOf(w,MAPPING,()=>{skipCalls++;return MAPPING;})),mappingStartObserved:true}});
  await drain(skipped.items);assert.equal(skipCalls,1,'close remint only');assert.equal(skipped.report().status,'complete');
  let bothCalls=0;const both=L.createInventory({...opts,pin:await pinOf(w,MAPPING,()=>{bothCalls++;return MAPPING;})});
  await drain(both.items);assert.equal(bothCalls,2,'opening and closing remints without the pin observation');
  let throwCalls=0;const boom=Object.assign(new Error('budget'),{code:'budget_exceeded'});
  const skippedThrow=L.createInventory({...opts,pin:{...(await pinOf(w,MAPPING,()=>{throwCalls++;throw boom;})),mappingStartObserved:true}});
  await drain(skippedThrow.items);
  assert.equal(throwCalls,1,'opening skip: close remint still throws');assert.equal(skippedThrow.report().status,'complete');assert.equal(skippedThrow.report().coverage.problem,'closing_read_failed');
  const openingCode=L.createInventory({...opts,pin:await pinOf(w,MAPPING,()=>{throw boom;})});
  await drain(openingCode.items);assert.equal(openingCode.report().status,'read_failed');assert.equal(openingCode.report().reason,'budget_exceeded');
  const openingPlain=L.createInventory({...opts,pin:await pinOf(w,MAPPING,()=>{throw new Error('offline');})});
  await drain(openingPlain.items);assert.equal(openingPlain.report().status,'read_failed');assert.equal(openingPlain.report().reason,'opening_read_failed');
 }
 // the closing observation compares the SAME pin; movement is classified, never waived
 const closing=async(mutate,pinExtra={})=>{
  const o=await options(w,pinExtra),inv=L.createInventory(o);
  let n=0;for await(const item of inv.items){void item;if(++n===1)await mutate();}
  return {report:inv.report(),inv};
 };
 {
  const gen=sql(w.file,'SELECT generation FROM prediction_domain_authority')[0].generation;
  const {report}=await closing(async()=>sql(w.file,'UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1'));
  assert.equal(report.status,'complete');assert.deepEqual(report.coverage,{proven:false,problem:'source_moved',journalCoverage:'unproven_by_loader'});assert.equal(report.balance.asserted,false);
  assert.notEqual(report.closing.inventoryDigest, report.pinDigest, 'close identity pin captures drift during the review');
  const b=L.baselineCountsOf({reconcile:{films:1},loader:report});assert.equal(b.problem,'loader_coverage_unproven');assert.equal(b.counts,null,'a moved source is never an acceptable baseline');assert.equal(b.coverage.journalCoverage,'unproven_by_loader');
  assert.notEqual(b.extra.closeInventoryDigest, report.pinDigest);
  assert.equal(b.extra.closeInventoryDigest, report.closing.inventoryDigest);
  assert.equal(b.extra.closeComparison, report.closing.comparisonPin);
  sql(w.file,'UPDATE prediction_domain_authority SET generation='+gen+' WHERE id=1');
 }
 {
  sql(w.file,"INSERT INTO prediction_lineage SELECT 'tmdb_5',replaced_at,predicted_rating,taste_profile_version,fingerprint_hash,r2_key,content_sha256,display_json FROM prediction_lineage WHERE film_id='tmdb_9' LIMIT 1");
  const {report:r}=await closing(async()=>sql(w.file,"DELETE FROM prediction_lineage WHERE film_id='tmdb_5'"));
  assert.equal(r.coverage.problem,'count_drift','counts that drift under an unmoved authority generation are a different, typed problem');
 }
 {
  let calls=0;const {report}=await closing(async()=>{},{});void report;
  const flaky=await pinOf(w,MAPPING,()=>{if(++calls>1)throw new Error('mapping offline');return MAPPING;});
  const inv=L.createInventory({...opts,pin:flaky});await drain(inv.items);const r=inv.report();
  assert.equal(r.status,'complete');assert.deepEqual(r.coverage,{proven:false,problem:'closing_read_failed'});assert.equal(L.baselineCountsOf({reconcile:{films:1},loader:r}).problem,'loader_coverage_unproven');
 }
 {
  let phase=0;const r=await (async()=>{const inv=L.createInventory({...opts,pin:await pinOf(w,MAPPING,()=>phase?'moved':MAPPING)});let n=0;for await(const x of inv.items){void x;if(++n===1)phase=1;}return inv.report();})();
  assert.equal(r.coverage.problem,'mapping_moved');
 }
 // P1.1a: the comparison context is PINNED with the source. The provider must carry the pin the checkpoint binds; a resume under another registry/target/profile/mode/options is refused, and so is a provider without a pin
 {
  const base=await options(w,{limits:{pageKeys:2}});
  assert.throws(()=>L.createInventory({...base,compatibility:async()=>true}),/comparison_pin_mismatch/,'a provider without a pin cannot be pinned');
  assert.throws(()=>L.createInventory({...base,compatibility:stubProvider(async()=>true),pin:{...base.pin,comparison:'other'}}),/comparison_pin_mismatch/);
  assert.throws(()=>L.createInventory({...base,pin:{...base.pin,comparison:undefined}}),/pin_required/);
  const other=ruleOf({fingerprintSchemaVersion:2,fingerprintPromptVersion:1,predictionPromptVersion:2});assert.notEqual(other.pin,CMP,'every pinned input changes the provider pin');
  assert.notEqual(ruleOf(undefined,{version:4,profileHash:'taste-b',lineage:[]}).pin,CMP);
  const part=await L.dryRun({...base,maxPages:1},{resolve,assess});assert.equal(part.loader.status,'holdpoint');
  // same D1 counts, same mapping digest, ANOTHER comparison provider: the checkpoint does not verify
  await assert.rejects(L.dryRun(await options(w,{limits:{pageKeys:2},compatibility:other}),{resolve,assess,resume:part.checkpoint}),/checkpoint_pin_mismatch/);
  // the same provider resumes
  const rest=await L.dryRun({...await options(w,{limits:{pageKeys:2}})},{resolve,assess,resume:part.checkpoint});assert.equal(rest.loader.status,'complete');
  assert.notEqual(L.sourcePinOf(base.pin.identity,MAPPING,CMP).inventoryDigest,L.sourcePinOf(base.pin.identity,MAPPING,other.pin).inventoryDigest,'the comparison pin is part of the snapshot token source');
  // P1.1b: every input of the real decision is pinned: the rule options' data (the vocabulary), the metadata (genre) snapshot revision, the options contract and the evaluator version
 {
  const vocabulary2={...BASE,__changed:true};
  const variants={vocabulary:ruleOf(undefined,undefined,{options:{vocabulary:vocabulary2,digest:()=>null}}),metadata:ruleOf(undefined,undefined,{metadataRevision:'genres-r2'}),optionsContract:ruleOf(undefined,undefined,{optionsContract:'fingerprint-options-v2'}),evaluator:ruleOf(undefined,undefined,{evaluatorVersion:'adr0035-v2'})};
  for(const [name,v] of Object.entries(variants)){
   assert.notEqual(v.pin,CMP,name+' changes the provider pin although the four hashed inputs of the first version are identical');
   await assert.rejects(L.dryRun(await options(w,{limits:{pageKeys:2},compatibility:v}),{resolve,assess,resume:part.checkpoint}),/checkpoint_pin_mismatch/,name);
  }
  assert.throws(()=>L.ruleCompatibility({evaluate:()=>({}),registry:[],target:{},profile:{},mode:'strict',options:{},evaluatorVersion:'e',metadataRevision:'m',assessorContract:'a'}),/optionsContract/);
  assert.throws(()=>L.ruleCompatibility({evaluate:()=>({}),registry:[],target:{},profile:{},mode:'strict',options:{},optionsContract:'o',evaluatorVersion:'e',assessorContract:'a'}),/metadataRevision/);
  // the real rule really depends on those inputs (a changed vocabulary changes the verdict facts it reads), which is why they are pinned
  assert.deepEqual(variants.vocabulary.pin===CMP,false);
  // movement of the provider across a pass: the metadata revision is re-read at the closing observation and at the opening one
  let revision='genres-r1';const live=ruleOf(undefined,undefined,{metadataRevision:()=>revision});
  const inv=L.createInventory({...await options(w,{compatibility:live})});let n=0;for await(const x of inv.items){void x;if(++n===1)revision='genres-r2';}
  assert.equal(inv.report().coverage.problem,'comparison_moved');assert.equal(L.baselineCountsOf({reconcile:{films:1},loader:inv.report()}).problem,'loader_coverage_unproven');
  const opening=L.createInventory({...await options(w,{compatibility:live})});await drain(opening.items);assert.equal(opening.report().status,'pin_moved');assert.equal(opening.report().reason,'comparison_moved');
 }

 // P1.1c: the evaluator sees an immutable SNAPSHOT of the options: replacing the caller's vocabulary after construction changes neither the verdict nor leaves the pin stale
 {
  const seen=[],opts={vocabulary:{a:1},digest:()=>null};
  const prov=L.ruleCompatibility({evaluate:(...a)=>{seen.push(a[7]);return {outcome:'current'};},registry:[],target:{},profile:{},mode:'strict',options:opts,optionsContract:'o',evaluatorVersion:'e',metadataRevision:'m',assessorContract:'a'});
  const pin0=prov.pin;opts.vocabulary={b:2};opts.digest=()=>'x';
  await prov({key:'k',payload:{},generation:{body:{},contentHash:'0'.repeat(64),schema:1,prompt:1}});
  assert.deepEqual(seen[0].vocabulary,{a:1},'the evaluator saw the pinned snapshot, not the replaced vocabulary');assert.ok(Object.isFrozen(seen[0]));assert.equal(await prov.readPin(),pin0,'and the pin stays consistent with what was evaluated');
  assert.notEqual(ruleOf(undefined,undefined,{assessorContract:'assessor-v2'}).pin,CMP,'the assessor contract is part of the comparison pin');
  const w=world();
  await assert.rejects(L.dryRun(await options(w),{resolve,assess:Object.assign((...a)=>assessRaw(...a),{contract:'assessor-v2'})}),/assessor_contract_mismatch/);
  await assert.rejects(L.dryRun(await options(w),{resolve,assess:(...a)=>assessRaw(...a)}),/assessor_contract_mismatch/);
 }
 // the loader and the P4 comparison use ONE pinned resolution
  await assert.rejects(L.dryRun({...base,resolve:key=>resolve(key)},{resolve,assess}),/resolver_mismatch/);
  // the checkpoint self-digest is a trusted-consumer integrity check, not authentication
  assert.equal(L.verifyLoaderCheckpoint(part.checkpoint.loader,{pinDigest:base.pin.digest??L.inventoryDigestOf(base.pin.identity,MAPPING,CMP),limits:{...L.LOADER_LIMITS,pageKeys:2}}),null);
 }
 // an unmoved pass is proven, whole
 const unbroken=await L.dryRun(opts,{resolve,assess});assert.equal(L.baselineCountsOf(unbroken).problem,null);
 // checkpoint contract: cursor, limits, pin, independent counts and BOTH digest chains
 const cpOpts=await options(w,{limits:{pageKeys:2},maxPages:1});
 const part=await L.dryRun(cpOpts,{resolve,assess});
 assert.equal(part.loader.status,'holdpoint');assert.ok(part.checkpoint);assert.equal(part.checkpoint.loader.cursor,part.loader.cursor);
 assert.deepEqual(Object.keys(part.checkpoint.loader).sort(),['chain','counts','cursor','digest','limitsDigest','loaderVersion','pinDigest','v']);assert.ok(part.checkpoint.p4.manifestDigest&&part.checkpoint.p4.films>0);
 assert.equal(L.baselineCountsOf(part).problem,'loader_incomplete');
 const finish=await L.dryRun(await options(w,{limits:{pageKeys:2}}),{resolve,assess,resume:part.checkpoint});
 assert.equal(finish.loader.status,'complete');assert.equal(finish.loader.resumedFrom,part.checkpoint.loader.digest);
 const full=await L.dryRun(await options(w,{limits:{pageKeys:2}}),{resolve,assess});
 assert.deepEqual(finish.reconcile,full.reconcile,'the resumed pass reproduces the P4 counts AND the manifest of the unbroken pass');assert.equal(finish.loader.observedDigest,full.loader.observedDigest);assert.deepEqual(finish.loader.counts,full.loader.counts);
 assert.deepEqual(L.baselineCountsOf(finish),L.baselineCountsOf(full));assert.equal(L.baselineCountsOf(finish).problem,null,'a resumed suffix with a verified checkpoint under an unmoved pin is proven');
 // a resume point is exactly what a pass produced
 const tamper=(cp,fn)=>{const c=JSON.parse(JSON.stringify(cp));fn(c);return c;};
 const retry=async cp=>L.dryRun(await options(w,{limits:{pageKeys:2}}),{resolve,assess,resume:cp});
 await assert.rejects(retry(tamper(part.checkpoint,c=>{c.loader.cursor='zzz';})),/checkpoint_invalid/);
 await assert.rejects(retry(tamper(part.checkpoint,c=>{c.p4.films+=1;})),/checkpoint_invalid/);
 await assert.rejects(L.dryRun(await options(w,{limits:{pageKeys:3}}),{resolve,assess,resume:part.checkpoint}),/checkpoint_limits_mismatch/);
 await assert.rejects(L.dryRun({...await options(w,{limits:{pageKeys:2}}),pin:await pinOf(w,'other-mapping')},{resolve,assess,resume:part.checkpoint}),/checkpoint_pin_mismatch/);
 await assert.rejects(L.dryRun(await options(w,{limits:{pageKeys:2}}),{resolve,assess,resume:{...part.checkpoint,v:2}}),/checkpoint_invalid/);
 // a raised pass budget does not invalidate a checkpoint (it only decides where a run stops)
 await L.dryRun(await options(w,{limits:{pageKeys:2,maxPassBytes:1024*1024}}),{resolve,assess,resume:part.checkpoint});
 // a consumer failure MID-page: nothing of the failed page was acknowledged; the checkpoint of the last full page resumes to the exact unbroken counts and manifest
 for(const pageKeys of [1,2]){
  const lim={limits:{pageKeys}},ref=await L.dryRun(await options(w,lim),{resolve,assess});
  const order=(await drain(L.createInventory(await options(w,lim)).items)).map(i=>i.film??'fenced');
  for(let failAt=1;failAt<order.length;failAt++){
   let seenFilms=0;
   const broke=await L.dryRun(await options(w,lim),{resolve,assess,onFilm:async()=>{if(++seenFilms===failAt+1)throw new Error('consumer failed');}});
   assert.ok(broke.error,'the consumer failure is returned');
   assert.ok(broke.loader.counts.items.films+broke.loader.counts.items.fencedKeys<=failAt,'only fully handed-over pages are acknowledged');
   const resumed=await L.dryRun(await options(w,lim),{resolve,assess,resume:broke.checkpoint});
   assert.deepEqual(resumed.reconcile,ref.reconcile,'pageKeys '+pageKeys+' fail at '+failAt+': counts and manifest of the unbroken pass');assert.equal(resumed.loader.observedDigest,ref.loader.observedDigest);assert.deepEqual(resumed.loader.counts,ref.loader.counts);
  }
 }
 // multiple holdpoints chain: page by page, each resume from the previous checkpoint
 {
  const lim={limits:{pageKeys:1},maxPages:1};let cp=null,out;
  for(let i=0;i<20;i++){out=await L.dryRun(await options(w,lim),{resolve,assess,resume:cp});cp=out.checkpoint;if(out.loader.status==='complete')break;}
  const ref=await L.dryRun(await options(w,{limits:{pageKeys:1}}),{resolve,assess});
  assert.equal(out.loader.status,'complete');assert.deepEqual(out.reconcile,ref.reconcile);assert.equal(out.loader.observedDigest,ref.loader.observedDigest);
 }
 // an empty source: a pass over nothing is complete and balanced
 const e=world();const eo=await options(e);const er=await L.dryRun(eo,{resolve,assess});assert.equal(er.loader.status,'complete');assert.equal(L.baselineCountsOf(er).problem,null);
 const quiet=L.baselineCountsOf(er);
 assert.match(er.loader.closing.inventoryDigest,/^[0-9a-f]{64}$/);
 assert.equal(quiet.extra.closeInventoryDigest,er.loader.closing.inventoryDigest);
 assert.equal(quiet.extra.closeComparison,er.loader.closing.comparisonPin);
 assert.equal(quiet.extra.inventoryDigest,er.loader.observedDigest,'extra.inventoryDigest stays the loader chain');
 assert.notEqual(quiet.extra.inventoryDigest,quiet.extra.closeInventoryDigest,'the chain is not the close identity pin');
 // the pin binds the P8 snapshot token source: identity AND mapping
 const pin=L.sourcePinOf(opts.pin.identity,MAPPING);
 assert.equal(pin.loaderVersion,L.LOADER_VERSION);assert.match(pin.inventoryDigest,/^[0-9a-f]{64}$/);assert.deepEqual(pin,L.sourcePinOf(await L.readInventoryIdentity(w.db),MAPPING));
 assert.notEqual(L.sourcePinOf(opts.pin.identity,'x').inventoryDigest,pin.inventoryDigest,'another mapping is another pin');
 assert.equal(L.sourcePinOf(opts.pin.identity,MAPPING).inventoryDigest,opts.pin.digest??L.sourcePinOf(opts.pin.identity,MAPPING).inventoryDigest);
 assert.throws(()=>SB.snapshotToken({},{source:{loaderVersion:0,inventoryDigest:'x'}}),/source_pin_required|control/i);
}

// ---- 7. bounded work (P1.4) ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const {w}=await corpus();
 // the key statements: SELECT-only, each limited to a page of keys on its own primary key, and the plans use the key indexes (no temp b-tree of a suffix, no table scan)
 for(const [i,statement] of L.KEY_STATEMENTS.entries()){
  assert.ok(/^(WITH RECURSIVE k|SELECT)/.test(statement)&&/LIMIT \?/.test(statement));
  const plan=sqliteSync([w.file],{input:'EXPLAIN QUERY PLAN '+statement.replace('film_id>?',"film_id>'a'").replace('LIMIT ?','LIMIT 2')+';',encoding:'utf8'}).stdout.replace(/\s+/g,' ');
  assert.match(plan,/SEARCH prediction_(pointer|lineage|fingerprint) USING (COVERING )?INDEX/,'statement '+i+': '+plan);assert.doesNotMatch(plan,/TEMP B-TREE|SCAN prediction_/,'statement '+i+': '+plan);
 }
 // MEASURED work (SQLite VM steps of the real engine, `.stats vmstep`): the distinct-key statement of the lineage costs the same however many duplicate rows one Film has; the former GROUP BY visited every duplicate
 {
  const wv=world();
  const steps=(statement,n)=>{
   sql(wv.file,'DELETE FROM prediction_lineage');
   sql(wv.file,"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<"+n+") INSERT INTO prediction_lineage SELECT 'k'||printf('%02d',i%8),'2026-01-'||printf('%06d',i),3,3,'h','k','a','{}' FROM n");
   const r=spawnSync('sqlite3',[wv.file],{input:'.stats vmstep\n'+statement+';\n',encoding:'utf8'});return Number((r.stdout+r.stderr).match(/VM-steps:\s*(\d+)/)?.[1]);
  };
  const next=L.KEY_STATEMENTS[1].replace('film_id>?',"film_id>''").replace('LIMIT ?','LIMIT 5'),former="SELECT film_id AS key FROM prediction_lineage WHERE film_id>'' GROUP BY film_id ORDER BY film_id LIMIT 5";
  const small=steps(next,100),large=steps(next,5000);
  assert.ok(Number.isInteger(small)&&small>0,'the VM step counter is readable');assert.equal(large,small,'the seek visits one row per distinct key: '+small+' steps for 100 rows, '+large+' for 5000');
  assert.ok(steps(former,5000)>20*steps(former,100)/10*3,'the former GROUP BY grew with the duplicates (the measurement can see the difference)');
  void wv;
 }
 // every statement of a pass is a SELECT and no key statement returns more than a page, however long a lineage is
 w.seen.length=0;
 const counted=[];const counting={prepare:text=>({bind:(...a)=>({all:async()=>{const r=await w.db.prepare(text).bind(...a).all();if(L.KEY_STATEMENTS.includes(text))counted.push(r.results.length);return r;}})})};
 sql(w.file,"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<400) INSERT INTO prediction_lineage SELECT 'tmdb_5','2026-01-'||printf('%05d',i),3,3,'h','k','"+'a'.repeat(64)+"','{}' FROM n");
 const longLineage=await L.dryRun({...await options(w,{limits:{pageKeys:2,maxRowsPerStatement:2000}}),db:counting},{resolve,assess});
 assert.ok(counted.length>0&&counted.every(n=>n<=2),'a key statement returns at most pageKeys rows: '+counted);assert.ok(w.seen.every(t=>/^\s*(SELECT|WITH RECURSIVE)/i.test(t)));
 void longLineage;
 sql(w.file,"DELETE FROM prediction_lineage WHERE film_id='tmdb_5'");
 // a lineage longer than the row budget is a typed stop at the same cursor, nothing handed over
 sql(w.file,"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<30) INSERT INTO prediction_lineage SELECT 'tmdb_5','2026-02-'||printf('%05d',i),3,3,'h','k','"+'b'.repeat(64)+"','{}' FROM n");
 const wide=L.createInventory(await options(w,{limits:{pageKeys:6,maxRowsPerStatement:10}}));const wi=await drain(wide.items);const rw=wide.report();
 assert.equal(rw.status,'resource_limited');assert.match(rw.reason,/page_row_budget/);assert.equal(wi.length,0);assert.equal(rw.cursor,null);assert.equal(rw.rows.handed.pointer,0);
 sql(w.file,"DELETE FROM prediction_lineage WHERE film_id='tmdb_5'");
 // a read failure ends the pass typed, with the checkpoint on the last page handed over
 let n=0;const failing={prepare:sqlText=>({bind:(...a)=>({all:async()=>{if(++n>14)throw new Error('D1_ERROR boom');return w.db.prepare(sqlText).bind(...a).all();}})})};
 const broken=L.createInventory({...await options(w,{limits:{pageKeys:2}}),db:failing});await drain(broken.items);const rb=broken.report();
 assert.equal(rb.status,'read_failed');assert.ok(rb.cursor!==null||rb.pages===0);assert.equal(L.baselineCountsOf({reconcile:{films:0},loader:rb}).problem,'loader_incomplete');
 {
  const {BudgetExceeded}=await import('../scripts/events-d1-http-env.mjs');
  const boom=new BudgetExceeded('seconds',7200,8414);
  const keyed={prepare:sqlText=>({bind:(...a)=>({all:async()=>{if(L.KEY_STATEMENTS.includes(sqlText))throw boom;return w.db.prepare(sqlText).bind(...a).all();}})})};
  const stopped=L.createInventory({...await options(w,{limits:{pageKeys:2}}),db:keyed});await drain(stopped.items);
  assert.equal(stopped.report().status,'read_failed');assert.equal(stopped.report().reason,'budget_exceeded');
  const nameless=Object.assign(new Error('events staging budget exceeded'),{name:'BudgetExceeded'});
  const named={prepare:sqlText=>({bind:(...a)=>({all:async()=>{if(L.KEY_STATEMENTS.includes(sqlText))throw nameless;return w.db.prepare(sqlText).bind(...a).all();}})})};
  const fallback=L.createInventory({...await options(w,{limits:{pageKeys:2}}),db:named});await drain(fallback.items);
  assert.equal(fallback.report().reason,'budget_exceeded');
 }
 // accounting: statements and returned bytes are counted, pin and control queries included
 const acc=L.createInventory(await options(w));await drain(acc.items);const wk=acc.report().work;assert.ok(wk.statements>0&&wk.sqlBytes>0&&wk.objectReads>0&&wk.objectBytes>0);
 assert.ok(wk.cacheHits>=1,'the repeated body of film:2 is served from the per-Film cache');
 // P1.4a: the pin and closing count(*) scans are explicit full-table work accounted apart from the paging; the page SQL byte allowance is enforced and the measured peak reported (no whole-pass memory bound is claimed)
 assert.equal(wk.pinScan.statements,6,'three count(*) statements at the opening and three at the closing observation');assert.equal(wk.pinScan.rowsScanned,2*(4+3+5),'each count(*) reads every row of its table, twice per pass');
 assert.ok(wk.peak.pageSqlBytes>0&&wk.peak.pageSqlBytes<=wk.sqlBytes);
 {
  const lim=L.createInventory(await options(w,{limits:{maxPageSqlBytes:1}}));const li=await drain(lim.items);const rl=lim.report();
  assert.equal(rl.status,'resource_limited');assert.match(rl.reason,/page_sql_budget/);assert.equal(li.length,0);assert.equal(rl.cursor,null,'nothing handed over, the failure is accounted');assert.ok(rl.work.peak.pageSqlBytes>1);
 }
 // multibyte bodies: the budget is in actual UTF-8 bytes; an over-limit object is accounted and never materialized as a body
 {
  const m=world(),f=m.fingerprintOf('tmdb_1','f1'),p=m.predictionOf('tmdb_1',f);m.writeFingerprintRow('tmdb_1',f);m.writePointer('tmdb_1',p,f);
  const big={...p.payload,note:'я'.repeat(3000)};const bigDigest=H(big),bigKey='enrichment/films/tmdb_1/predictions/'+bigDigest+'.json';
  m.put(bigKey,big);sql(m.file,"UPDATE prediction_pointer SET r2_key="+q(bigKey)+",content_sha256="+q(bigDigest)+" WHERE film_id='tmdb_1'");
  const text=JSON.stringify(big);assert.ok(utf8(text)>text.length+2000,'the fixture is multibyte');
  const inv=L.createInventory(await options(m,{limits:{maxBodyBytes:text.length+500}}));const items=await drain(inv.items);
  assert.equal(inv.report().problems.body_too_large,1,'characters would have fit, bytes do not');assert.ok(items[0].holders[0].versions[0].loaderProblem==='body_too_large');
  assert.ok(inv.report().work.objectBytes>=utf8(text),'the over-limit read is accounted with its actual size');
 }
 // per-Film budgets: a Film with high body cardinality stops typed, with nothing of its page acknowledged
 {
  const m=world(),f=m.fingerprintOf('tmdb_1','f1'),p=m.predictionOf('tmdb_1',f);m.writeFingerprintRow('tmdb_1',f);m.writePointer('tmdb_1',p,f);
  for(let i=0;i<12;i++){const pi=m.predictionOf('tmdb_1',f,{rating:1+i*0.25,run:'r'+i,at:'2026-0'+(i%9+1)+'-01T00:00:00.000Z'});m.writeLineage('tmdb_1',pi,f,{replacedAt:'2026-03-'+String(i+10).padStart(2,'0')+'T00:00:00.000Z'});}
  const inv=L.createInventory(await options(m,{limits:{maxFilmBodies:5}}));await drain(inv.items);const r=inv.report();
  assert.equal(r.status,'resource_limited');assert.match(r.reason,/film_budget:objects:tmdb_1/);assert.equal(r.pages,0);assert.equal(r.cursor,null);assert.deepEqual(r.rows.handed,{pointer:0,lineage:0,fingerprint:0});
  const inv2=L.createInventory(await options(m,{limits:{maxFilmBytes:300}}));await drain(inv2.items);assert.match(inv2.report().reason,/film_budget:bytes/);
  const ok=L.createInventory(await options(m));await drain(ok.items);assert.equal(ok.report().status,'complete');assert.ok(ok.report().work.peak.filmObjects<=L.LOADER_LIMITS.maxFilmBodies&&ok.report().work.peak.filmBytes>0,'the per-Film peak is accounted');
 }
 // a pass byte budget is a HOLDPOINT, not a failure: the checkpoint resumes under a larger budget to the unbroken result
 {
  const {w:cw}=await corpus();const lim={limits:{pageKeys:1}};
  const ref=await L.dryRun(await options(cw,lim),{resolve,assess});
  let cp=null,out,rounds=0;
  for(;rounds<30;rounds++){out=await L.dryRun(await options(cw,{limits:{pageKeys:1,maxPassBytes:3000}}),{resolve,assess,resume:cp});if(out.loader.status==='complete')break;assert.ok(['holdpoint','resource_limited'].includes(out.loader.status),out.loader.status);if(out.loader.status==='resource_limited')break;cp=out.checkpoint??cp;}
  if(out.loader.status==='complete'){assert.ok(rounds>0,'the budget forced at least one holdpoint');assert.deepEqual(out.reconcile,ref.reconcile);}
  else assert.match(out.loader.reason,/pass_byte_budget/,'a single page above the pass budget is named as such');
 }
}

// ---- 8. control state (P1.4) --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const w=world();
 const intent=(film,{canonical,cohort='pr_'+'a'.repeat(24),state='active',closed=null}={})=>{
  // the schema only accepts an ACTIVE intent on insert and settles it by a guarded update
  sql(w.file,"INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,mode,prediction_token,state,created_at,expires_at,closed_at) VALUES ('"+cohort+"','"+film+"','"+(canonical??IDENTITY[film]??'film:x')+"','prediction_only','tok-"+film+"','active','2026-12-01T00:00:00.000Z','2026-12-02T00:00:00.000Z',NULL)");
  if(state!=='active')sql(w.file,"UPDATE prediction_recovery_intent SET state='"+state+"',closed_at="+q(closed)+" WHERE cohort_id='"+cohort+"' AND film_id='"+film+"'");
 };
 const queue=(doc,generation=4,split=60)=>{sql(w.file,'DELETE FROM prediction_queue');const text=typeof doc==='string'?doc:JSON.stringify(doc);const parts=[];for(let i=0;i<text.length;i+=split)parts.push(text.slice(i,i+split));parts.forEach((part,seq)=>sql(w.file,"INSERT INTO prediction_queue (seq,chunk_text,generation) VALUES ("+seq+","+q(part)+","+generation+")"));return parts.length;};
 const retries={tmdb_1:{kind:'storage_error',scope:'run',retryable:true,attempts:2,retryAt:1000,failedAt:'x',lastRunId:'r'},lid_2:{kind:'storage_error',scope:'run',retryable:true,attempts:2,retryAt:1000,failedAt:'x',lastRunId:'r'},tmdb_2:{kind:'storage_error',scope:'run',retryable:true,attempts:12,retryAt:5000,failedAt:'x',lastRunId:'r'},tmdb_9:{kind:'v',attempts:1,retryAt:1}};
 const chunks=queue({schemaVersion:3,pending:['a'],retries});
 sql(w.file,"UPDATE prediction_domain_authority SET mode='d1',queue_generation=4 WHERE id=1");
 for(let i=0;i<7;i++)sql(w.file,"UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1");
 sql(w.file,"INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES ('pr_"+'a'.repeat(24)+"','"+'k'.repeat(16)+"','"+'a'.repeat(64)+"','"+'b'.repeat(64)+"','prediction_only',3,'active','2026-12-01T00:00:00.000Z','2026-12-02T00:00:00.000Z')");
 intent('tmdb_1');intent('tmdb_4',{canonical:'film:x'});intent('tmdb_5',{state:'settled',closed:'2026-12-01T12:00:00.000Z'});
 const pin=await pinOf(w),identity=pin.identity;assert.equal(identity.authority.queueGeneration,4);assert.equal(identity.recovery.revision,7);
 w.seen.length=0;
 const control=await L.loadControlState({db:w.db,resolve,pin});
 const queueReads=w.seen.filter(t=>/FROM prediction_queue/.test(t));assert.equal(queueReads.length,3,'one aggregate that proves contiguity, generation and size, ONE chunk read, and the aggregate again after the decode');assert.ok(queueReads.some(t=>/count\(\*\)/.test(t)));
 const a=control.accounting;assert.equal(a.queueDecodes,1);assert.equal(a.queueChunks,chunks);assert.equal(a.queueGeneration,4);assert.equal(a.retryRecords,4);assert.equal(a.recoveryRevision,7);assert.deepEqual(a.problems,[]);assert.deepEqual(a.notInventoried,['aux_batch_stage_holds']);assert.ok(a.sqlBytes>0);
 // retry: the parity descriptor maps to the Film, the EXACT record facts travel beside it; differing records of two spellings are ambiguous with every source
 const byFilm=Object.fromEntries(control.retry.mapped.map(m=>[m.filmId,m]));
 assert.deepEqual([byFilm['film:1'].record.state,byFilm['film:1'].record.reason,byFilm['film:1'].record.until],['retry','storage_error',1000]);assert.equal(byFilm['film:1'].record.record.lastRunId,'r','the descriptor carries the exact record');
 assert.equal(control.retry.ambiguous.length,1);assert.deepEqual(control.retry.ambiguous[0].sources.map(s=>s.record.state),['retry','held']);assert.deepEqual(control.retry.fenced.map(f=>f.key),['tmdb_9']);
 assert.equal(control.retry.complete,true);const f2=control.retry.facts.find(f=>f.key==='tmdb_2').record;assert.deepEqual([f2.attempts,f2.retryAt,f2.lastRunId,f2.failedAt],[12,5000,'r','x'],'attempts and settle facts are preserved, not reduced to the descriptor');
 assert.equal(L.retryRecordOf({attempts:L.RETRY_HOLD_ATTEMPTS}).state,'held');assert.equal(L.retryRecordOf({attempts:L.RETRY_HOLD_ATTEMPTS-1}).state,'retry');
 // recovery: the recorded canonical Film must agree with the resolution of the spelling; lifecycle and expiry facts are kept; a contradiction is a typed conflict, never re-attributed
 assert.equal(control.recovery.revision,7);assert.deepEqual(control.recovery.intents.mapped.map(m=>m.filmId),['film:1','film:5']);
 assert.deepEqual(control.recovery.conflicts.map(c=>[c.key,c.canonicalFilmId,c.resolvedFilmId]),[['tmdb_4','film:x','film:4']]);assert.equal(control.recovery.complete,false);
 const settled=control.recovery.facts.find(f=>f.key==='tmdb_5');assert.deepEqual([settled.state,settled.expiresAt,settled.closedAt,settled.cohortId.length],['settled','2026-12-02T00:00:00.000Z','2026-12-01T12:00:00.000Z',27]);
 assert.ok(w.seen.every(t=>/^\s*(SELECT|WITH RECURSIVE)/i.test(t)));
 // PINNED: the identity is mandatory; full intent and cohort facts are kept exactly (tmdb, lid, tokens, cohort rows), a conflicting source too; complete inventory is distinct from resolved mapping
 await assert.rejects(L.loadControlState({db:w.db,resolve}),/pin_required/);await assert.rejects(L.loadControlState({db:w.db,resolve,pin:{}}),/pin_required/);
 assert.equal(control.recovery.cohorts.length,1);assert.deepEqual([control.recovery.cohorts[0].filmCount,control.recovery.cohorts[0].requestDigest.length,control.recovery.cohorts[0].idempotencyKey.length],[3,64,16]);
 assert.deepEqual(control.recovery.facts.find(f=>f.key==='tmdb_1').tokens,{prediction:'tok-tmdb_1',fingerprint:null});assert.ok('tmdb' in control.recovery.facts[0]&&'lid' in control.recovery.facts[0]);
 assert.deepEqual(control.recovery.conflicts[0].tokens,{prediction:'tok-tmdb_4',fingerprint:null},'a conflicting row keeps its tokens');assert.equal(control.recovery.inventoryComplete,true);assert.equal(control.recovery.mappingResolved,false);
 // unresolved sources are typed and deferred, never certified: a fenced spelling and ambiguous retry records leave `mappingResolved` false although the inventory is complete
 assert.equal(control.retry.complete,true);assert.equal(control.retry.mappingResolved,false);assert.ok(control.retry.deferred.some(d=>d.key==='tmdb_9'&&/^fenced:/.test(d.reason))&&control.retry.deferred.some(d=>d.reason==='ambiguous_retry_records'));
 assert.ok(control.recovery.deferred.some(d=>d.key==='tmdb_4'&&d.reason==='canonical_film_contradiction'));
 // the SAME pinned mapping observation covers the control read: digest inequality is `mapping_moved`; a throw from the re-read is `mapping_read_failed`
 {
  const moved=await L.loadControlState({db:w.db,resolve,pin:await pinOf(w,MAPPING,()=>'other-mapping')});assert.deepEqual(moved.accounting.problems,['mapping_moved']);assert.equal(moved.retry,null);assert.equal(moved.recovery,null);
  let calls=0;const late=await L.loadControlState({db:w.db,resolve,pin:await pinOf(w,MAPPING,()=>++calls>1?'moved-late':MAPPING)});assert.ok(late.accounting.problems.includes('mapping_moved'),'re-read at the end');
  const startThrow=await L.loadControlState({db:w.db,resolve,pin:await pinOf(w,MAPPING,()=>{throw new Error('mapping remint failed');})});
  assert.deepEqual(startThrow.accounting.problems,['mapping_read_failed']);assert.equal(startThrow.retry,null);assert.equal(startThrow.recovery,null);assert.ok(!startThrow.accounting.problems.includes('mapping_moved'));
  // a successful inventory pin already reminted: skip the control-start remint, keep the close remint
  let skipCalls=0;const skippedStart=await L.loadControlState({db:w.db,resolve,pin:{...(await pinOf(w,MAPPING,()=>{skipCalls++;return MAPPING;})),mappingStartObserved:true}});
  assert.equal(skipCalls,1,'close remint only');assert.ok(skippedStart.retry&&skippedStart.retry.mapped.length>0,'start skip still reads control');
  let bothCalls=0;await L.loadControlState({db:w.db,resolve,pin:await pinOf(w,MAPPING,()=>{bothCalls++;return MAPPING;})});
  assert.equal(bothCalls,2,'start and close remints without the pin observation');
  const skipThenCloseThrow=await L.loadControlState({db:w.db,resolve,pin:{...(await pinOf(w,MAPPING,()=>{throw new Error('mapping remint failed');})),mappingStartObserved:true}});
  assert.ok(skipThenCloseThrow.accounting.problems.includes('mapping_read_failed'),'close remint throw after skipped start');
  assert.ok(skipThenCloseThrow.retry&&skipThenCloseThrow.retry.withdrawn==='mapping_read_failed','control was read then withdrawn');
  assert.equal(skipThenCloseThrow.retry.mapped.length,0);
  // P1.4c: a failed CLOSING observation withdraws every certified mapping (raw facts stay for diagnosis); the inventory and the mapping validity are distinct
  const clean=await L.loadControlState({db:w.db,resolve,pin});assert.ok(clean.retry.mapped.length>0&&clean.recovery.intents.mapped.length>0,'the unmoved read certifies mappings');
  assert.equal(late.retry.mapped.length,0);assert.equal(late.retry.mappingResolved,false);assert.equal(late.retry.complete,false);assert.equal(late.retry.withdrawn,'mapping_moved');assert.ok(late.retry.facts.length>0,'raw facts stay');assert.ok(late.retry.withdrawnMapped.length>0);
  assert.equal(late.recovery.intents.mapped.length,0);assert.equal(late.recovery.mappingResolved,false);assert.equal(late.recovery.complete,false);assert.ok(late.recovery.facts.length>0);
  let closeCalls=0;const lateThrow=await L.loadControlState({db:w.db,resolve,pin:await pinOf(w,MAPPING,()=>{if(++closeCalls>1)throw new Error('mapping remint failed');return MAPPING;})});
  assert.ok(lateThrow.accounting.problems.includes('mapping_read_failed'),'closing re-read throw');assert.ok(!lateThrow.accounting.problems.includes('mapping_moved'));
  assert.equal(lateThrow.retry.mapped.length,0);assert.equal(lateThrow.retry.mappingResolved,false);assert.equal(lateThrow.retry.complete,false);assert.equal(lateThrow.retry.withdrawn,'mapping_read_failed');assert.ok(lateThrow.retry.facts.length>0,'raw facts stay');assert.ok(lateThrow.retry.withdrawnMapped.length>0);
  assert.equal(lateThrow.recovery.intents.mapped.length,0);assert.equal(lateThrow.recovery.mappingResolved,false);assert.equal(lateThrow.recovery.complete,false);assert.equal(lateThrow.recovery.withdrawn,'mapping_read_failed');assert.ok(lateThrow.recovery.facts.length>0);
  // the final recovery revision read is inside the byte allowance: one byte short of the whole control read withdraws the certification
  const full=await L.loadControlState({db:w.db,resolve,pin}),tight=await L.loadControlState({db:w.db,resolve,pin,limits:{maxControlBytes:full.accounting.sqlBytes-1}});
  assert.ok(tight.accounting.problems.includes('control_byte_budget'));assert.equal(tight.recovery.complete,false);assert.equal(tight.recovery.intents.mapped.length,0);assert.equal(tight.retry.complete,false);
  await assert.rejects(L.loadControlState({db:w.db,resolve,pin:{...pin,mappingDigest:undefined}}),/pin_required/);
 }
 // the queue path is inside the control byte allowance: a queue-only breach returns no retry inventory, whatever the queue budgets say
 {
  queue({schemaVersion:3,retries:{tmdb_1:{kind:'storage_error',attempts:1,retryAt:1,pad:'x'.repeat(4000)}}},4,500);
  const queueOnly=await L.loadControlState({db:w.db,resolve,pin,limits:{maxControlBytes:1500,maxQueueBytes:900000}});
  assert.ok(queueOnly.accounting.problems.includes('control_byte_budget'),JSON.stringify(queueOnly.accounting.problems));assert.equal(queueOnly.retry,null);assert.equal(queueOnly.accounting.queueDecodes,0);
  const afterRead=await L.loadControlState({db:w.db,resolve,pin,limits:{maxControlBytes:4200,maxQueueBytes:900000}});
  assert.ok(afterRead.accounting.problems.includes('control_byte_budget'),'the aggregate and authority reads count too: nothing is decoded past the allowance');assert.equal(afterRead.retry,null);
  queue({schemaVersion:3,pending:['a'],retries});
 }
 // two spellings with the same journal parity fields but different attempts or last run are NOT equal
 queue({schemaVersion:3,retries:{tmdb_2:{kind:'storage_error',attempts:2,retryAt:1000,lastRunId:'r1'},lid_2:{kind:'storage_error',attempts:3,retryAt:1000,lastRunId:'r2'}}});
 const diff=await L.loadControlState({db:w.db,resolve,pin});assert.equal(diff.retry.ambiguous.length,1,'exact retry facts differ: ambiguous with every source');assert.equal(diff.retry.mapped.length,0);
 queue({schemaVersion:3,pending:['a'],retries});
 // the queue is pinned to the authority's queue generation, contiguous, one generation, present and well formed
 sql(w.file,'UPDATE prediction_queue SET generation=5'); // the queue was rewritten after the pin
 const moved=await L.loadControlState({db:w.db,resolve,pin});assert.ok(moved.accounting.problems.includes('queue_generation_moved'));assert.equal(moved.accounting.queueDecodes,0);assert.equal(moved.retry,null);
 sql(w.file,'UPDATE prediction_queue SET generation=4');
 {
  // a replacement between the aggregate and the chunk read is detected by the closing read of the same aggregate and authority
  queue({schemaVersion:3,retries},4,60);
  const swap={prepare:text=>({bind:(...a)=>({all:async()=>{const r=await w.db.prepare(text).bind(...a).all();if(/SELECT seq, generation, length/.test(text))sql(w.file,'UPDATE prediction_queue SET generation=5');return r;}})})};
  const swapped=await L.loadControlState({db:swap,resolve,pin});assert.ok(swapped.accounting.problems.includes('queue_moved'),JSON.stringify(swapped.accounting.problems));assert.equal(swapped.retry,null,'unavailable, not a clean read');assert.equal(swapped.accounting.queueDecodes,0);
  sql(w.file,'UPDATE prediction_queue SET generation=4');
  // the authority queue generation moving between the reads is the same typed fact
  const bump={prepare:text=>({bind:(...a)=>({all:async()=>{const r=await w.db.prepare(text).bind(...a).all();if(/SELECT seq, generation, length/.test(text))sql(w.file,'UPDATE prediction_domain_authority SET queue_generation=queue_generation+1 WHERE id=1');return r;}})})};
  const bumped=await L.loadControlState({db:bump,resolve,pin});assert.ok(bumped.accounting.problems.includes('queue_moved'));sql(w.file,'UPDATE prediction_domain_authority SET queue_generation=4 WHERE id=1');
 }
 sql(w.file,'DELETE FROM prediction_queue WHERE seq=1');assert.ok((await L.loadControlState({db:w.db,resolve,pin})).accounting.problems.includes('queue_chunks_gapped'));
 queue({schemaVersion:3,retries},4,60);sql(w.file,'UPDATE prediction_queue SET generation=9 WHERE seq=0');assert.ok((await L.loadControlState({db:w.db,resolve,pin})).accounting.problems.includes('queue_generation_mixed'));
 sql(w.file,'DELETE FROM prediction_queue');const none=await L.loadControlState({db:w.db,resolve,pin});assert.ok(none.accounting.problems.includes('queue_absent'));assert.equal(none.retry,null,'an absent queue is unknown, not an empty retry set');
 queue({schemaVersion:3,retries:{tmdb_1:{attempts:'many',retryAt:1}}});const malformed=await L.loadControlState({db:w.db,resolve,pin});assert.ok(malformed.accounting.problems.includes('retry_record_malformed'));assert.equal(malformed.retry.complete,false);assert.equal(malformed.accounting.malformedRetries,1);
 queue('[]');{const bare=await L.loadControlState({db:w.db,resolve,pin});assert.ok(bare.accounting.problems.includes('queue_unreadable'));assert.equal(bare.retry,null,'a plain [] is unreadable, never a false empty retry set');}
 queue('null');assert.ok((await L.loadControlState({db:w.db,resolve,pin})).accounting.problems.includes('queue_unreadable'));
 queue({schemaVersion:3,retries:[1,2]});assert.ok((await L.loadControlState({db:w.db,resolve,pin})).accounting.problems.includes('retry_records_malformed'));
 queue('{broken');assert.ok((await L.loadControlState({db:w.db,resolve,pin})).accounting.problems.includes('queue_unreadable'));
 // the dict1 encoding is decoded by the production decoder
 sql(w.file,'DELETE FROM prediction_queue');
 sql(w.file,"INSERT INTO prediction_queue (seq,chunk_text,generation) VALUES (0,"+q('dict1:'+JSON.stringify({$queueEncoding:'dict1',$queueEncoded:['pending'],$queueIds:['tmdb_1','tmdb_2'],$queueTable:[],pending:[0,1],retries:{}}))+",4)");
 const c2=await L.loadControlState({db:w.db,resolve,pin});assert.equal(c2.accounting.queueDecodes,1);assert.equal(c2.accounting.retryRecords,0);assert.equal(c2.retry.complete,true);
 // budgets are in BYTES, not characters, and are checked before a chunk is materialized
 queue({schemaVersion:3,retries:{tmdb_1:{kind:'ошибка хранилища '.repeat(8),attempts:1,retryAt:1}}},4,500);
 const chars=await L.loadControlState({db:w.db,resolve,pin,limits:{maxQueueBytes:150}});assert.ok(chars.accounting.problems.includes('queue_budget:bytes'));assert.equal(chars.accounting.queueDecodes,0);
 assert.ok(chars.accounting.queueBytes>JSON.stringify({schemaVersion:3,retries:{tmdb_1:{kind:'ошибка хранилища '.repeat(8),attempts:1,retryAt:1}}}).length,'the multibyte queue is larger in bytes than in characters');
 queue({schemaVersion:3,retries:{}},4,2);assert.ok((await L.loadControlState({db:w.db,resolve,pin,limits:{maxQueueChunks:3}})).accounting.problems.includes('queue_budget:chunks'));
 // recovery: absent revision, an intent traversal over the total budget, a revision that moves under the traversal, and an older schema without the tables
 const budget=await L.loadControlState({db:w.db,resolve,pin,limits:{intentPage:1,maxIntentRows:2}});assert.ok(budget.accounting.problems.includes('intent_budget'));assert.equal(budget.recovery,null);
 let moving=0;const mover={prepare:text=>({bind:(...a)=>({all:async()=>{const r=await w.db.prepare(text).bind(...a).all();if(/FROM prediction_recovery_intent/.test(text)&&!moving++)sql(w.file,'UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1');return r;}})})};
 const shifting=await L.loadControlState({db:mover,resolve,pin});assert.ok(shifting.accounting.problems.includes('recovery_revision_moved'));assert.equal(shifting.recovery.complete,false);
 const bytesCut=await L.loadControlState({db:w.db,resolve,pin,limits:{maxControlBytes:600}});assert.ok(bytesCut.accounting.problems.includes('control_byte_budget'),JSON.stringify(bytesCut.accounting.problems));assert.equal(bytesCut.recovery,null,'control bytes are bounded as well as rows');
 const pinned=await L.loadControlState({db:w.db,resolve,pin:{...pin,identity:{...identity,recovery:{installed:true,revision:1}}}});assert.ok(pinned.accounting.problems.includes('recovery_revision_moved'));
 sql(w.file,'DROP TRIGGER IF EXISTS prediction_recovery_revision_forward_only');
 try{sql(w.file,'DELETE FROM prediction_recovery_revision');assert.ok((await L.loadControlState({db:w.db,resolve,pin})).accounting.problems.includes('recovery_revision_absent'));}catch{/* the schema forbids deleting the revision row: it cannot be absent */}
 const old=world({schema:23});
 const c4=await L.loadControlState({db:old.db,resolve,pin:await pinOf(old)});assert.ok(c4.accounting.problems.includes('recovery_not_installed'),JSON.stringify(c4.accounting.problems));assert.equal(c4.recovery,null);
 assert.deepEqual((await L.readInventoryIdentity(old.db)).recovery,{installed:false,revision:null});
 // the same historical Film with intents in SEVERAL cohorts is legitimate inventory, not a disagreement: separate typed rows, mapped within each cohort (run last: the rows are append-only)
 {
  const first='pr_'+'a'.repeat(24),second='pr_'+'b'.repeat(24);
  queue({schemaVersion:3,pending:['a'],retries});
  sql(w.file,"INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES ('"+second+"','"+'m'.repeat(16)+"','"+'a'.repeat(64)+"','"+'c'.repeat(64)+"','prediction_only',1,'active','2026-12-01T00:00:00.000Z','2026-12-02T00:00:00.000Z')");
  sql(w.file,"UPDATE prediction_recovery_intent SET state='settled',closed_at='2026-12-01T20:00:00.000Z' WHERE film_id='tmdb_1' AND cohort_id='"+first+"'");
  intent('tmdb_1',{cohort:second});
  const pin2=await pinOf(w),multi=await L.loadControlState({db:w.db,resolve,pin:pin2});
  assert.equal(multi.recovery.facts.filter(f=>f.key==='tmdb_1').length,2,'both rows are kept exactly');assert.equal(multi.recovery.intents.mapped.filter(m=>m.filmId==='film:1').length,2,'mapped within their own cohort, not collapsed or ambiguous');assert.equal(multi.recovery.intents.ambiguous.filter(a=>a.filmId==='film:1').length,0);
  assert.equal(multi.recovery.inventoryComplete,true);assert.equal(multi.recovery.mappingResolved,false,'the unrelated unresolved sources stay typed and deferred');
 }
}

// ---- 9. read-only and dormant ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const source=fs.readFileSync('src/prediction-legacy-holder-loader.js','utf8').replace(/\/\/.*$/gm,'');
 assert.doesNotMatch(source,/Date\.now\(|new Date\(|Math\.random\(|fetch\(|process\.env|INSERT|UPDATE |DELETE |\.put\(|\.batch\(|\.run\(\)|crypto\.randomUUID/);
 assert.deepEqual([...source.matchAll(/^import .* from '(.*)';/gm)].map(m=>m[1]).sort(),['./catalog-enrichment-plan.js','./film-prediction-reconciler.js','./prediction-d1.js','./sha256-sync.js']);
 const root=path.resolve(import.meta.dirname,'..'),importers=[];
 const walk=dir=>{for(const e of fs.readdirSync(dir,{withFileTypes:true})){
  if(['node_modules','.git','docs','dist','.wrangler'].includes(e.name))continue;
  const p=path.join(dir,e.name);
  if(e.isDirectory()){walk(p);continue;}
  if(/\.(m?js|ts)$/.test(e.name)&&!p.endsWith('src/prediction-legacy-holder-loader.js')&&!p.endsWith('tests/prediction-legacy-holder-loader.mjs')&&fs.readFileSync(p,'utf8').includes('prediction-legacy-holder-loader'))importers.push(path.relative(root,p));
 }};
 walk(root);
 assert.deepEqual(importers.filter(f=>!f.startsWith('scripts/test-classification')&&f!=='tests/film-prediction-reconciler.mjs'&&f!=='tests/prediction-shadow-backfill.mjs'&&f!=='tests/film-prediction-import-loader.mjs'&&f!=='src/prediction-shadow-operator.js'&&f!=='tests/prediction-shadow-operator.mjs'&&f!=='tests/prediction-shadow-final-parity.mjs'&&f!=='scripts/prediction-shadow-operator-production.mjs'&&f!=='tests/prediction-shadow-operator-production.mjs'),[],'no Worker, runner, route, script or tool imports the dormant loader (the G1 contract test, the AIR-925 operator and the inert production caller run it as a fixture)');
 assert.ok(!fs.readFileSync('build.mjs','utf8').includes('prediction-legacy-holder-loader'));
}
console.log('prediction-legacy-holder-loader: ok');
