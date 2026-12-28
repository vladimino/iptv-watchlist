// AIR-1232 (ADR 0318): the built Worker's prediction executor on the fenced-and-flipped schema: off by default, the shadow run writes no prediction, `on` commits through the batch contract. Offline: fake AI and network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {workerBundle} from './worker-bundle.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {readyFilms,runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';

export async function executorCase({file,profileHash}){
 const copy=file+'.executor';fs.copyFileSync(file,copy);
 await runtimeEndToEnd({file:copy,db:d1Standin(copy),profileHash,scenario:async({env})=>{
  readyFilms(copy);
  const {runPredictionExecutorWorkflow}=await import(pathToFileURL(workerBundle().index).href);
  const step={do:async(name,config,work)=>work()};
  const prompts=[];let searches=0,creditsEmpty=false;
  const facts={setup:'A heist',goals:'Steal',events:['plan'],scenes:['vault'],ending:'They escape',tone:'tense',plotMechanics:['heist','not_a_mechanic'],
   execution:{plot_engine:['strong',1],decision_logic:['medium',0],opposition_competence:['none',1],pace:['nonsense',1]},moodLabels:['напряжённый'],strengths:['план'],risks:[],confidence:'high'};
  const prediction={ratingBasis:'Хороший план',probability4PlusBasis:'Вероятно',probability4Plus:1.4,predictedRating:3.8,matchSignals:['heist'],mainRisk:'',moodLabels:[],tasteSignals:[{direction:'supports',signal:'план'}],risks:[],uncertainties:[]};
  env.AI={
   websearch:async()=>{searches++;if(creditsEmpty)return new Response('',{status:402});return Response.json({results:[{url:'https://example.test/a',title:'A',description:'The crew plans a heist.'}]});},
   run:async(model,input)=>{prompts.push(input.messages);return {response:JSON.stringify(input.messages[0].content.startsWith('Извлеки')?facts:prediction),usage:{prompt_tokens:1000,completion_tokens:500}};},
  };
  env.TMDB_API_READ_ACCESS_TOKEN='test';
  const realFetch=globalThis.fetch,agents=[];
  globalThis.fetch=async(input,init)=>{
   const url=String(input?.url??input);
   if(url.startsWith('https://api.themoviedb.org/3/movie/'))return Response.json({belongs_to_collection:{id:7},external_ids:{wikidata_id:'Q1'},original_language:'en'});
   if(url.startsWith('https://www.wikidata.org/')){agents.push(init.headers['User-Agent']);return Response.json({entities:{Q1:{sitelinks:{enwiki:{title:'Some Film'}}}}});}
   if(url.startsWith('https://en.wikipedia.org/'))return Response.json({query:{pages:[{extract:'Plot. '.repeat(700)}]}});
   return realFetch(input,init);
  };
  try{
   const count=table=>Number(sql(copy,'SELECT COUNT(*) n FROM '+table)[0].n),run=payload=>runPredictionExecutorWorkflow(env,payload,step);
   const versions=count('film_prediction_version'),manifests=count('prediction_run_manifest');
   assert.deepEqual(await run({}),{status:'off'},'absent variable');
   env.PREDICTION_EXECUTOR='true';assert.deepEqual(await run({}),{status:'off'},'only shadow and on enable');
   assert.equal(prompts.length+searches,0);

   env.PREDICTION_EXECUTOR='shadow';
   const shadow=await run({size:3});
   assert.equal(shadow.status,'done',JSON.stringify(shadow));
   assert.equal(shadow.results.length,3,JSON.stringify(shadow));
   for(const result of shadow.results){assert.deepEqual([result.failed,result.issues],[null,[]],JSON.stringify(result));assert.deepEqual([result.prediction.predictedRating,result.prediction.probability4Plus],[4,1]);}
   assert.deepEqual(['film_prediction_version','prediction_run_manifest','film_prediction_research','film_tmdb_collection'].map(count),[versions,manifests,0,0],'a shadow run writes no prediction, run, research or series');
   const spent=sql(copy,'SELECT service,calls FROM prediction_spend ORDER BY service').map(row=>[row.service,Number(row.calls)]);
   assert.deepEqual(spent,[['model',6],['search',3]],'what a shadow run costs is recorded');
   assert.ok(agents.length&&agents.every(agent=>agent.includes('github.com/vladimino/iptv-watchlist')&&!agent.includes('@')),'a generic User-Agent');
   assert.ok(!prompts.some(messages=>/predictedRating":3\b/.test(messages[1].content)),'no stored prediction of the target in the prompt');

   env.PREDICTION_EXECUTOR='on';
   const real=await run({size:3,key:'instance-1'});
   assert.equal(real.status,'done',JSON.stringify(real));
   assert.equal(count('film_prediction_version'),versions+3,JSON.stringify(real));
   assert.deepEqual([count('film_prediction_research'),count('film_tmdb_collection')],[3,3]);

   // an empty balance pauses the run: no Film is failed and the lease is given back
   sql(copy,'DELETE FROM film_prediction_research');creditsEmpty=true;
   sql(copy,"INSERT INTO film (id, contract_version, original_title, updated_at) VALUES ('film:7',1,'Film 7','2026-12-15T10:00:00.000Z');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:7','tmdb','7',1,0);INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,genres_json,payload_json,updated_at) VALUES ('film:7',1,2021,100,'A heist.','[\"Drama\"]','{}','2026-12-15T10:00:00.000Z')");
   const failures=()=>count('film_prediction_retry'),failed=failures();
   const broke=await run({size:3,key:'instance-2'});
   assert.deepEqual([broke.status,broke.reason,broke.results],['stopped','quota',[]],JSON.stringify(broke));assert.equal(failures(),failed);
   assert.equal(sql(copy,"SELECT json_extract(document_json,'$.status') s FROM prediction_lease")[0]?.s==='running',false,'the lease is given back');
   creditsEmpty=false;

   sql(copy,"INSERT INTO prediction_spend (month,service,calls,micro_usd,updated_at) VALUES ('2000-01','model',1,1,'2000-01-01T00:00:00.000Z')");
   sql(copy,"UPDATE prediction_spend SET micro_usd=20000000 WHERE service='search'");
   assert.deepEqual(await run({}),{status:'paused',reason:'spend_limit'},'20 USD after the first month');

   // AIR-1231: the backfill has its own variable and reads one bounded page
   assert.deepEqual(await run({task:'collections'}),{status:'off'});
   env.PREDICTION_COLLECTION_BACKFILL='on';
   const page=await run({task:'collections',limit:1});
   assert.deepEqual([page.status,page.written],['more',1],JSON.stringify(page));
  }finally{globalThis.fetch=realFetch;}
 }});
 console.log('film prediction Worker executor: ok');
}
