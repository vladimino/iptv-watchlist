// AIR-921 (ADR 0245 P17e): the static half of the "no reachable new branch" proof shared by the dormant-module tests of P2/P5/P17. Since P17e the read modules ARE in the Worker bundle, so
// "nothing imports it" is replaced by: the module enters only through `scopedPredictionReaders` and the wiring module, the ONE route seam of the bundle is the serving marker seam (legacy while the marker is absent or legacy;
// providers of the runtime assembly), the wiring hands the repository to the readers only as its read projection, and no Worker entry imports the module. The dynamic half (the built dormant bundle
// never reads a `film_prediction_*` table and equals the unwired bundle) is tests/prediction-p17e-bundle.mjs; every route under a non-legacy seam is tests/prediction-p17e-route-sweep.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {PREDICTION_WIRING_LINE} from '../scripts/bundle-scope.mjs';
import {DORMANT_SEAM,MARKER_SEAM,DORMANT_TOKEN,REPOSITORY_READ_METHODS,readOnlyRepository} from '../src/film-prediction-wiring.js';

export const BUNDLE_ENTRANCES=Object.freeze(['src/film-prediction-wiring.js','src/film-prediction-runtime.js','scripts/bundle-scope.mjs']);
// Offline measurement tools that import a dormant module to seed or drive synthetic fixtures. They are never part of the Worker bundle: each must stay outside the closure of every Worker entry (below).
export const OFFLINE_TOOLS=Object.freeze(['scripts/footer-memory-profile.mjs','scripts/air-854-availability-providers-workerd.mjs']);

const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name)):/\.(js|mjs)$/.test(e.name)?[path.join(dir,e.name)]:[]);
const closure=entry=>{const seen=new Set(),stack=[entry];while(stack.length){const file=stack.pop();if(seen.has(file)||!file||!fs.existsSync(file))continue;seen.add(file);for(const m of fs.readFileSync(file,'utf8').matchAll(/(?:from\s*|import\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g))stack.push(path.normalize(path.join(path.dirname(file),m[1])));}return seen;};

// `module` is the repository path of the dormant module; `allowed` the files that already named it before P17e.
export async function assertBundleReachability(module,{allowed=[]}={}){
 const base=path.basename(module,'.js');
 const namers=[...walk('src'),...walk('scripts'),'build.mjs'].filter(f=>f!==module&&!/test-classification/.test(f)&&fs.readFileSync(f,'utf8').includes(base));
 assert.deepEqual(namers.filter(f=>!allowed.includes(f)&&!BUNDLE_ENTRANCES.includes(f)&&!OFFLINE_TOOLS.includes(f)),[],module+': named only by its pre-P17e readers and the P17e bundle entrances');
 for(const entry of ['src/worker.js','src/workflow-entry.js'].filter(f=>fs.existsSync(f))){const reached=closure(entry);assert.ok(!reached.has(module),entry+' does not import '+module);for(const tool of OFFLINE_TOOLS)assert.ok(!reached.has(tool),entry+' does not import the offline tool '+tool);}
 const scope=fs.readFileSync('scripts/bundle-scope.mjs','utf8');
 const readers=scope.slice(scope.indexOf('export function scopedPredictionReaders('));
 const body=readers.slice(0,readers.indexOf('\n}\n')+2);
 assert.ok(body.includes(module),module+' is scoped by scopedPredictionReaders');
 assert.ok(!scope.replace(body,'').includes("'"+module+"'"),module+' is scoped nowhere else in the bundle');
 assert.ok(!fs.readFileSync('build.mjs','utf8').includes(base),'build.mjs names no prediction reader module directly');
 // The ONE seam of the bundle is the persisted serving marker, completed with the runtime providers (P11a W5); the dormant seam stays the offline default.
 assert.match(PREDICTION_WIRING_LINE,/createPredictionWiring\(\{\.\.\.FilmPredictionWiring\.MARKER_SEAM,\.\.\.predictionSeamProviders\(\)\}\)/);
 assert.deepEqual(await MARKER_SEAM.route({}),{route:'legacy',token:'serving:0'});
 assert.deepEqual(await DORMANT_SEAM.route(),{route:'legacy',token:DORMANT_TOKEN});
 assert.equal(DORMANT_SEAM.planner,null);assert.equal(DORMANT_SEAM.context,null);assert.equal(DORMANT_SEAM.recovery,null);
 // The readers get the repository only as its read projection.
 const projected=readOnlyRepository({prepare:()=>{throw new Error('no read here');},batch:()=>{throw new Error('no read here');}});
 assert.deepEqual(Object.keys(projected).sort(),[...REPOSITORY_READ_METHODS].sort());
 assert.ok(Object.keys(projected).every(name=>/^read/.test(name))&&Object.isFrozen(projected));
 const wiring=fs.readFileSync('src/film-prediction-wiring.js','utf8').replace(/\/\/.*$/gm,'');
 assert.doesNotMatch(wiring,/commit\w*\(|\.put\(|\.delete\(|fetch\(|\b(INSERT|UPDATE|DELETE)\b/,'the wiring writes nothing');
}
