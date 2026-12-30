// AIR-892 (ADR 0245 P12), first slice: zero hits in the BUILT bundle for the retired writers of the legacy prediction queue document (EPG commit tail, `epg_scan`, profile
// publication, resolver checkpoint, the hourly ordering writer and the owner's policy exclusion). The legacy runner and `queue/reconcile` are gone too. Offline: it builds and reads the bundle only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';

execFileSync(process.execPath,['build.mjs'],{stdio:'pipe'});
const bundle=fs.readFileSync('dist/server/index.js','utf8');
const hits=text=>bundle.split(text).length-1;

for(const retired of ['reconcilePredictionOrdering','orderingAdmission','predictionRunnerBusy','peReconcileQueue',"'programme_updated'","'epg_scan'","'resolver_checkpoint'","'profile_updated'","'ordering_reconcile'"])
 assert.equal(hits(retired),0,'retired writer of the queue document is back: '+retired);

// AIR-892 (last slice): the legacy runner and `queue/reconcile` are gone, so nothing in the bundle rebuilds or mutates the document.
for(const retired of ['refreshPredictionQueue(','mutatePredictionQueue(','await putPredictionQueue(','/api/enrichment/queue/reconcile'])
 assert.equal(hits(retired),0,'retired writer of the queue document is back: '+retired);
console.log('prediction queue writers: the retired paths have zero hits in the built bundle');

// AIR-892, readers and store: the Worker cannot reach the frozen queue document at all. It names neither the R2 key nor a statement on its D1 table (the table
// stays in the schema list only), so no route, tool or cron run can read or write it.
assert.equal(hits('prediction-queue.json'),0,'the key of the queue document is back');
// The table name may be quoted (`"prediction_queue"`, `[prediction_queue]`, backticks, escaped in a JS string) or qualified with `main.`.
const QUEUE_STATEMENT=/\b(FROM|INTO|UPDATE|JOIN)\s+(?:[\\"'`\[]*main[\\"'`\]]*\.)?[\\"'`\[]*prediction_queue(?!\w)/i;
for(const form of ['DELETE FROM prediction_queue','DELETE FROM "prediction_queue"','SELECT 1 FROM main.prediction_queue','INSERT INTO [prediction_queue]','UPDATE \\"prediction_queue\\"','JOIN `main`.`prediction_queue`'])
 assert.match(form,QUEUE_STATEMENT,form);
assert.doesNotMatch('UPDATE prediction_queue_marker',QUEUE_STATEMENT);
assert.doesNotMatch(bundle,QUEUE_STATEMENT,'a statement on the queue table is back');
for(const retired of ['function openQueue(','PredictionD1.writeQueue','saveQueueDocument','loadQueue(','decodeQueueDocument','loadPredictionQueueSnapshotLegacy'])
 assert.equal(hits(retired),0,'retired access to the queue document is back: '+retired);
console.log('prediction queue document: zero hits in the built bundle');
