// AIR-891: offline proof and size measurement of the DORMANT model view of a film.id run manifest (src/film-prediction-model-view.js). The legacy side is the recorded answer of the retired `buildBatchManifest`; src/enrichment.js is loaded in a
// vm, the contract block is the one it emits. Synthetic fixtures (synopsis of 900 Cyrillic characters, six actors, a fingerprint with evidence, a 12 KB profile); no D1, R2, network or model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {createModelView,bytesOfPart} from '../src/film-prediction-model-view.js';

const vmContext=vm.createContext({Response,Request,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,Uint8Array,crypto:webcrypto,console});
for(const file of ['src/domain/film-person.js','src/sources.js','src/discovery.js','src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/domain/prediction-versions.js','src/domain/prediction-confidence.js','src/enrichment.js'])
 vm.runInContext(fs.readFileSync(file,'utf8'),vmContext,{filename:file});
const plain=value=>value===undefined?undefined:JSON.parse(JSON.stringify(value));
const legacy=name=>vm.runInContext(name,vmContext);

const FILMS=10;
const execution=Object.fromEntries(Object.entries(plain(legacy('EXECUTION'))).map(([key,values])=>[key,values.includes('unknown')?'unknown':values[0]]));
const features={plotMechanics:['heist','investigation'],execution,moodLabels:['мрачный','напряжённый'],strengths:['Причинно связанная загадка, которая честно раскрывается'],risks:['Затянутый второй акт и смазанная развязка'],confidence:'medium',sourceBasis:['reviews'],sourceRefs:['https://example.test/review/one','https://example.test/review/two']};
const evidence={version:1,sources:Array.from({length:4},(_,i)=>({ref:'https://example.test/review/'+i,kind:'review',access:'full_text'})),items:Array.from({length:8},(_,i)=>({field:'execution.'+i,refs:['https://example.test/review/'+(i%4)],confidence:'medium'}))};
const profile={schemaVersion:1,ratingScale:'0.5-5',characterLogic:'Ясная мотивация героев. '.repeat(250)};
const HASH='a'.repeat(64),PRINT='b'.repeat(64);
const metadataOf=i=>({id:'film:'+i,letterboxdUri:'https://letterboxd.com/film/sample-title-'+i+'/',tmdbUri:'https://www.themoviedb.org/movie/'+(1000+i),title:'Название фильма '+i,original:'Sample Title '+i,year:2024,genres:['Thriller','Crime','Drama'],
 synopsis:'Описание сюжета фильма. '.repeat(38).slice(0,900),directors:['Sample Director'],actors:['Actor One','Actor Two','Actor Three','Actor Four','Actor Five','Actor Six'],runtime:null});
const reused=i=>i%2===0;
const lane='cold';
const legacyItems=Array.from({length:FILMS},(_,at)=>{const i=at+1,m=metadataOf(i);return {filmId:m.id,lane,plan:reused(i)?'prediction_only':'fingerprint_and_prediction',film:{...m,url:m.letterboxdUri,tmdbId:1000+i},state:reused(i)?{fingerprint:{...features,evidence,fingerprintHash:PRINT,fingerprintSchemaVersion:1}}:{}};});
vmContext.input={profile:{version:3,profileHash:HASH,profile,lineage:[]},items:legacyItems,runId:'run1',lease:{expiresAt:'2026-12-25T12:00:00.000Z',epoch:1}};
// The legacy manifest of the retired `buildBatchManifest` (removed by AIR-892) for exactly these inputs, recorded before the removal.
const old=JSON.parse(fs.readFileSync(new URL('./fixtures/film-prediction-model-view-legacy.json',import.meta.url),'utf8'));

const manifest={runId:'run1',manifestHash:'c'.repeat(64),lease:{epoch:1},size:FILMS,transferable:[],profile:{hash:HASH,version:3},contract:{fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1},
 films:Array.from({length:FILMS},(_,at)=>{const i=at+1;return {filmId:'film:'+i,inputDigest:'d'.repeat(64),basis:{secret:'pin'},expected:{state:'absent'},fingerprintMode:reused(i)?'reuse':'generate',reuse:reused(i)?{eventId:'e'+i,hash:PRINT,schema:1,promptVersion:1}:null,modelMetadata:metadataOf(i)};})};
const generation={state:'present',invalidated:false,row:{fingerprint_hash:PRINT,schema_version:1,evidence_json:JSON.stringify(evidence)},content:{features_json:JSON.stringify(features)}};
const stored={state:'present',profileHash:HASH,body:JSON.stringify(profile),lineage:[]};
const build=(o={})=>createModelView({readProfile:async()=>o.profile??stored,readGeneration:async()=>o.generation??generation,contract:o.contract??old.contract});
const view=build();
const read=async(name,filmId,v=view)=>v.part(manifest,name,filmId);

const envelope=(await read('envelope')).part;
assert.equal(envelope.parts.length,FILMS+2);
const profilePart=(await read('profile')).part,contractPart=(await read('contract')).part;
assert.deepEqual(profilePart.profile,old.profile,'the profile block is the legacy one');
assert.deepEqual(contractPart.contract,old.contract);
const films=[];
for(let i=1;i<=FILMS;i++)films.push((await read('film','film:'+i)).part);
for(const [at,{film}] of films.entries()){
 const {lane:_lane,...before}=old.films[at],{inputDigest,...after}=film;
 assert.equal(inputDigest,'d'.repeat(64));
 assert.deepEqual(after,before,'a film part is the legacy film without its lane, plus the input digest');
}
for(const forbidden of ['"basis"','"expected"','"reuse"','"eventId"'])assert.ok(!JSON.stringify([envelope,films]).includes(forbidden),forbidden);

// typed refusals: nothing is substituted by "generate" or by another profile
assert.equal((await read('film','film:99')).refusal,'not_in_manifest');
assert.equal((await read('other')).refusal,'invalid_input');
assert.equal((await view.part(null,'envelope')).refusal,'run_not_found');
assert.equal((await read('film','film:2',build({generation:{state:'absent'}}))).refusal,'input_unavailable');
assert.equal((await read('film','film:2',build({generation:{...generation,invalidated:true}}))).refusal,'input_unavailable');
assert.equal((await read('profile',undefined,build({profile:{...stored,profileHash:PRINT}}))).refusal,'input_unavailable');
assert.equal((await read('contract',undefined,build({contract:{...old.contract,predictionPromptVersion:2}}))).refusal,'stale_input');

// sizes: the whole legacy answer grows with the run; the largest single tool result of the parts does not
const sizes={legacyWhole:bytesOfPart(old),envelope:bytesOfPart(envelope),profile:bytesOfPart(profilePart),contract:bytesOfPart(contractPart),filmGenerate:bytesOfPart(films[0]),filmReuse:bytesOfPart(films[1])};
sizes.partsTotal=sizes.envelope+sizes.profile+sizes.contract+films.reduce((sum,p)=>sum+bytesOfPart(p),0);
sizes.runnerPinPerFilm=bytesOfPart(manifest.films[0]);
assert.ok(Math.max(sizes.envelope,sizes.profile,sizes.contract,sizes.filmGenerate,sizes.filmReuse)<sizes.legacyWhole/2);
assert.ok(sizes.partsTotal<sizes.legacyWhole*1.2,'splitting adds only part heads and input digests');
console.log('film-prediction-model-view: ok, '+FILMS+' films, bytes '+JSON.stringify(sizes));
