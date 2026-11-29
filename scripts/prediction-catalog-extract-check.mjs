// AIR-630: offline check of a one-statement SQL catalog extract. Production `readCatalog` is not modified.
// The extract is installed only in this process, by wrapping `DiscoveryAuthority.routeRead` for `discovered-films.json`.
// Usage: node --expose-gc scripts/prediction-catalog-extract-check.mjs
// Two reconciles of one 13,500-film fixture (payload parse, then the extract), plus a 40-film policy check and a malformed-row check.
// MiB are heapUsed + external. `forced` runs gc() at each sample. Samples are not a total peak and not a workerd bound.
import assert from 'node:assert/strict';
import * as Authority from '../src/discovery-authority.js';
import * as PredictionD1 from '../src/prediction-d1.js';
import {flowWorld, sql} from '../tests/prediction-d1-flow-lib.mjs';
if(typeof gc!=='function')throw new Error('run with --expose-gc');
const T=Date.now(),BIG=13500,EVERY=1500;
const liveRich=n=>({genres:['Drama','Crime','Thriller'],actors:Array.from({length:12},(_,i)=>'Actor Name '+n+' '+i),directors:['Director '+n],overview:'x'.repeat(600),shows:Array.from({length:6},(_,i)=>({start:T+(n%9-3)*36e5*(i+1),end:T+i*36e5+72e5,channel:'Channel '+i,channelId:'ch'+i,title:'Film title '+n,programmeId:'prog'+n+'_'+i}))});
const policyRich=n=>({
 title:n%17===0?'Band: Live in Concert':'Film '+n,original:'Film '+n,
 overview:n%11===0?null:'x'.repeat(40),
 ...(n%13===0?{}:{aliases:['Also '+n]}),
 categories:n%19===0?['Concert']:[],
 genres:n%17===0?['Documentary']:['Drama'],genreIds:n%17===0?[99]:[18],
 year:2000,runtime:90,catalogOnly:n%23===0,
 shows:[{start:T+n,channel:'c',programmeId:'p'+n}]
});
const FIELDS=['id','tmdbId','canonicalIdentity','catalogOnly','genres','genreIds','epgLastAiring','discoveredAt','title','original','aliases','overview','synopsis','year','runtime','normalizedTitle','categories'];
const showsSql=`CASE json_type(payload_json,'$.shows') WHEN 'array' THEN (SELECT json_group_array(CASE WHEN json_type(j.value)='object' AND json_type(j.value,'$.start') IS NULL THEN json_object() WHEN json_type(j.value)='object' THEN json_object('start', json_extract(j.value,'$.start')) ELSE j.value END) FROM json_each(payload_json,'$.shows') j) ELSE json_extract(payload_json,'$.shows') END`;
const cols=[...FIELDS.map(name=>`json_type(payload_json,'$.${name}') AS "${name}__t", json_extract(payload_json,'$.${name}') AS "${name}__v"`),`json_type(payload_json,'$.shows') AS "shows__t", ${showsSql} AS "shows__v"`];
const EXTRACT=`SELECT film_id, canonical_identity, tmdb_id, json_valid(payload_json) AS payload_valid, ${cols.join(', ')} FROM discovery_admission WHERE state='current' ORDER BY film_id`;
const value=(type,raw)=>{
 if(type==null)return undefined;
 if(type==='null')return null;
 if(type==='true')return true;
 if(type==='false')return false;
 if(type==='array'||type==='object')return JSON.parse(raw);
 if(type==='integer'||type==='real')return typeof raw==='number'?raw:Number(raw);
 return raw;
};
const filmOf=row=>{const film={};for(const name of [...FIELDS,'shows']){const item=value(row[name+'__t'],row[name+'__v']);if(item!==undefined)film[name]=item;}return film;};
const refuse=(code)=>{const error=new Error(code);error.code=code;throw error;};
let extractOn=false;
const arm=w=>{const ns=w.ctx.DiscoveryAuthority;w.ctx.DiscoveryAuthority=new Proxy(ns,{get(target,prop,receiver){if(prop==='routeRead')return (env,key,options)=>extractOn&&(key==='epg/discovered-films.json'||String(key).endsWith('/discovered-films.json'))?extractRead(env,key,options):target.routeRead(env,key,options);return Reflect.get(target,prop,receiver);}});};
async function extractRead(env,key,options){
 const opened=await Authority.readAuthority(env);
 if(!opened.ready)return {handled:false};
 const rows=await env.DB.prepare(EXTRACT).all();
 const project=typeof options?.project==='function'?options.project:null,catalog={};
 for(const row of rows.results){
  if(row.payload_valid!==1)refuse('discovery_unavailable');
  const film=filmOf(row);
  if(film.canonicalIdentity!==row.canonical_identity||String(film.tmdbId)!==row.tmdb_id)refuse('discovery_unavailable');
  if(project){const item=project(film);if(item!==undefined)catalog[row.film_id]=item;}
  else catalog[row.film_id]=film;
 }
 const closed=await Authority.readAuthority(env);
 if(closed.programmeRunId!==opened.programmeRunId||closed.generation!==opened.generation||closed.transfer!==opened.transfer)refuse('discovery_fence');
 return {handled:true,value:catalog};
};
const mib=()=>{gc();return Math.round((process.memoryUsage().heapUsed+process.memoryUsage().external)/1048576);};
async function reconcile(kind,extra,films){
 const w=await flowWorld({films,extra,aux:'d1',policy:true});arm(w);
 let k=0;const pts=[];const orig=w.ctx.queueFilmProjection;
 w.ctx.queueFilmProjection=film=>{if(k++%EVERY===0)pts.push([k,mib()]);return orig(film);};
 let catalogReads=0;w.hooks.query=text=>{if(/FROM discovery_admission WHERE state='current' ORDER BY film_id/.test(text))catalogReads++;};
 extractOn=kind==='extract';
 const log=console.log;console.log=()=>{};
 gc();const base=mib();
 let res;try{res=await w.api('queue/reconcile',{});}finally{console.log=log;extractOn=false;}
 return {w,res,k,pts,base,catalogReads,max:pts.reduce((m,p)=>Math.max(m,p[1]),0)};
}
const queueOf=async w=>{const q=(await PredictionD1.openQueue(w.env)).queue;return {pending:q.pending,hot:q.hotPending,cold:q.coldPending,hotCount:q.hotCount,coldCount:q.coldCount,programmeRunId:q.programmeRunId};};

