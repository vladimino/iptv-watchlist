// ADR 0245 node P11a (W2): the runner's input reader, compatibility verdict and observation providers on the REAL migration chain, through the REAL runner, repository, P3 reader and the REAL legacy fingerprint
// rule of src/enrichment.js. Only the planner, the cutover marker (P11), the recovery denial and the non-availability revision sources are injected. No production, no R2, no network, no model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Run from '../src/film-prediction-runner.js';
import * as Repo from '../src/film-prediction-repository.js';
import * as P from '../src/film-prediction-runner-providers.js';
import {readAvailabilityPriority} from '../src/film-prediction-availability-provider.js';
import {valueDigest} from '../src/film-metadata-provenance.js';
import {mutateFilm} from '../src/canonical-mutations.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';

const vmContext=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,WeakMap,JSON,TextEncoder,Uint8Array,crypto:webcrypto,console});
for(const file of ['src/domain/film-person.js','src/sources.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-versions.js','src/domain/prediction-confidence.js','src/enrichment.js'])
 vm.runInContext(fs.readFileSync(file,'utf8'),vmContext,{filename:file});
const legacy=name=>vm.runInContext(name,vmContext);
const plain=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
const contracts=Object.fromEntries(['fingerprintIssues','predictionIssues','assessmentIssues','pickPrediction','deriveFingerprintSource','callerFailureIssues','callerFailureClaim','assessPredictionConfidence'].map(name=>[name,(...args)=>plain(legacy(name)(...args))]));
// the Worker binding of the rule, evaluated in the Worker scope it is bound to
vmContext.binding=null;
vm.runInContext('binding='+P.workerFingerprintRule.toString().replace('function workerFingerprintRule','function'),vmContext);
const rule=vmContext.binding();
const target=(await rule()).target;

const NOW=Date.parse('2026-12-10T10:00:00.000Z'),AT='2026-12-05T12:00:00.000Z';
const PROFILE={hash:'a'.repeat(64),version:3};
const CONTEXT={now:NOW,profileHash:PROFILE.hash,profileVersion:PROFILE.version,fingerprintSchemaVersion:target.fingerprintSchemaVersion,fingerprintPromptVersion:target.fingerprintPromptVersion,predictionPromptVersion:target.predictionPromptVersion};
const INVOCATION={task:'prediction-batch',argumentHash:'b'.repeat(64),parts:{index:1,total:1},readiness:'ready'};

