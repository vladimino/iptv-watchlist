// AIR-712 S2c. Coverage and D6-A qualification over the delivered identity reader. Synthetic fixtures only.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {readPredictionIdentityObservations} from '../src/prediction-identity-reader.js';
import {readPredictionCoverage} from '../src/prediction-coverage-reader.js';
import {readRatings} from '../src/film-aggregate.js';
import {createStatementBudget} from '../src/film-aggregate-resolver.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-coverage-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(schema,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE prediction_domain_authority SET mode='d1', generation=3 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=4 WHERE id=1");
let n=0;
const blank=()=>{const file=path.join(root,'f-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;};
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const AT='2026-11-30T00:00:00.000Z';
const sha256=text=>crypto.createHash('sha256').update(text).digest('hex');
function putDocument(file,key,value){
 const text=JSON.stringify(value),etag=sha256(text);
 sqlite(file,`DELETE FROM ratings_document WHERE key=${q(key)};INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},0,${q(text)},${q(etag)},${q(AT)});`);
}
const record=(factKey,links,extra={})=>({schemaVersion:1,factKey,links:{letterboxd:links.letterboxd??null,tmdb:links.tmdb??null},redirectTo:null,migrating:null,...extra});
const putRecord=(file,factKey,links,extra)=>putDocument(file,'letterboxd/facts/films/'+factKey+'.json',record(factKey,links,extra));
function film(file,id,claims){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
  +claims.map(([scheme,value,trusted=1])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},0);`).join(''));
}
function env(file,{bodies=new Map(),onQuery=null}={}){
 return {DB:d1Standin(file,{onQuery}),BUCKET:{async get(key){const text=bodies.get(key);return text==null?null:{text:async()=>text};}}};
}
async function cover(file,ids,extra){
 const identity=await readPredictionIdentityObservations(env(file,extra),ids);
 return readPredictionCoverage(env(file,extra),identity.results);
}

const empty=blank();
film(empty,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);
putDocument(empty,'letterboxd/facts/links.json',{});
const absent=await cover(empty,['lid-a']);
assert.equal(absent.results[0].read,'incomplete');
assert.equal(absent.results[0].readReason,'seeds_absent');
assert.equal(absent.results[0].write,'first_write');
assert.equal(absent.results[0].basis,'d6a');
assert.equal(absent.results[0].commit,false);
assert.deepEqual(absent.results[0].token.seedAbsent,['letterboxd:lid-a','tmdb:7']);
assert.ok(Array.isArray(absent.results[0].token.identity.facts));

const heldFacts=blank();
film(heldFacts,'film:a',[['letterboxd','lid-a']]);
putDocument(heldFacts,'letterboxd/facts/links.json',{});
const body={ok:true};
const sha=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(body))))].map(b=>b.toString(16).padStart(2,'0')).join('');
sqlite(heldFacts,`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES ('lid-a','enrichment/films/lid-a/predictions.json',${q(sha)},${q(AT)},'{}')`);
const unique=await cover(heldFacts,['lid-a'],{bodies:new Map([['enrichment/films/lid-a/predictions.json',JSON.stringify(body)]])});
assert.equal(unique.results[0].write,'unique_holder');
assert.equal(unique.results[0].basis,'d6a');
assert.equal(unique.results[0].read,'incomplete');

const full=blank();
film(full,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);
putDocument(full,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','tmdb:7':'fact-a'});
putRecord(full,'fact-a',{letterboxd:'lid-a',tmdb:'7'});
const done=await cover(full,['lid-a']);
assert.equal(done.results[0].read,'complete');
assert.equal(done.results[0].write,'first_write');
assert.equal(done.results[0].basis,'coverage_complete');
assert.equal(done.results[0].commit,false);
const g1=await readRatings(d1Standin(full),createStatementBudget(40),{filmId:'film:a'},{storageIds:['lid-a','tmdb_7'],seeds:['letterboxd:lid-a','tmdb:7'],overflow:false});
assert.equal(g1.coverage.status,'complete');

const partial=blank();
film(partial,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);
putDocument(partial,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a'});
putRecord(partial,'fact-a',{letterboxd:'lid-a'});
assert.equal((await cover(partial,['lid-a'])).results[0].readReason,'partial_seeds');

const held=blank();
film(held,'film:a',[['letterboxd','lid-a']]);
sqlite(held,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");
putDocument(held,'letterboxd/facts/links.json',{});
assert.equal((await cover(held,['lid-a'])).results[0].readReason,'ratings_held');

const missing=blank();
film(missing,'film:a',[['letterboxd','lid-a']]);
assert.equal((await cover(missing,['lid-a'])).results[0].readReason,'ratings_unavailable');

const elsewhere=blank();
film(elsewhere,'film:a',[['letterboxd','lid-a']]);
film(elsewhere,'film:other',[['letterboxd','lid-b']]);
putDocument(elsewhere,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','letterboxd:lid-b':'fact-a'});
putRecord(elsewhere,'fact-a',{letterboxd:'lid-a'});
assert.equal((await cover(elsewhere,['lid-a'])).results[0].read,'complete');

const conflict=blank();
film(conflict,'film:a',[['letterboxd','lid-a']]);
film(conflict,'film:other',[['letterboxd','lid-b']]);
film(conflict,'film:third',[['letterboxd','lid-b',0]]);
putDocument(conflict,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','letterboxd:lid-b':'fact-a'});
putRecord(conflict,'fact-a',{letterboxd:'lid-a'});
assert.equal((await cover(conflict,['lid-a'])).results[0].readReason,'unresolved_candidate');

const moved=blank();
film(moved,'film:a',[['letterboxd','lid-a']]);
putDocument(moved,'letterboxd/facts/links.json',{});
let seen=0;
const moving=await cover(moved,['lid-a'],{onQuery:async text=>{
 if(text.includes('ratings_domain_authority')&&++seen===2)sqlite(moved,'UPDATE ratings_domain_authority SET generation=9 WHERE id=1');
}});
assert.equal(moving.results[0].readReason,'ratings_moved');
assert.equal(moving.results[0].write,'none');

const rival=blank();
film(rival,'film:a',[['letterboxd','lid-a']]);
film(rival,'film:other',[['letterboxd','lid-b']]);
putDocument(rival,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','letterboxd:lid-b':'fact-a'});
putRecord(rival,'fact-a',{letterboxd:'lid-a'});
let settlements=0;
const rivalled=await cover(rival,['lid-a'],{onQuery:async text=>{
 if(text.includes('film_external_id')&&text.includes('lid-b')&&++settlements===2)sqlite(rival,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:third','letterboxd','lid-b',0,0)`);
}});
assert.equal(rivalled.results[0].readReason,'ratings_moved');

