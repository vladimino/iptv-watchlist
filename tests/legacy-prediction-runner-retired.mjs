// AIR-892 / AIR-1154: the legacy prediction runner, its queue writers and its own reading of showings are gone. This fails if any of them returns under its name.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const sources=fs.readdirSync('src',{recursive:true}).filter(file=>file.endsWith('.js')).map(file=>[file,fs.readFileSync(path.join('src',file),'utf8').replace(/\/\/.*$/gm,'').replace(/\/\*[\s\S]*?\*\//g,'')]);
const retired=['completedShowsByTmdb','withCompletedShows','buildPredictionQueue','predictionPriority','queueFilmProjection','refreshPredictionQueue','currentPredictionQueue','predictionDiagnosticMembership','batchStartWork','batchSubmitLocked','enrichmentComplete','drainBatchStage'];
for(const name of retired)for(const [file,text] of sources)assert.ok(!new RegExp('(?<![A-Za-z0-9_$.])'+name+'(?![A-Za-z0-9_$])').test(text),name+' is back in src/'+file);
for(const [file,text] of sources)assert.ok(!text.includes('/api/enrichment/queue/reconcile'),'the queue reconcile route is back in src/'+file);
// AIR-892: the R2 step diagnostics of the retired runner are neither written nor read.
for(const [file,text] of sources)assert.ok(!/run-diagnostics|diagnosticHistory/.test(text),'the run diagnostics are back in src/'+file);
console.log('legacy prediction runner retired: ok ('+retired.length+' names)');
