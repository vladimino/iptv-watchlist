// AIR-579 / AIR-892: `prediction_pending` never reads the stored queue document. Under the computed route the page is served by the computed reader
// (tests/film-prediction-computed-diagnostics.mjs); otherwise the queue is absent. Real Worker in a vm over a D1 stand-in at the real schema.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {flowWorld} from './prediction-d1-flow-lib.mjs';

const world=await flowWorld({films:30});
vm.runInContext(fs.readFileSync('src/prediction-diagnostics.js','utf8').replace(/^export /gm,''),world.ctx);
const CATALOG=/FROM discovery_admission WHERE state='current' ORDER BY film_id/;
let catalogReads=0,statements=0;
world.hooks.query=text=>{
 statements++;
 if(CATALOG.test(text))catalogReads++;
};
const queueOnly=vm.runInContext('loadPredictionQueueSnapshot',world.ctx);
const page=(snapshot,args,now)=>vm.runInContext('predictionPendingPage',world.ctx)(snapshot,args,now);
const plain=value=>JSON.parse(JSON.stringify(value));
const measure=async loader=>{catalogReads=0;statements=0;const snapshot=await loader(world.env);return {snapshot,catalogReads,statements};};
const NOW=Date.now();

// A stored queue document of the retired runner still exists. The pending page no longer reads it (AIR-892): no statement, no catalog read, an absent queue.
await world.env.BUCKET.put('enrichment/prediction-queue.json',JSON.stringify({hotPending:['tmdb_1'],coldPending:[],pending:['tmdb_1']}));
const after=await measure(queueOnly);
assert.equal(after.statements,0);assert.equal(after.catalogReads,0);
assert.equal(after.snapshot.queueStatus,'not_recorded');assert.equal('queue' in after.snapshot,false);
const answered=page(after.snapshot,{limit:20},NOW);
assert.equal(answered.status,'unavailable');assert.equal(answered.cause,'queue_not_recorded');
assert.equal(answered.items.length,0,'no row comes from the stored queue');
assert.doesNotMatch(JSON.stringify(answered),/tmdb_\d/);

// The overview on the `legacy` route of a wired reader: the stored queue exists and is not read.
world.ctx.PredictionComputedDiagnostics={readerFor:()=>({operation:({legacy})=>legacy({route:'legacy'})})};
const legacyOverview=await vm.runInContext('loadPredictionDiagnosticSnapshot',world.ctx)(world.env);
assert.equal(legacyOverview.queueStatus,'not_recorded');assert.equal('queue' in legacyOverview,false);
const overview=vm.runInContext('predictionQueueOverview',world.ctx)(legacyOverview,NOW);
assert.equal(overview.state,'unavailable');assert.equal(overview.cause,'queue_not_recorded');assert.equal(overview.pending.total,null);
delete world.ctx.PredictionComputedDiagnostics;

// The route: only `prediction_pending` moved to the queue snapshot; the overview and the film diagnostic still need the full one.
const mcp=fs.readFileSync('src/mcp.js','utf8');
assert.match(mcp,/predictionPendingPage\(await loadPredictionQueueSnapshot\(env\),args,now\)/);
assert.match(mcp,/predictionFilmDiagnostic\(await loadPredictionDiagnosticSnapshot\(env,args\.filmId,args\.queueMembership/);
assert.match(mcp,/predictionQueueOverview\(await loadPredictionDiagnosticSnapshot\(env\),now\)/);
assert.doesNotMatch(mcp,/predictionPendingPage\(await loadPredictionDiagnosticSnapshot/);
console.log('prediction pending queue-only ok');
