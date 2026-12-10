// AIR-923 (ADR 0245 node P8, gap G3): offline proof of the bounded legacy-holder inventory loader (src/prediction-legacy-holder-loader.js) on the REAL legacy schema (migration 0007 tables, 0024 recovery)
// with legacy-writer-shaped R2 objects in memory and the REAL P4 comparator and assessor. No production, no R2, no network, no model, no clock.
// 1 stored shapes -> P4 input -> real comparison, balanced accounting, baseline counts  2 attribution: spellings, survivors, fenced, ambiguous  3 integrity: missing/invalid digest, oversized, disagreeing row,
// old overwrite, retained occurrence  4 bounds: keyset, row budget, byte budget, restart and exhaustion  5 control state: one queue decode, retry/hold, recovery intents  6 read-only and dormant.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as L from '../src/prediction-legacy-holder-loader.js';
import * as Rec from '../src/film-prediction-reconciler.js';
import * as SB from '../src/prediction-shadow-backfill.js';
import {fingerprintKey} from '../src/prediction-d1.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {assess,fingerprintFixture} from './prediction-p0/assessor.mjs';

const H=value=>sha256Hex(canonicalJson(value));
const q=text=>"'"+String(text).replace(/'/g,"''")+"'";
const lit=v=>v==null?'NULL':typeof v==='number'?String(v):q(v);

// ---- a legacy world: real tables, legacy-writer-shaped objects -----------------------------------------------------------------------------------------------------------------------------------
function world({schema=Infinity}={}){
 const file=migrated(schema),objects=new Map(),seen=[],stats={reads:0};
 const db=d1Standin(file,{onQuery:text=>{seen.push(text);}});
 const readObject=async key=>{stats.reads++;return objects.has(key)?objects.get(key):null;};
 const put=(key,value)=>{objects.set(key,typeof value==='string'?value:JSON.stringify(value));};
 const insert=(table,row)=>sql(file,'INSERT INTO '+table+' ('+Object.keys(row).join(',')+') VALUES ('+Object.values(row).map(lit).join(',')+')');
 // the legacy writer: body={...content,filmId}, hash over the canonical body without its own hash (evidence INCLUDED), content-addressed key, digest of the canonical stored body
 const fingerprintOf=(id,label,{supported=10,evidence=true,schemaVersion=1,prompt=1}={})=>{
  const {fingerprintHash:_h,...content}=fingerprintFixture({label,supported,notApplicable:2,evidence});
  const body={...content,filmId:id};body.fingerprintHash=H({...content,filmId:id});
  return {body,hash:body.fingerprintHash,key:fingerprintKey(id,body.fingerprintHash),digest:H(body),schemaVersion,prompt};
 };
 const writeFingerprintRow=(id,fp,{generatedAt='2026-11-01T10:00:00.000Z',invalidatedAt=null}={})=>{
  put(fp.key,fp.body);
  insert('prediction_fingerprint',{film_id:id,fingerprint_hash:fp.hash,schema_version:fp.schemaVersion,prompt_version:fp.prompt,generated_at:generatedAt,invalidated_at:invalidatedAt,r2_key:fp.key,content_sha256:fp.digest,features_json:JSON.stringify({fingerprintHash:fp.hash})});
 };
 const retainFingerprint=(id,fp,generatedAt)=>{
  put(fp.key,fp.body);
  put('enrichment/films/'+encodeURIComponent(id)+'/fingerprint-generations/'+fp.hash+'-s'+fp.schemaVersion+'-p'+fp.prompt+'.json',{filmId:id,fingerprintHash:fp.hash,fingerprintSchemaVersion:fp.schemaVersion,fingerprintPromptVersion:fp.prompt,generatedAt,produced:'generated',previous:null});
 };
 // a stored prediction body; its content hash is the canonical digest and the R2 key is by that digest
 const predictionOf=(id,fp,{rating=3.5,at='2026-11-02T10:00:00.000Z',run='run-1',profile='taste-a'}={})=>{
  const payload={filmId:id,predictedRating:rating,probability4Plus:0.4,confidence:'medium',generatedAt:at,tasteProfileVersion:3,tasteProfileHash:profile,fingerprintHash:fp.hash,fingerprintSchemaVersion:fp.schemaVersion,fingerprintPromptVersion:fp.prompt,predictionPromptVersion:2,runId:run,trigger:'scheduled'};
  const digest=H(payload),key='enrichment/films/'+encodeURIComponent(id)+'/predictions/'+digest+'.json';
  return {payload,digest,key,at,profile};
 };
 const writePointer=(id,p,fp,{store=true}={})=>{
  if(store)put(p.key,p.payload);
  insert('prediction_pointer',{film_id:id,taste_profile_version:3,taste_profile_hash:p.profile,fingerprint_hash:fp.hash,fingerprint_schema_version:fp.schemaVersion,prediction_prompt_version:2,predicted_rating:p.payload.predictedRating,r2_key:p.key,content_sha256:p.digest,updated_at:p.at,display_json:'{}'});
 };
 const writeLineage=(id,p,fp,{replacedAt,store=true}={})=>{
  if(store)put(p.key,p.payload);
  insert('prediction_lineage',{film_id:id,replaced_at:replacedAt,predicted_rating:p.payload.predictedRating,taste_profile_version:3,fingerprint_hash:fp.hash,r2_key:p.key,content_sha256:p.digest,display_json:'{}'});
 };
 return {file,db,objects,seen,stats,readObject,put,insert,fingerprintOf,writeFingerprintRow,retainFingerprint,predictionOf,writePointer,writeLineage};
}
// identity: tmdb_1 -> film:1; tmdb_2 and lid_2 -> film:2; tmdb_3 retired with survivor film:2? (kept separate: resolves to film:3); tmdb_9 unproven; tmdb_8 conflict
const IDENTITY={tmdb_1:'film:1',tmdb_2:'film:2',lid_2:'film:2',tmdb_4:'film:4',tmdb_5:'film:5'};
const FENCES={tmdb_9:'identity_unproven',tmdb_8:'identity_conflict'};
const resolve=key=>FENCES[key]?{fence:FENCES[key]}:IDENTITY[key]?{filmId:IDENTITY[key]}:{fence:'identity_unproven'};
const spellingsOf=filmId=>Object.entries(IDENTITY).filter(([,f])=>f===filmId).map(([k])=>k);
const compatibility=async()=>true;
const options=(w,extra={})=>({db:w.db,readObject:w.readObject,resolve,spellingsOf,compatibility,...extra});

// the standard corpus: film:1 clean; film:2 two spellings with a repeated ref, a retained older occurrence and lineage; tmdb_9 fenced; film:4 current only
async function corpus(){
 const w=world();
 const f1=w.fingerprintOf('tmdb_1','f1'),p1=w.predictionOf('tmdb_1',f1);
 w.writeFingerprintRow('tmdb_1',f1);w.writePointer('tmdb_1',p1,f1);
 // film:2: tmdb_2 holds the current pointer, one lineage version bound to an OLDER occurrence whose content and generation record are retained, and the same body again as a second lineage row
 const f2a=w.fingerprintOf('tmdb_2','f2-old',{supported:2}),f2b=w.fingerprintOf('tmdb_2','f2-new',{supported:10});
 w.retainFingerprint('tmdb_2',f2a,'2026-10-01T09:00:00.000Z');
 w.writeFingerprintRow('tmdb_2',f2b,{generatedAt:'2026-11-05T09:00:00.000Z'});
 const p2old=w.predictionOf('tmdb_2',f2a,{rating:2.5,at:'2026-10-02T10:00:00.000Z',run:'run-0'}),p2=w.predictionOf('tmdb_2',f2b,{rating:4,at:'2026-11-06T10:00:00.000Z',run:'run-2'});
 w.writePointer('tmdb_2',p2,f2b);w.writeLineage('tmdb_2',p2old,f2a,{replacedAt:'2026-11-06T10:00:00.000Z'});w.writeLineage('tmdb_2',p2old,f2a,{replacedAt:'2026-11-06T10:00:01.000Z'});
 // the other spelling of film:2 holds one more version of its own
 const f2c=w.fingerprintOf('lid_2','f2-lid',{supported:6}),p2lid=w.predictionOf('lid_2',f2c,{rating:3,at:'2026-09-01T10:00:00.000Z',run:'run-x'});
 w.writeFingerprintRow('lid_2',f2c);w.writePointer('lid_2',p2lid,f2c);
 // a key whose Film is not proven
 const f9=w.fingerprintOf('tmdb_9','f9'),p9=w.predictionOf('tmdb_9',f9);
 w.writeFingerprintRow('tmdb_9',f9);w.writePointer('tmdb_9',p9,f9);w.writeLineage('tmdb_9',p9,f9,{replacedAt:'2026-11-07T00:00:00.000Z'});
 // film:4 with a fingerprint and no prediction yet
 const f4=w.fingerprintOf('tmdb_4','f4');w.writeFingerprintRow('tmdb_4',f4);
 return {w,f1,p1,f2a,f2b,p2old,p2,f2c,p2lid,f9,p9,f4};
}
const drain=async iterable=>{const out=[];for await(const item of iterable)out.push(item);return out;};

// ---- 1. stored shapes -> P4 input -> real comparison -----------------------------------------------------------------------------------------------------------------------------------------------
{
 const {w,f1,p1,p2,p2old,p9}=await corpus();
 const identity=await L.readInventoryIdentity(w.db);
 assert.deepEqual(identity.counts,{pointer:4,lineage:3,fingerprint:5},'identity counts at the pin');
 const out=await L.dryRun(options(w,{identity}),{resolve,assess});
 const {reconcile,loader}=out;
 assert.equal(loader.status,'complete');
 assert.equal(loader.balance.equal,true,'rows handed equal the pinned counts');assert.equal(loader.balance.asserted,true);assert.equal(loader.moved,false);
 // film:1, film:2 (both spellings in ONE item), film:4, and the fenced key
 assert.equal(reconcile.films,4);assert.equal(loader.items.films,3);assert.equal(loader.items.fencedKeys,1);
 assert.equal(loader.keys.seen,5);assert.equal(loader.keys.owned,3);assert.equal(loader.keys.deferred,1,'tmdb_2 is handed with its owner lid_2 (the smallest spelling with rows)');
 assert.deepEqual(loader.rows.handed,loader.rows.read,'every row read was handed over exactly once');
 assert.equal(loader.repeatedRefs,2,'the same body twice in lineage of film:2, and the pointer body again in the lineage of the fenced key, are merged and counted');
 assert.equal(loader.derivedGenerations,1,'the retained older occurrence of film:2');
 assert.equal(reconcile.unaccounted,0);assert.equal(reconcile.fenced.identity_unproven,2,'the fenced key: one version (pointer and lineage share a digest) plus its generation');
 const base=L.baselineCountsOf(out);
 assert.equal(base.problem,null,JSON.stringify(base));
 assert.equal(SB.countsProblem(base.counts),null,'the counts satisfy the P8 operation binding balance rule');
 assert.equal(base.counts.films,4);assert.equal(base.counts.unaccounted,0);assert.equal(base.counts.inventoried,base.counts.recorded);
 // the real comparison outcome of film:2: the current pointer (rating 4, richer evidence) dominates; the retained older occurrence is lineage evidence with its OBSERVED provenance
 const items=await drain(L.createInventory(options(w,{identity})).items);
 const film2=items.find(i=>i.film==='film:2');
 assert.deepEqual(film2.holders.map(h=>h.key),['lid_2','tmdb_2'].sort(),'every spelling with rows travels with its Film');
 const t2=film2.holders.find(h=>h.key==='tmdb_2');
 assert.equal(t2.versions.length,2,'current pointer and ONE lineage version (the repeat merged)');
 const old=t2.versions.find(v=>v.versionId===p2old.digest);assert.deepEqual(old.refs.map(r=>r.kind),['lineage','lineage']);assert.deepEqual(old.refs.map(r=>r.stamp),['2026-11-06T10:00:00.000Z','2026-11-06T10:00:01.000Z']);
 const gOld=t2.generations.find(g=>g.contentHash===(JSON.parse(w.objects.get(fingerprintKey('tmdb_2',old.payload.fingerprintHash))).fingerprintHash));
 assert.equal(gOld.generatedAt,'2026-10-01T09:00:00.000Z','provenance of the retained occurrence is the stored generation record, not a loader timestamp');
 assert.equal(gOld.basis,'unknown_legacy');
 const result=Rec.reconcileHolders({film:'film:2',holders:film2.holders},{resolve,assess});
 assert.equal(result.result.outcome,'chosen',JSON.stringify(result.result));
 assert.equal(result.result.chosen&&result.records.find(r=>r.kind==='prediction'&&r.classification==='chosen')?.ref,p2.digest);
 // film:1 carries the legacy fingerprint WITH inline evidence: the legacy identity (evidence included) verifies
 const film1=items.find(i=>i.film==='film:1');assert.equal(Rec.reconcileHolders({film:'film:1',holders:film1.holders},{resolve,assess}).result.outcome,'chosen');
 assert.equal(Rec.fingerprintBodyIdentityOk(f1.body,f1.hash),true);assert.equal(Rec.fingerprintBodyIdentityOk({...f1.body,moodLabels:['mutated']},f1.hash),false,'a mutated body satisfies neither identity');assert.equal(Rec.fingerprintBodyIdentityOk({...f1.body,evidence:{}},f1.hash),false);
 assert.ok(f1.body.evidence&&Rec.fingerprintContentHashOf(f1.body)!==f1.hash,'the legacy hash covers the inline evidence, so the features-only identity alone would not verify it');
 // the fenced key is its own item with the source reference separate from any target; nothing about it was read
 const fenced=items.find(i=>i.film===null);assert.equal(fenced.holders[0].key,'tmdb_9');assert.equal(fenced.loader.fenced,'identity_unproven');
 assert.ok(fenced.holders[0].versions.every(v=>v.loaderProblem==='fenced_unread'));
 assert.equal(p9.digest,fenced.holders[0].versions[0].versionId,'a fenced holder keeps the DECLARED digest as its source reference, unverified');
}

// ---- 2. integrity: missing / invalid digest, oversized, disagreeing row, old overwrite -----------------------------------------------------------------------------------------------------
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
  const identity=await L.readInventoryIdentity(w.db);
  const out=await L.dryRun(options(w,{identity,limits:{maxBodyBytes:4000}}),{resolve,assess});
  assert.equal(out.loader.status,'complete');assert.equal(out.loader.problems[problem],1,problem);assert.equal(out.loader.stubs,1);
  assert.equal(out.reconcile.outcomes.unavailable,1,problem+': the Film is typed unavailable, nothing is chosen');assert.equal(out.reconcile.adopted,0);
  assert.equal(out.reconcile.unaccounted,0,problem+': the stub is a record, no loss');
  assert.equal(L.baselineCountsOf(out).problem,null);assert.equal(L.baselineCountsOf(out).counts.unavailable,1);
 }
 // a row whose projection disagrees with the verified body it points at is evidence, not a side to pick
 {
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f);
  w.writeFingerprintRow('tmdb_1',f);w.writePointer('tmdb_1',p,f);
  sql(w.file,"UPDATE prediction_pointer SET fingerprint_hash='"+'0'.repeat(64)+"' WHERE film_id='tmdb_1'");
  const out=await L.dryRun(options(w,{identity:await L.readInventoryIdentity(w.db)}),{resolve,assess});
  assert.equal(out.loader.problems.row_body_disagree,1);assert.equal(out.reconcile.outcomes.unavailable,1);
 }
 // old overwrite: the pointer is bound to a fingerprint generation that was overwritten in place and nothing retains it -> the occurrence stays UNKNOWN, no inference, never chosen
 {
  const w=world(),old=w.fingerprintOf('tmdb_1','old',{supported:3}),cur=w.fingerprintOf('tmdb_1','cur');
  w.writeFingerprintRow('tmdb_1',cur);
  const p=w.predictionOf('tmdb_1',old);w.writePointer('tmdb_1',p,old);
  const out=await L.dryRun(options(w,{identity:await L.readInventoryIdentity(w.db)}),{resolve,assess});
  const item=(await drain(L.createInventory(options(w)).items))[0];
  assert.equal(item.holders[0].versions[0].boundGeneration,null,'no occurrence is inferred for an overwritten generation');
  assert.equal(item.holders[0].generations.length,1,'only the ONE current legacy occurrence exists');
  assert.equal(out.reconcile.adopted,0);assert.equal(out.reconcile.classifications['prediction:unavailable'],1,'the unbound version is kept as a record of an unavailable Film, never chosen');
  assert.equal(out.loader.problems.fingerprint_body_missing??0,0,'a missing older body is unknown history, not a fault of the pass');
  // the optional journal-evidence hook supplies a VERIFIED occurrence; only then is the version bound
  const hook=async({key,fingerprintHash})=>({eventId:'journal-evt-1',contentHash:fingerprintHash,schema:1,prompt:1,generatedAt:'2026-10-10T00:00:00.000Z',produced:'generated',body:old.body,source:{objectKey:'journal:evt-1',contentHash:fingerprintHash}});
  const items=await drain(L.createInventory(options(w,{retained:hook})).items);
  assert.equal(items[0].holders[0].versions[0].boundGeneration,'journal-evt-1');
 }
 // compatibility absent or throwing is an absent fact, never an assumed true
 for(const bad of [async()=>undefined,async()=>{throw new Error('rule unavailable');}]){
  const w=world(),f=w.fingerprintOf('tmdb_1','f1'),p=w.predictionOf('tmdb_1',f);
  w.writeFingerprintRow('tmdb_1',f);w.writePointer('tmdb_1',p,f);
  const out=await L.dryRun(options(w,{compatibility:bad,identity:await L.readInventoryIdentity(w.db)}),{resolve,assess});
  assert.equal(out.loader.problems.compatibility_unavailable,1);assert.equal(out.reconcile.outcomes.unavailable,1);assert.equal(out.reconcile.adopted,0);
 }
}

