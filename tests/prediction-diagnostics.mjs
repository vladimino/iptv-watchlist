import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const source=fs.readFileSync('src/prediction-diagnostics.js','utf8');
assert.doesNotMatch(source,/\b(fetch|import|export|BUCKET|wrangler)\b/);
assert.doesNotMatch(source,/chris-pratt|Крис Прэтт|example\.invalid/);

const context=vm.createContext({Date,Map,Set,JSON,encodeURIComponent,decodeURIComponent});
for(const file of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/prediction-diagnostics.js'])vm.runInContext(fs.readFileSync(file,'utf8'),context);
const NOW=Date.parse('2026-10-24T08:00:00.000Z');
const PROFILE={version:3,profileHash:'hash-zz',updatedAt:'2026-10-24T07:00:00.000Z',profile:'CANARY-PROFILE-TEXT'};
const IDS=['film-zz-1','film-zz-2','film-zz-3','film-zz-4','film-zz-5'];
const snap=(over={})=>({queueStatus:'not_recorded',profile:PROFILE,profileStatus:'recorded',index:{},indexStatus:'recorded',programme:{runId:'run-zz',films:[]},programmeStatus:'recorded',catalog:{},catalogStatus:'recorded',publishedGeneration:{programmeRunId:'run-zz',phase:'published'},publishedGenerationStatus:'recorded',films:{},...over});
const fingerprint={fingerprintSchemaVersion:2,fingerprintHash:'fp-zz',plotMechanics:['CANARY-PLOT'.repeat(4000)]};
const currentPrediction={tasteProfileVersion:3,tasteProfileHash:'hash-zz',fingerprintHash:'fp-zz',fingerprintSchemaVersion:2,predictionPromptVersion:1,mainRisk:'CANARY-RISK'};
const calls=(name,...args)=>context[name](...args);

// AIR-892: without the computed reader no queue fact exists: every count is unknown, never zero, and the record facts stay.
const overview=calls('predictionQueueOverview',snap(),NOW);
assert.equal(overview.state,'unavailable');
assert.equal(overview.cause,'queue_not_recorded');
assert.deepEqual(JSON.parse(JSON.stringify(overview.pending)),{total:null,hot:null,cold:null,eligibleNow:null,deferredByRetry:null,retryExhausted:null,nextRetryAt:null});
assert.equal(overview.atomic,false);
assert.equal(overview.coverage.status,'recorded');
assert.equal(overview.coverage.total,0);
assert.equal(overview.coverage.percent,null);
assert.equal(calls('predictionQueueOverview',snap({queueStatus:'unavailable'}),NOW).cause,'queue_unavailable');

const unpublished=calls('predictionQueueOverview',snap({publishedGeneration:{programmeRunId:'run-other',phase:'building'}}),NOW);
assert.ok(unpublished.snapshot.reasons.includes('published_generation_differs'));
assert.ok(unpublished.snapshot.reasons.includes('generation_not_published'));

const coveredFilm={id:'film-zz-done',tmdbId:'900001',shows:[{start:NOW}]};
const coveredOverview=calls('predictionQueueOverview',snap({programme:{runId:'run-zz',films:[coveredFilm]},index:{'film-zz-done':{fingerprintHash:'fp-zz',prediction:currentPrediction}}}),NOW);
assert.equal(coveredOverview.coverage.current,1);
assert.equal(coveredOverview.coverage.total,1);
assert.equal(coveredOverview.coverage.percent,100);
assert.equal(coveredOverview.coverage.windowCurrent,1);
assert.equal(coveredOverview.coverage.windowTotal,1);
const unknownCoverage=calls('predictionQueueOverview',snap({programme:null,programmeStatus:'not_recorded'}),NOW);
assert.equal(unknownCoverage.coverage.status,'unknown');
assert.equal(unknownCoverage.coverage.percent,null);
assert.equal(calls('predictionQueueOverview',snap({catalog:null,catalogStatus:'not_recorded'}),NOW).coverage.status,'partial');

const film=(id,record,over={})=>calls('predictionFilmDiagnostic',snap({films:{[id]:record},...over}),id);
const empty=film('film-zz-ready',{status:'recorded',fingerprint:null,predictions:null});
assert.equal(empty.lane,'unknown');
assert.equal(empty.eligibleNow,null);
assert.equal(empty.cause,'no_queue_document');
assert.equal(empty.fingerprint.presence,'not_recorded');
assert.equal(empty.fingerprint.evidence.status,'unknown');
assert.equal(empty.fingerprint.evidence.note,'declared_source_not_verified');
assert.equal(empty.prediction.presence,'not_recorded');
assert.equal(empty.retry.classification,'unknown');
assert.equal(empty.index,'not_recorded');

const stale=film('film-zz-stale',{status:'recorded',fingerprint,predictions:{current:{...currentPrediction,tasteProfileHash:'old-hash'}}});
assert.equal(stale.prediction.presence,'recorded');
assert.equal(stale.prediction.current,false);
assert.equal(stale.prediction.stale,true);
assert.equal(stale.prediction.cause,'profile_changed');
assert.equal(stale.fingerprint.evidence.status,'legacy');
assert.equal(Object.hasOwn(stale.fingerprint.evidence,'claims'),false);

const lost=film('film-zz-lost',{status:'unavailable',fingerprint:null,predictions:null});
assert.equal(lost.fingerprint.presence,'unknown');
assert.equal(lost.fingerprint.evidence.status,'unknown');
assert.equal(lost.prediction.presence,'unknown');

assert.equal(film('film-zz-old',{status:'recorded',fingerprint:{...fingerprint,invalidatedAt:'2026-10-24T07:30:00.000Z'},predictions:{current:currentPrediction}}).prediction.cause,'fingerprint_not_current');
assert.equal(film('film-zz-empty',{status:'recorded',fingerprint,predictions:{}}).prediction.presence,'recorded_without_current');

const split=film('film-zz-split',{status:'recorded',fingerprint,predictions:{current:{...currentPrediction,tasteProfileHash:'old-hash'}}},{index:{'film-zz-split':{fingerprintHash:'fp-zz',prediction:currentPrediction}}});
assert.equal(split.index,'inconsistent');
const same=film('film-zz-same',{status:'recorded',fingerprint,predictions:{current:currentPrediction}},{index:{'film-zz-same':{fingerprintHash:'fp-zz',prediction:currentPrediction}}});
assert.equal(same.index,'agreed');
assert.equal(same.prediction.current,true);

const text=JSON.stringify([overview,stale,same]);
assert.doesNotMatch(text,/CANARY|Bearer|plotMechanics|mainRisk|enrichment\/|\.json/);
assert.ok(text.length<8000);

const page=calls('predictionPendingPage',snap(),{limit:5},NOW);
assert.equal(page.status,'unavailable');assert.equal(page.cause,'queue_not_recorded');assert.equal(page.items.length,0);assert.equal(page.nextCursor,null);
assert.equal(calls('predictionPendingPage',snap(),{filter:'deferred',limit:21},NOW).error,'"limit" must be an integer from 1 to 20.');
assert.equal(calls('predictionPendingPage',snap(),{filter:'later',limit:1},NOW).error,'"filter" must be all, eligible, deferred or exhausted.');
assert.equal(calls('predictionPendingPage',snap(),{filter:'all',limit:1,cursor:'nope'},NOW).error,'"cursor" does not match this queue page.');

console.log('prediction diagnostics: no queue fact without the computed reader, film facts stay explicit');
