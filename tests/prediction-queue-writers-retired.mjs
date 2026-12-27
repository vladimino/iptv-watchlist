// AIR-892 (ADR 0245 P12), first slice: zero hits in the BUILT bundle for the retired writers of the legacy prediction queue document (EPG commit tail, `epg_scan`, profile
// publication, resolver checkpoint, the hourly ordering writer and the owner's policy exclusion). The legacy runner and `queue/reconcile` still hold the document until their own
// slice; every call site left is named here, so a new writer fails this test. Offline: it builds and reads the bundle only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';

execFileSync(process.execPath,['build.mjs'],{stdio:'pipe'});
const bundle=fs.readFileSync('dist/server/index.js','utf8');
const hits=text=>bundle.split(text).length-1;

for(const retired of ['reconcilePredictionOrdering','orderingAdmission','predictionRunnerBusy','peReconcileQueue',"'programme_updated'","'epg_scan'","'resolver_checkpoint'","'profile_updated'","'ordering_reconcile'"])
 assert.equal(hits(retired),0,'retired writer of the queue document is back: '+retired);

// The rebuild: its definition, the legacy runner's `currentPredictionQueue` and `queue/reconcile`.
assert.equal(hits('refreshPredictionQueue('),3);
// The guarded mutation: its definition and the legacy runner's retry, settlement and advance writes.
assert.equal(hits('mutatePredictionQueue('),8);
// The only two puts of the document are the ones inside those two functions.
assert.equal(hits('await putPredictionQueue('),2);
console.log('prediction queue writers: the retired paths have zero hits in the built bundle');

// AIR-892, readers: the legacy-only pending-page loader of the queue document is gone.
assert.equal(hits('loadPredictionQueueSnapshotLegacy'),0,'retired reader of the queue document is back');
