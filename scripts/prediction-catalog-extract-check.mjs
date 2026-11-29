// AIR-630: one-statement SQL projection checked against the real catalog parse. Not wired into readCatalog.
// The extract keeps the fields the queue projection and the admission policy read, and reduces `shows` to `start`.
// Usage: node --expose-gc scripts/prediction-catalog-extract-check.mjs
// A local sqlite stand-in. Not a workerd measurement and not a published-generation fixture.
import assert from 'node:assert/strict';
import {flowWorld, sql} from '../tests/prediction-d1-flow-lib.mjs';
const T=Date.now();
const rich=n=>({
 title:n%17===0?'Band: Live in Concert':'Film '+n,original:'Film '+n,
 overview:n%11===0?null:'x'.repeat(600),
 ...(n%13===0?{}:{aliases:['Also '+n]}),
 categories:n%19===0?['Concert']:[],
 genres:n%17===0?['Documentary']:['Drama','Crime'],genreIds:n%17===0?[99]:[18,80],
 year:2000+(n%30),runtime:90+(n%5),catalogOnly:n%23===0,
 actors:Array.from({length:12},(_,i)=>'Actor '+n+' '+i),directors:['Director '+n],
 shows:Array.from({length:6},(_,i)=>({start:T+i*1000,end:T+i*1000+10,channel:'C'+i,channelId:'c'+i,title:'T'+n,programmeId:'p'+n+'_'+i}))
});
const FIELDS=['id','tmdbId','canonicalIdentity','catalogOnly','genres','genreIds','epgLastAiring','discoveredAt','title','original','aliases','overview','synopsis','year','runtime','normalizedTitle','categories'];
const showsSql=`CASE json_type(payload_json,'$.shows') WHEN 'array' THEN (SELECT json_group_array(CASE WHEN json_type(j.value)='object' AND json_type(j.value,'$.start') IS NULL THEN json_object() WHEN json_type(j.value)='object' THEN json_object('start', json_extract(j.value,'$.start')) ELSE j.value END) FROM json_each(payload_json,'$.shows') j) ELSE json_extract(payload_json,'$.shows') END`;
const cols=[...FIELDS.map(name=>`json_type(payload_json,'$.${name}') AS ${name}__t, json_extract(payload_json,'$.${name}') AS ${name}__v`),`json_type(payload_json,'$.shows') AS shows__t, ${showsSql} AS shows__v`];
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
const filmOf=row=>{
 assert.equal(row.payload_valid,1);
 const film={};
 for(const name of [...FIELDS,'shows']){const item=value(row[name+'__t'],row[name+'__v']);if(item!==undefined)film[name]=item;}
 return film;
};
const mib=()=>Math.round((process.memoryUsage().heapUsed+process.memoryUsage().external)/1048576);
const small=await flowWorld({films:40,extra:rich,aux:'d1',policy:true});
const parsed=Object.fromEntries(sql(small.file,"SELECT film_id, payload_json FROM discovery_admission WHERE state='current' ORDER BY film_id").map(row=>[row.film_id,JSON.parse(row.payload_json)]));
for(const row of (await small.db.prepare(EXTRACT).all()).results){
 const film=filmOf(row),full=parsed[row.film_id];
 assert.equal(film.canonicalIdentity,row.canonical_identity,row.film_id);
 assert.equal(String(film.tmdbId),row.tmdb_id,row.film_id);
 assert.equal(JSON.stringify(small.ctx.queueFilmProjection(film)),JSON.stringify(small.ctx.queueFilmProjection(full)),row.film_id);
 assert.equal(small.ctx.policyExcludedPresentedFilm(film),small.ctx.policyExcludedPresentedFilm(full),row.film_id);
}
sql(small.file,"UPDATE discovery_admission SET payload_json='{\"canonicalIdentity\":\"nope\",\"tmdbId\":\"4\"}' WHERE film_id='tmdb_4'");
const mismatched=(await small.db.prepare(EXTRACT).all()).results.find(row=>row.film_id==='tmdb_4');
assert.notEqual(filmOf(mismatched).canonicalIdentity,mismatched.canonical_identity);
sql(small.file,"UPDATE discovery_admission SET payload_json='{' WHERE film_id='tmdb_3'");
assert.equal(sql(small.file,"SELECT json_valid(payload_json) AS v FROM discovery_admission WHERE film_id='tmdb_3'")[0].v,0,'malformed JSON is visible to json_valid');
const BIG=13500;
const w=await flowWorld({films:BIG,extra:rich,aux:'d1',policy:true});
const bytes=sql(w.file,`SELECT sum(length(payload_json)) AS payload, sum(length(json_extract(payload_json,'$.overview'))) AS overview, sum(length(json_extract(payload_json,'$.actors'))) AS actors, sum(length(json_extract(payload_json,'$.shows'))) AS shows, sum(length((${showsSql}))) AS starts FROM discovery_admission WHERE state='current'`)[0];
if(typeof gc==='function')gc();
const base=typeof gc==='function'?mib():null;
const full=await w.db.prepare("SELECT film_id, payload_json, canonical_identity, tmdb_id FROM discovery_admission WHERE state='current' ORDER BY film_id").all();
if(typeof gc==='function')gc();
const fullHeap=typeof gc==='function'?mib():null;
full.results=null;
if(typeof gc==='function')gc();
const mid=typeof gc==='function'?mib():null;
const extracted=await w.db.prepare(EXTRACT).all();
if(typeof gc==='function')gc();
const extractHeap=typeof gc==='function'?mib():null;
assert.equal(extracted.results.length,BIG);
console.log(JSON.stringify({films:BIG,bytes,heap:{base,afterFullPayload:fullHeap,released:mid,afterExtract:extractHeap},checked:'projection and policy parity on 40 films; identity mismatch and invalid JSON detected'}));