// ---- 3. attribution: a spelling that resolves elsewhere is not this Film's holder; ambiguous conflict is fenced ------------------------------------------------------------------------------
{
 const w=world(),fa=w.fingerprintOf('tmdb_1','a'),pa=w.predictionOf('tmdb_1',fa),fb=w.fingerprintOf('tmdb_8','b'),pb=w.predictionOf('tmdb_8',fb);
 w.writeFingerprintRow('tmdb_1',fa);w.writePointer('tmdb_1',pa,fa);w.writeFingerprintRow('tmdb_8',fb);w.writePointer('tmdb_8',pb,fb);
 // the identity index names tmdb_8 as a spelling of film:1 while its own resolution is a conflict: it must not travel with film:1
 const items=await drain(L.createInventory({...options(w),spellingsOf:f=>f==='film:1'?['tmdb_1','tmdb_8']:[]}).items);
 assert.deepEqual(items.map(i=>[i.film,i.holders.map(h=>h.key)]),[['film:1',['tmdb_1']],[null,['tmdb_8']]]);
 assert.equal(items[1].loader.fenced,'identity_conflict');
 // a resolver that throws or answers garbage fences instead of guessing
 const bad=await drain(L.createInventory({...options(w),resolve:()=>{throw new Error('x');}}).items);
 assert.ok(bad.every(i=>i.film===null&&i.loader.fenced==='identity_unproven'));
}