const small=await flowWorld({films:40,extra:policyRich,aux:'d1',policy:true});arm(small);
const rows=(await small.db.prepare(EXTRACT).all()).results;
assert.equal(rows.length,40,'the extract returns every current row');
let excluded=0,included=0;
for(const row of rows){
 const film=filmOf(row),full=JSON.parse(sql(small.file,"SELECT payload_json AS p FROM discovery_admission WHERE film_id='"+row.film_id+"'")[0].p);
 assert.equal(film.canonicalIdentity,row.canonical_identity);
 assert.equal(JSON.stringify(small.ctx.queueFilmProjection(film)),JSON.stringify(small.ctx.queueFilmProjection(full)),row.film_id);
 const policy=small.ctx.policyExcludedPresentedFilm(film);
 assert.equal(policy,small.ctx.policyExcludedPresentedFilm(full),row.film_id);
 if(policy)excluded++;else included++;
}
assert.equal(small.ctx.policyExcludedPresentedFilm(filmOf(rows.find(row=>row.film_id==='tmdb_17'))),true,'tmdb_17 is a documentary and excluded');
assert.equal(small.ctx.policyExcludedPresentedFilm(filmOf(rows.find(row=>row.film_id==='tmdb_1'))),false,'tmdb_1 is admitted');
assert.ok(excluded>=1&&included>=1,'both outcomes occur');
const observed=sql(small.file,"SELECT canonical_identity AS columnId, json_extract(payload_json,'$.canonicalIdentity') AS payloadId FROM discovery_admission WHERE film_id='tmdb_4'")[0];
sql(small.file,"UPDATE discovery_admission SET payload_json='{\"canonicalIdentity\":\"nope\",\"tmdbId\":\"4\"}' WHERE film_id='tmdb_4'");
const after=sql(small.file,"SELECT canonical_identity AS columnId, json_extract(payload_json,'$.canonicalIdentity') AS payloadId FROM discovery_admission WHERE film_id='tmdb_4'")[0];
assert.equal(observed.columnId,observed.payloadId,'before the edit the payload identity matches the row');
assert.equal(after.columnId,'tmdb:4');assert.equal(after.payloadId,'nope','the mismatch is visible before the reader runs');
extractOn=true;
const mismatch=await small.api('queue/reconcile',{});
extractOn=false;
assert.equal(mismatch.status,502);assert.equal(mismatch.data.error,'discovery_unavailable','the reader refuses the mismatch with the catalog code');
sql(small.file,"UPDATE discovery_admission SET payload_json='{' WHERE film_id='tmdb_3'");
const attempt=async text=>{try{await small.db.prepare(text).all();return null;}catch(error){return String(error.message);}};
const where=" FROM discovery_admission WHERE film_id='tmdb_3'";
const failures={
 json_valid:await attempt('SELECT json_valid(payload_json) AS v'+where),
 json_type:await attempt("SELECT json_type(payload_json,'$.id') AS t"+where),
 json_extract:await attempt("SELECT json_extract(payload_json,'$.id') AS v"+where),
 json_each:await attempt('SELECT '+showsSql+where),
 extract:await attempt(EXTRACT.replace("state='current'","film_id='tmdb_3'"))
};
assert.equal(failures.json_valid,null,'json_valid answers');
assert.equal(sql(small.file,"SELECT json_valid(payload_json) AS v FROM discovery_admission WHERE film_id='tmdb_3'")[0].v,0);
assert.ok(failures.extract&&/malformed JSON/.test(failures.extract),'the full extract statement throws');
extractOn=true;
let malformed;try{malformed=await small.api('queue/reconcile',{});}finally{extractOn=false;}
assert.equal(malformed.status,502);
assert.notEqual(malformed.data.error,'discovery_unavailable','the sqlite failure is not the reader\'s typed refusal');
assert.match(malformed.data.error,/malformed JSON/);