const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'iptv-p11a-')),'w.sqlite');
fs.copyFileSync(migrated(),file);
for(const statement of ["UPDATE prediction_domain_authority SET mode='d1' WHERE id=1","UPDATE prediction_aux_authority SET mode='closed', generation=1 WHERE id=1","UPDATE prediction_aux_authority SET mode='d1', generation=2, activated_at='2026-11-22T10:00:00.000Z' WHERE id=1",
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1","UPDATE film_person_baseline SET state='verified' WHERE id=1","UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1","UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1"])sql(file,statement);
const db=d1Standin(file),env={DB:db};
const lease=(runId,epoch)=>{sql(file,"DELETE FROM prediction_lease WHERE name='runner';INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',99999999999999,'"+JSON.stringify({runId,epoch,submitGate:{token:'tok'+epoch}})+"')");return {runId,epoch,token:'tok'+epoch};};
const lit=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const id='film:tmdb:1';
let writes=0;
const setMeta=vals=>{
 const current=sql(file,`SELECT * FROM film_metadata WHERE film_id=${lit(id)}`)[0]||{year:null,runtime:null,synopsis:null,poster:null,url:null,genres_json:'[]'};
 const next={year:current.year,runtime:current.runtime,synopsis:current.synopsis,poster:current.poster,url:current.url,genres:JSON.parse(current.genres_json),...vals};
 const statements=[`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,updated_at) VALUES (${lit(id)},1,${lit(next.year)},${lit(next.runtime)},${lit(next.synopsis)},${lit(next.poster)},${lit(next.url)},${lit(JSON.stringify(next.genres))},1,'{}',${lit(AT)}) ON CONFLICT(film_id) DO UPDATE SET year=excluded.year,runtime=excluded.runtime,synopsis=excluded.synopsis,poster=excluded.poster,url=excluded.url,genres_json=excluded.genres_json,updated_at=excluded.updated_at`];
 for(const field of ['year','runtime','synopsis','genres'])if(field in vals)statements.push(`INSERT OR REPLACE INTO film_metadata_field (film_id,field,tier,source,origin,anchor_scheme,anchor_value,anchor_digest,agreement,observed_at,checked_at,value_digest,write_key,written_revision,updated_at) VALUES (${lit(id)},${lit(field)},'automatic','tmdb','catalog_enrichment','tmdb','1',${lit('a'.repeat(64))},'not_required',${lit(AT)},${lit(AT)},${lit(valueDigest(next[field]))},${lit('k-'+field+'-'+(writes++))},1,${lit(AT)})`);
 statements.push(`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${lit(id)},1,${lit(AT)}) ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1,updated_at=excluded.updated_at`);
 sql(file,statements.join(';\n'));
};
await mutateFilm(env,{id,expectedRevision:0,at:AT,film:{contractVersion:1,originalTitle:'Original 1',externalIds:[{scheme:'tmdb',value:'1',trusted:true}]}});
setMeta({year:2011,runtime:112,synopsis:'A heist goes wrong.',genres:['Crime','Thriller']});

let tick=0,denied=false;
const repository=Repo.createFilmPredictionRepository(db,{now:()=>new Date(NOW+(tick++)).toISOString()});
const recovery={deniesFingerprint:()=>denied};
const compat=P.createCompatibilityProvider({db,repository,rule,recovery});
const readInputs=P.createInputReader(db);
const tokens={admission:'a1',membership:'m1',watched:'w1',need:'n1'};
const sources={...Object.fromEntries(Object.keys(tokens).map(name=>[name,async()=>tokens[name]])),availability:async()=>'av1'};
const observation=P.createObservationProvider({db,sources});
const planner={select:async()=>({ids:[id],outcome:'filled',recovery:[],ordinary:[id],unfilled:0,unclassifiedTail:false}),inspect:async ids=>ids.map(filmId=>({filmId,eligible:true,modelInputReady:true}))};
const runner=Run.createFilmPredictionRunner({db,repository,planner,readInputs,contracts,compat,cutover:{read:async()=>({state:'open',keyScheme:'film_id',generation:1}),guard:()=>({condition:'SELECT 1',binds:[]})},observation,now:()=>NOW});
const dry=()=>runner.start({runId:'dry',size:5,context:CONTEXT,profile:PROFILE,dryRun:true,invocation:INVOCATION});
const modeOf=async()=>{const out=await dry();assert.equal(out.ok,true,JSON.stringify(out));return out.manifest.films[0]?.fingerprintMode??out.manifest.skipped[0];};

// 1. no prediction yet: generate, committed with the real generated_with basis
const first=lease('run1',1);
const started=await runner.start({runId:'run1',size:5,context:CONTEXT,profile:PROFILE,lease:first,invocation:INVOCATION});
assert.equal(started.ok,true,JSON.stringify(started));
assert.equal(started.manifest.films[0].fingerprintMode,'generate');
assert.match(started.manifest.recoveryRevision,/^recovery:\d+$/);
const execution=Object.fromEntries(Object.entries(plain(legacy('EXECUTION'))).map(([key,values])=>[key,values[0]]));
const SEEN={basis:'web_research',refs:['https://example.org/a'],confidence:'medium'};
const item={filmId:id,inputDigest:started.manifest.films[0].inputDigest,
 prediction:{predictedRating:3.5,probability4Plus:0.45,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']},
 fingerprint:{fingerprintSchemaVersion:target.fingerprintSchemaVersion,plotMechanics:['heist','investigation'],execution,moodLabels:['мрачный','напряжённый'],strengths:['A causal puzzle'],risks:['Mixed payoff'],confidence:'medium',evidence:{plotMechanics:Object.fromEntries(['heist','investigation'].map(name=>[name,[SEEN]])),execution:Object.fromEntries(Object.entries(execution).filter(([,value])=>value!=='unknown'&&value!=='not_applicable').map(([name])=>[name,[SEEN]]))}}};
const done=await runner.submit({runId:'run1',lease:first,items:[item]});
assert.equal(done.results[id].status,'created',JSON.stringify(done));
assert.equal((await runner.complete({runId:'run1',lease:first})).ok,true);

// 2. unchanged Film and contract: the stored occurrence is reused and the runner proves it
assert.equal(await modeOf(),'reuse');
const pointer=(await repository.readCurrent([id]))[id],record=(await readInputs([id])).get(id);
const verdictOf=(extra={})=>compat({filmId:id,pointer,record,context:CONTEXT,...extra});
assert.equal((await verdictOf()).verdict,'reuse');
assert.equal((await verdictOf({context:{...CONTEXT,fingerprintPromptVersion:target.fingerprintPromptVersion+1}})).reason,'target_mismatch');
assert.equal((await verdictOf({pointer:{state:'unknown'}})).verdict,'unknown');
assert.equal((await verdictOf({pointer:{state:'conflict'}})).verdict,'generate');
assert.equal((await verdictOf({pointer:{...pointer,currentGenerationId:'absent-event'}})).reason,'generation_unreadable');
assert.equal((await P.createCompatibilityProvider({db,repository,rule,recovery:{deniesFingerprint:()=>null}})({filmId:id,pointer,record,context:CONTEXT})).reason,'recovery_unproven');

// 2b. AIR-1233: a thin stored fingerprint is not reused. Declared low is weak; a legacy record without evidence is judged by its declared level only.
assert.equal((await rule()).weak({confidence:'low'}),true);
assert.equal((await rule()).weak({confidence:'medium',fingerprintHash:'c'.repeat(64)}),true);   // no evidence derives low
assert.equal((await rule()).weak({...item.fingerprint,fingerprintHash:'c'.repeat(64)}),false);
assert.equal((await rule()).weak({...item.fingerprint,evidence:{plotMechanics:{},execution:{}},fingerprintHash:'c'.repeat(64)}),true);
let asked;
const thin=P.createCompatibilityProvider({db,repository,recovery,rule:async()=>({...await rule(),weak:fingerprint=>{asked=fingerprint;return true;}})});
assert.deepEqual(await thin({filmId:id,pointer,record,context:CONTEXT}),{verdict:'generate',reason:'weak_fingerprint'});
assert.match(asked.fingerprintHash,/^[0-9a-f]{64}$/);assert.equal(asked.confidence,'medium');

// 2c. a held reuse row whose fingerprint turns out thin is dropped, not drained and refused forever
const heldLease=lease('runH',2);
const heldRun=await runner.start({runId:'runH',size:5,context:CONTEXT,profile:PROFILE,lease:heldLease,invocation:INVOCATION});
assert.equal(heldRun.ok,true,JSON.stringify(heldRun));
assert.equal(heldRun.manifest.films[0].fingerprintMode,'reuse');
const held=await runner.hold({runId:'runH',lease:heldLease,items:[{filmId:id,inputDigest:heldRun.manifest.films[0].inputDigest,prediction:item.prediction}]});
assert.equal(held.results[0].status,'held',JSON.stringify(held));
const strict=Run.createFilmPredictionRunner({db,repository,planner,readInputs,contracts,compat:thin,cutover:{read:async()=>({state:'open',keyScheme:'film_id',generation:1}),guard:()=>({condition:'SELECT 1',binds:[]})},observation,now:()=>NOW});
const drained=await strict.submit({runId:'runH',lease:heldLease,useHeld:true});
assert.equal(drained.results[id].detail,'reuse_weak',JSON.stringify(drained));
assert.equal(sql(file,"SELECT COUNT(*) n FROM prediction_batch_stage")[0].n,0);

// 3. a recovery denial, a material change and an invalidation each force a new fingerprint
denied=true;assert.equal(await modeOf(),'generate');denied=false;
setMeta({year:2012});
assert.equal((await compat({filmId:id,pointer,record:(await readInputs([id])).get(id),context:CONTEXT})).reason,'material_changed');
assert.equal(await modeOf(),'generate');
setMeta({year:2011});
assert.equal(await modeOf(),'reuse');
sql(file,"UPDATE film_prediction_fingerprint_generation SET invalidated_at='"+AT+"'");
assert.equal(await modeOf(),'generate');

// 4. observation: a moved source moves the provider revision and stops hold and submit; an unavailable or absent source is never "unmoved"
const pins={context:CONTEXT,profile:PROFILE};
const before=await observation.read(pins);
tokens.membership='m2';
const after=await observation.read(pins);
assert.equal(after.recoveryRevision,before.recoveryRevision);assert.notEqual(after.providerRevision,before.providerRevision);
const second=lease('run2',3);
const next=await runner.start({runId:'run2',size:5,context:CONTEXT,profile:PROFILE,lease:second,invocation:INVOCATION});
assert.equal(next.ok,true,JSON.stringify(next));
tokens.watched='w2';
const refusedSubmit=await runner.submit({runId:'run2',lease:second,items:[{...item,inputDigest:next.manifest.films[0].inputDigest}]});
assert.equal(refusedSubmit.refusal,'observation_moved',JSON.stringify(refusedSubmit));assert.equal(refusedSubmit.detail,'provider');
tokens.need='';
await assert.rejects(observation.read(pins),error=>error.code==='source_unavailable');
assert.equal((await dry()).refusal,'observation_unavailable');
assert.throws(()=>P.createObservationProvider({db,sources:{...sources,need:undefined}}),error=>error.code==='source_required');
// the real availability publication read: this world has no open publication, so there is no token
assert.equal(await P.availabilitySource({db,read:readAvailabilityPriority,now:()=>NOW})(),null);
const stub=state=>P.availabilitySource({db,read:async()=>state,now:()=>NOW})();
assert.notEqual(await stub({status:'ok',basis:'completed',fence:'f1'}),await stub({status:'ok',basis:'completed',fence:'f2'}));
assert.match(await stub({status:'neutral',reason:'carry_expired',pin:{generation:1}}),/^[0-9a-f]{64}$/);
console.log('film-prediction-runner-providers: ok');
