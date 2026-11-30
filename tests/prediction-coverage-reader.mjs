// AIR-712 S2c. Dormant ratings-link coverage and D6-A write qualification. Synthetic fixtures only.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {readPredictionCoverage} from '../src/prediction-coverage-reader.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-coverage-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);};
const AT='2026-11-25T10:00:00.000Z';
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(schema,[
 "UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=4 WHERE id=1",
].join(';\n'));
let n=0;
const blank=()=>{const file=path.join(root,'f-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;};
const sha256=text=>crypto.createHash('sha256').update(text).digest('hex');
function putDocument(file,key,value){
 const text=JSON.stringify(value),etag=sha256(text),parts=[text];
 sqlite(file,`DELETE FROM ratings_document WHERE key=${q(key)};`+parts.map((body,part)=>`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},${part},${q(body)},${q(etag)},${q(AT)});`).join(''));
}
const record=(factKey,links,extra={})=>({schemaVersion:1,factKey,links:{letterboxd:links.letterboxd??null,tmdb:links.tmdb??null},redirectTo:null,migrating:null,...extra});
const putRecord=(file,factKey,links,extra)=>putDocument(file,'letterboxd/facts/films/'+factKey+'.json',record(factKey,links,extra));
const film=(file,id,claims)=>sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});`+claims.map(([scheme,value,trusted=1])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},0);`).join(''));
const obs=(queueId,filmId,authorized,facts=[])=>({queueId,filmId,authorized,identityReady:true,facts});
const one=async (file,item,hook)=> (await readPredictionCoverage({DB:d1Standin(file,hook?{onQuery:hook}:{})},[item])).results[0];

const empty=blank();
putDocument(empty,'letterboxd/facts/links.json',{});
const absent=await one(empty,obs('q1','film:a',['lid-a','tmdb_7']));
assert.equal(absent.read,'incomplete');
assert.equal(absent.readReason,'seeds_absent');
assert.equal(absent.write,'d6a');
assert.deepEqual(absent.token.seedAbsent,['letterboxd:lid-a','tmdb:7']);
assert.equal(absent.token.generation,4);

const heldFacts=blank();
putDocument(heldFacts,'letterboxd/facts/links.json',{});
const unique=await one(heldFacts,obs('q2','film:a',['lid-a'],[{pointer:[{r2Key:'k'}],fingerprint:[],lineage:[]}]));
assert.equal(unique.write,'unique_holder');
assert.equal(unique.read,'incomplete');

const partial=blank();
putDocument(partial,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a'});
putRecord(partial,'fact-a',{letterboxd:'lid-a'});
const part=await one(partial,obs('q3','film:a',['lid-a','tmdb_7']));
assert.equal(part.read,'incomplete');
assert.equal(part.readReason,'partial_seeds');
assert.equal(part.write,'none');

const none=await one(empty,{queueId:'q4',filmId:'film:a',authorized:[],identityReady:true,facts:[]});
assert.equal(none.read,'defer');
assert.equal(none.readReason,'empty_authorized');
assert.equal(none.write,'none');

const held=blank();
sqlite(held,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");
putDocument(held,'letterboxd/facts/links.json',{});
assert.equal((await one(held,obs('q5','film:a',['lid-a']))).readReason,'ratings_held');

const missing=blank();
assert.equal((await one(missing,obs('q6','film:a',['lid-a']))).readReason,'ratings_unavailable');
assert.notEqual((await one(missing,obs('q6','film:a',['lid-a']))).write,'d6a');

const bad=blank();
sqlite(bad,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('letterboxd/facts/links.json',0,'{',${q('b'.repeat(64))},${q(AT)})`);
assert.equal((await one(bad,obs('q7','film:a',['lid-a']))).readReason,'ratings_unavailable');

const full=blank();
putDocument(full,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','tmdb:7':'fact-a'});
putRecord(full,'fact-a',{letterboxd:'lid-a',tmdb:'7'});
const done=await one(full,obs('q8','film:a',['lid-a','tmdb_7']));
assert.equal(done.read,'complete');
assert.equal(done.write,'none');

const elsewhere=blank();
film(elsewhere,'film:other',[['letterboxd','lid-b']]);
putDocument(elsewhere,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','letterboxd:lid-b':'fact-a'});
putRecord(elsewhere,'fact-a',{letterboxd:'lid-a'});
const settled=await one(elsewhere,obs('q9','film:a',['lid-a']));
assert.equal(settled.read,'complete');

const conflict=blank();
film(conflict,'film:other',[['letterboxd','lid-b']]);
film(conflict,'film:third',[['letterboxd','lid-b',0]]);
putDocument(conflict,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','letterboxd:lid-b':'fact-a'});
putRecord(conflict,'fact-a',{letterboxd:'lid-a'});
assert.equal((await one(conflict,obs('q10','film:a',['lid-a']))).readReason,'unresolved_candidate');

const moved=blank();
putDocument(moved,'letterboxd/facts/links.json',{});
let seen=0;
const moving=await one(moved,obs('q11','film:a',['lid-a']),async text=>{
 if(text.includes('ratings_domain_authority')&&++seen===2)sqlite(moved,'UPDATE ratings_domain_authority SET generation=5 WHERE id=1');
});
assert.equal(moving.readReason,'ratings_moved');
assert.equal(moving.write,'none');

const both=blank();
film(both,'film:other',[['letterboxd','lid-b']]);
putDocument(both,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','letterboxd:lid-b':'fact-a','tmdb:9':'fact-b'});
putRecord(both,'fact-a',{letterboxd:'lid-a'});
putRecord(both,'fact-b',{tmdb:'9'});
const batch=await readPredictionCoverage({DB:d1Standin(both)},[
 obs('left','film:a',['lid-a']),
 obs('right','film:b',['tmdb_9']),
]);
assert.equal(batch.results[0].read,'complete');
assert.equal(batch.results[1].read,'complete');
assert.ok(batch.evidence.statements<12);

const unproven=await one(empty,{queueId:'q12',filmId:'film:a',authorized:['lid-a'],identityReady:false,identityReason:'multi_holder',facts:[]});
assert.equal(unproven.readReason,'multi_holder');

assert.ok(!fs.readFileSync('src/worker.js','utf8').includes('prediction-coverage-reader'));
assert.ok(!fs.readFileSync('build.mjs','utf8').includes('prediction-coverage-reader'));
console.log('prediction-coverage-reader ok',batch.evidence);