const payload=await reconcile('payload',liveRich,BIG);
const extracted=await reconcile('extract',liveRich,BIG);
for(const run of [payload,extracted]){
 assert.equal(run.res.status,200,run.res.status+' '+JSON.stringify(run.res.data));
 assert.equal(run.k,BIG);assert.equal(run.catalogReads,1);
}
const a=await queueOf(payload.w),b=await queueOf(extracted.w);
assert.deepEqual(a,b,'the persisted queues match, including order');
assert.equal(a.pending.length,BIG);assert.equal(a.programmeRunId,'p1');
console.log(JSON.stringify({
 command:'node --expose-gc scripts/prediction-catalog-extract-check.mjs',
 fixture:'13,500 films, live-set rich(), fixed show clock, policy loaded, one reconcile per mode',
 samples:'heapUsed+external MiB at projection calls 1,1501,... after gc(); the maximum is the largest sample, not a measured total peak',
 payload:{base:payload.base,samples:payload.pts,maxSample:payload.max,pending:a.pending.length},
 extract:{base:extracted.base,samples:extracted.pts,maxSample:extracted.max,pending:b.pending.length},
 policy:{rows:40,excluded,included,documentaryExcluded:'tmdb_17',admitted:'tmdb_1'},
 identity:{observedMismatch:{column:after.columnId,payload:after.payloadId},readerRefusal:mismatch.data.error,readerStatus:mismatch.status},
 malformed:{statementErrors:failures,readerStatus:malformed.status,readerError:malformed.data.error}
}));
