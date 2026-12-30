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

// AIR-892, readers: the legacy-only pending-page loader of the queue document is gone.
assert.equal(hits('loadPredictionQueueSnapshotLegacy'),0,'retired reader of the queue document is back');