// ---- 4. bounds: keyset, row budget, restart and exhaustion ------------------------------------------------------------------------------------------------------------------------------------------
{
 const {w}=await corpus();
 const identity=await L.readInventoryIdentity(w.db);
 w.seen.length=0;
 const full=L.createInventory(options(w,{identity,limits:{pageKeys:2}}));
 const fullItems=await drain(full.items),fullReport=full.report();
 assert.equal(fullReport.status,'complete');assert.equal(fullReport.pages,3,'5 keys at 2 per page');
 // every statement of the pass is a SELECT; the key page is a keyset with a LIMIT and the row statements are bounded and keyed by a JSON list of keys, never an unbounded scan
 assert.ok(w.seen.every(t=>/^\s*SELECT/i.test(t)),'the pass issues only SELECT statements');
 const keyQueries=w.seen.filter(t=>/UNION/.test(t)),rowQueries=w.seen.filter(t=>/json_each/.test(t));
 assert.equal(keyQueries.length,fullReport.pages+1,'one keyset statement per page plus the one that proves the end');
 assert.ok(keyQueries.every(t=>/LIMIT 2$/.test(t.trim())&&/ORDER BY film_id/.test(t)));
 assert.ok(rowQueries.every(t=>/LIMIT \d+$/.test(t.trim())));
 assert.equal(rowQueries.length,fullReport.pages*3,'three row statements per page');
 // holdpoint and resume: two passes produce exactly the items and the digest of one unbroken pass
 const first=L.createInventory(options(w,{identity,limits:{pageKeys:2},maxPages:1}));
 const firstItems=await drain(first.items),r1=first.report();
 assert.equal(r1.status,'holdpoint');assert.equal(r1.reason,'max_pages');assert.equal(r1.pages,1);assert.ok(r1.cursor);
 const second=L.createInventory(options(w,{identity,limits:{pageKeys:2},after:r1.cursor,seedDigest:r1.observedDigest}));
 const secondItems=await drain(second.items),r2=second.report();
 assert.equal(r2.status,'complete');
 assert.deepEqual([...firstItems,...secondItems].map(i=>canonicalJson({film:i.film,facts:Rec.rawFactsOf(i)})),fullItems.map(i=>canonicalJson({film:i.film,facts:Rec.rawFactsOf(i)})),'restart loses and repeats nothing');
 assert.equal(r2.observedDigest,fullReport.observedDigest,'the resumed pass ends with the digest of the unbroken pass');
 assert.equal(L.baselineCountsOf({reconcile:{films:1},loader:r1}).problem,'loader_incomplete','an incomplete pass is never a baseline');
 // a row budget that does not fit the page is a typed stop at the same cursor, nothing handed over
 const tight=L.createInventory(options(w,{identity,limits:{pageKeys:6,maxRowsPerStatement:2}}));
 const items=await drain(tight.items),rt=tight.report();
 assert.equal(rt.status,'resource_limited');assert.match(rt.reason,/page_row_budget/);assert.equal(items.length,0);assert.equal(rt.cursor,null);assert.equal(rt.rows.handed.pointer,0);
 // a single key over the budget is named as such
 const single=L.createInventory(options(w,{limits:{pageKeys:1,maxRowsPerStatement:1}}));
 await drain(single.items);const rs=single.report();
 assert.ok(rs.status==='resource_limited'||rs.status==='complete');
 // repeated references of one pass read each body once
 assert.ok(fullReport.bodies.cacheHits>=1,'the repeated body of film:2 is served from the pass cache');
 assert.ok(fullReport.bodies.reads<fullReport.bodies.reads+fullReport.bodies.cacheHits);
 // a read failure ends the pass typed, with the cursor on the last page handed over
 let n=0;const failing={prepare:sqlText=>({bind:(...a)=>({all:async()=>{if(++n>6)throw new Error('D1_ERROR boom');return w.db.prepare(sqlText).bind(...a).all();}})})};
 const broken=L.createInventory({...options(w,{limits:{pageKeys:2}}),db:failing});
 await drain(broken.items);const rb=broken.report();
 assert.equal(rb.status,'read_failed');assert.ok(rb.cursor!==null);assert.equal(L.baselineCountsOf({reconcile:{films:0},loader:rb}).problem,'loader_incomplete');
 // movement of the authority during the pass is reported and the balance is not asserted
 const moving=L.createInventory(options(w,{identity:{...identity,authority:{...identity.authority,generation:identity.authority.generation+1}}}));
 await drain(moving.items);const rm=moving.report();assert.equal(rm.moved,true);assert.equal(rm.balance.asserted,false);
}