const hop=blank();
film(hop,'film:a',[['letterboxd','lid-a']]);
putDocument(hop,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','letterboxd:lid-c':'fact-b'});
putRecord(hop,'fact-a',{letterboxd:'lid-a'},{redirectTo:'fact-b'});
putRecord(hop,'fact-b',{letterboxd:'lid-c'});
film(hop,'film:other',[['letterboxd','lid-c']]);
assert.equal((await cover(hop,['lid-a'])).results[0].read,'complete');

const wide=blank();
film(wide,'film:a',[['letterboxd','lid-wide'],['letterboxd','extra-0'],['letterboxd','extra-1'],['letterboxd','extra-2']]);
const links={'letterboxd:lid-wide':'root-0'};
for(let i=0;i<4;i++){
 links['letterboxd:extra-'+i]='root-'+i;
 putRecord(wide,'root-'+i,{letterboxd:'extra-'+i},{redirectTo:'hop-'+i});
 putRecord(wide,'hop-'+i,{letterboxd:'hop-lid-'+i});
 film(wide,'film:x'+i,[['letterboxd','hop-lid-'+i]]);
}
putDocument(wide,'letterboxd/facts/links.json',links);
assert.equal((await cover(wide,['lid-wide'])).results[0].readReason,'discovery_cap');

const many=blank();
const manyLinks={};
for(let i=0;i<65;i++){
 const lid='m'+i, other='o'+i;
 film(many,'film:m'+i,[['letterboxd',lid]]);
 film(many,'film:o'+i,[['letterboxd',other]]);
 manyLinks['letterboxd:'+lid]='fact-'+i;
 manyLinks['letterboxd:'+other]='fact-'+i;
 putRecord(many,'fact-'+i,{letterboxd:lid});
}
putDocument(many,'letterboxd/facts/links.json',manyLinks);
const batch=await cover(many,['m0','m64']);
assert.equal(batch.results[0].read,'complete');
assert.equal(batch.results[1].read,'complete');
assert.equal(batch.results[0].write,'first_write');

const before=process.memoryUsage().heapUsed;
const measured=await cover(many,Array.from({length:8},(_,i)=>'m'+i));
const heap=process.memoryUsage().heapUsed-before;
assert.ok(measured.evidence.statements>0);
assert.ok(measured.results.every(row=>row.read==='complete'&&row.commit===false));
console.log('prediction-coverage-reader ok',{...measured.evidence,heap,films:8});
assert.ok(!fs.readFileSync('src/worker.js','utf8').includes('prediction-coverage-reader'));
assert.ok(!fs.readFileSync('build.mjs','utf8').includes('prediction-coverage-reader'));
