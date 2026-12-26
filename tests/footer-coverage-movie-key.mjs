// The footer coverage groups records by TMDB movie. On the `film_id` route the Film's prediction is reachable by the movie key even when the record's own id (a Letterboxd slug the Film does not claim) has no
// entry: without that key the Film counted as not predicted. Real key shapes: a Discovery record `tmdb_<n>`, a claimed slug, an unclaimed slug.
import fs from 'node:fs';import vm from 'node:vm';import assert from 'node:assert/strict';import {webcrypto} from 'node:crypto';
const ctx=vm.createContext({Response,Request,URL,Date,Intl,Map,Set,JSON,TextEncoder,crypto:webcrypto,console});
for(const file of ['src/domain/film-person.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),ctx);
const summary=(movieKeys,index)=>{
 ctx.input={report:{films:[{id:'unclaimed-slug',tmdbId:'1',shows:[]},{id:'claimed-slug',tmdbId:'2',shows:[]}]},catalog:{tmdb_3:{id:'tmdb_3',tmdbId:'3',shows:[]},tmdb_4:{id:'tmdb_4',tmdbId:'4',shows:[]}},index,movieKeys};
 return JSON.parse(vm.runInContext("JSON.stringify(canonicalCoverageSummary(input.report,input.catalog,input.index,{},0,{indexed:(item,film)=>!!item?.prediction&&!!film?.id},false,input.movieKeys))",ctx));
};
const p={prediction:{}},index={tmdb_1:p,'claimed-slug':p,tmdb_2:p,tmdb_3:p};
assert.equal(summary(true,index).currentPredictionsTotal,3,'unclaimed slug, claimed slug and Discovery record each count once');
assert.equal(summary(false,index).currentPredictionsTotal,2,'the legacy route is unchanged');
assert.equal(summary(true,index).confirmedFilmsTotal,4);
console.log('footer coverage movie key OK');