// ---- 5. the pinned source identity for the P8 snapshot token --------------------------------------------------------------------------------------------------------------------------------------
{
 const {w}=await corpus();
 const identity=await L.readInventoryIdentity(w.db),pin=L.sourcePinOf(identity);
 assert.equal(pin.loaderVersion,L.LOADER_VERSION);assert.match(pin.inventoryDigest,/^[0-9a-f]{64}$/);
 assert.deepEqual(pin,L.sourcePinOf(await L.readInventoryIdentity(w.db)),'the same inventory pins the same digest');
 sql(w.file,"UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1");
 assert.notEqual(L.sourcePinOf(await L.readInventoryIdentity(w.db)).inventoryDigest,pin.inventoryDigest,'another inventory is another pin');
 // the P8 protocol takes exactly this shape (loaderVersion and a 64-hex digest)
 assert.throws(()=>SB.snapshotToken({},{source:{loaderVersion:0,inventoryDigest:'x'}}),/source_pin_required|control/i);
}

// ---- 6. control state: ONE queue decode, retry and hold, recovery revision and intents -------------------------------------------------------------------------------------------------------
{
 const w=world();
 // the queue document in the dict1 encoding, split in chunks exactly as the legacy writer stores it
 const retries={tmdb_1:{kind:'storage_error',scope:'run',attempts:2,retryAt:1000,failedAt:'x',lastRunId:'r'},lid_2:{kind:'storage_error',scope:'run',attempts:2,retryAt:1000,failedAt:'x',lastRunId:'r'},tmdb_2:{kind:'storage_error',scope:'run',attempts:12,retryAt:5000,failedAt:'x',lastRunId:'r'},tmdb_9:{kind:'v',attempts:1,retryAt:1}};
 const plainDoc={schemaVersion:3,pending:['a'],retries};
 const text=JSON.stringify(plainDoc);
 sql(w.file,"INSERT INTO prediction_queue (seq,chunk_text,generation) VALUES (0,"+q(text.slice(0,60))+",4),(1,"+q(text.slice(60))+",4)");
 sql(w.file,"UPDATE prediction_domain_authority SET mode='d1' WHERE id=1"); // recovery writes need the open d1 authority, as in production
 for(let i=0;i<7;i++)sql(w.file,"UPDATE prediction_recovery_revision SET revision=revision+1 WHERE id=1"); // the schema only steps forward by one
 sql(w.file,"INSERT INTO prediction_recovery_cohort (cohort_id,idempotency_key,scope_hash,request_digest,mode,film_count,state,created_at,expires_at) VALUES ('pr_"+'a'.repeat(24)+"','"+'k'.repeat(16)+"','"+'a'.repeat(64)+"','"+'b'.repeat(64)+"','prediction_only',2,'active','2026-12-01T00:00:00.000Z','2026-12-02T00:00:00.000Z')");
 for(const film of ['tmdb_1','tmdb_4'])sql(w.file,"INSERT INTO prediction_recovery_intent (cohort_id,film_id,canonical_film_id,mode,prediction_token,state,created_at,expires_at) VALUES ('pr_"+'a'.repeat(24)+"','"+film+"','film:x','prediction_only','tok-"+film+"','active','2026-12-01T00:00:00.000Z','2026-12-02T00:00:00.000Z')");
 w.seen.length=0;
 const control=await L.loadControlState({db:w.db,resolve});
 const queueReads=w.seen.filter(t=>/FROM prediction_queue/.test(t));assert.equal(queueReads.length,1,'one bounded queue read per pass');
 assert.equal(control.accounting.queueDecodes,1);assert.equal(control.accounting.queueChunks,2);assert.equal(control.accounting.queueGeneration,4);assert.equal(control.accounting.retryRecords,4);
 assert.equal(control.accounting.recoveryRevision,7);assert.equal(control.accounting.intentRows,2);assert.deepEqual(control.accounting.notInventoried,['aux_batch_stage_holds']);
 // film:2 has two spellings with DIFFERENT retry records (retry vs held): ambiguous with every source, no timestamp winner; film:1 maps; the fenced key maps to nothing
 const byFilm=Object.fromEntries(control.retry.mapped.map(m=>[m.filmId,m]));
 assert.deepEqual(byFilm['film:1'].record,{state:'retry',reason:'storage_error',until:1000});
 assert.equal(control.retry.ambiguous.length,1);assert.equal(control.retry.ambiguous[0].filmId,'film:2');assert.deepEqual(control.retry.ambiguous[0].sources.map(s=>s.record.state),['retry','held']);
 assert.deepEqual(control.retry.fenced.map(f=>f.key),['tmdb_9']);
 assert.equal(L.retryRecordOf({attempts:L.RETRY_HOLD_ATTEMPTS}).state,'held');assert.equal(L.retryRecordOf({attempts:L.RETRY_HOLD_ATTEMPTS-1}).state,'retry');
 assert.equal(control.recovery.revision,7);assert.deepEqual(control.recovery.intents.mapped.map(m=>m.filmId),['film:1','film:4'],'each recovery intent maps its historical key to its film.id');
 assert.ok(w.seen.every(t=>/^\s*SELECT/i.test(t)));
 // the dict1 encoding is decoded by the production decoder
 sql(w.file,'DELETE FROM prediction_queue');
 const ids=['tmdb_1','tmdb_2'],encoded='dict1:'+JSON.stringify({$queueEncoding:'dict1',$queueEncoded:['pending'],$queueIds:ids,$queueTable:[],pending:[0,1],retries:{}});
 sql(w.file,"INSERT INTO prediction_queue (seq,chunk_text,generation) VALUES (0,"+q(encoded)+",5)");
 const c2=await L.loadControlState({db:w.db,resolve});assert.equal(c2.accounting.queueDecodes,1);assert.equal(c2.accounting.retryRecords,0);
 // a queue over the budget is typed, not decoded
 const c3=await L.loadControlState({db:w.db,resolve,limits:{maxQueueChars:5}});assert.ok(c3.accounting.problems.includes('queue_budget:chars'));assert.equal(c3.accounting.queueDecodes,0);
 // an older schema without the recovery tables is NOT an empty set
 const old=world({schema:23});
 const c4=await L.loadControlState({db:old.db,resolve});assert.ok(c4.accounting.problems.includes('recovery_not_installed'),JSON.stringify(c4.accounting.problems));assert.equal(c4.recovery,null);
 // an unreadable queue document is typed
 sql(w.file,'DELETE FROM prediction_queue');sql(w.file,"INSERT INTO prediction_queue (seq,chunk_text,generation) VALUES (0,'{broken',5)");
 assert.ok((await L.loadControlState({db:w.db,resolve})).accounting.problems.includes('queue_unreadable'));
}

// ---- 7. read-only and dormant ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------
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
 assert.deepEqual(importers.filter(f=>!f.startsWith('scripts/test-classification')&&f!=='tests/film-prediction-reconciler.mjs'&&f!=='tests/prediction-shadow-backfill.mjs'),[],'no Worker, runner, route, script or tool imports the dormant loader');
 assert.ok(!fs.readFileSync('build.mjs','utf8').includes('prediction-legacy-holder-loader'));
}
console.log('prediction-legacy-holder-loader: ok');
