import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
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
 if(text.includes('ratings_document')&&text.includes('letterboxd/facts/links.json')&&++settlements===2){
  sqlite(rival,`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:third',1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:third',1,${q(AT)});INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:third','letterboxd','lid-b',0,0)`);
 }
}});
assert.equal(rivalled.results[0].readReason,'unresolved_candidate');
assert.equal(sqliteSync(['-bail',rival],{input:"SELECT COUNT(*) FROM film_external_id WHERE film_id='film:third';",encoding:'utf8'}).stdout.trim(),'1');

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
const batch=await cover(many,Array.from({length:65},(_,i)=>'m'+i));
assert.equal(batch.results.length,65);
assert.ok(batch.results.every(row=>row.read==='complete'&&row.write==='first_write'&&row.commit===false));

const shared=blank();
film(shared,'film:a',[['letterboxd','s0'],['letterboxd','s1'],['letterboxd','s2'],['letterboxd','s3']]);
film(shared,'film:b',[['letterboxd','sb']]);
const sharedLinks={'letterboxd:sb':'root-b'};
for(let i=0;i<4;i++){
 sharedLinks['letterboxd:s'+i]='root-s'+i;
 putRecord(shared,'root-s'+i,{letterboxd:'s'+i},i===0?{redirectTo:'root-b'}:{});
}
putRecord(shared,'root-b',{letterboxd:'sb'});
putDocument(shared,'letterboxd/facts/links.json',sharedLinks);
const sharedAnswer=await cover(shared,['s0','sb']);
assert.equal(sharedAnswer.results[0].readReason,'discovery_cap');
assert.equal(sharedAnswer.results[1].read,'complete');

const authority=blank();
film(authority,'film:a',[['letterboxd','lid-auth']]);
putDocument(authority,'letterboxd/facts/links.json',{});
let authorityReads=0;
const movedAuthority=await cover(authority,['lid-auth'],{onQuery:async text=>{
 if(text.includes('prediction_domain_authority')&&++authorityReads===3)sqlite(authority,'UPDATE prediction_domain_authority SET generation=9 WHERE id=1');
}});
assert.equal(movedAuthority.results[0].readReason,'identity_moved');
assert.equal(movedAuthority.results[0].write,'none');

const fat=blank();
const fatLinks={};
for(let i=0;i<8;i++){
 film(fat,'film:fat'+i,[['letterboxd','fat'+i]]);
 fatLinks['letterboxd:fat'+i]='fat-fact-'+i;
 putRecord(fat,'fat-fact-'+i,{letterboxd:'fat'+i},{pad:'x'.repeat(8000)});
}
putDocument(fat,'letterboxd/facts/links.json',fatLinks);
const fatAnswer=await cover(fat,Array.from({length:8},(_,i)=>'fat'+i));
assert.ok(fatAnswer.results.every(row=>row.read==='complete'));
assert.equal(fatAnswer.evidence.recordChunkRecords,4);
assert.ok(fatAnswer.evidence.recordChunkBytes>=8000);
assert.ok(fatAnswer.evidence.recordChunkBytes<8000*6);

const before=process.memoryUsage().heapUsed;
let indexReads=0,recordReads=0;
const measured=await cover(many,Array.from({length:65},(_,i)=>'m'+i),{onQuery(text){
 if(text.includes('letterboxd/facts/links.json'))indexReads++;
 if(text.includes('letterboxd/facts/films/'))recordReads++;
}});
const heap=process.memoryUsage().heapUsed-before;
assert.ok(measured.evidence.statements>0);
assert.ok(measured.results.every(row=>row.read==='complete'&&row.commit===false));
console.log('prediction-coverage-reader ok',{...measured.evidence,heap,films:measured.results.length,indexReads,recordReads,fatChunkRecords:fatAnswer.evidence.recordChunkRecords,fatChunkBytes:fatAnswer.evidence.recordChunkBytes});
assert.ok(!fs.readFileSync('src/worker.js','utf8').includes('prediction-coverage-reader'));
assert.ok(!fs.readFileSync('build.mjs','utf8').includes('prediction-coverage-reader'));

// ADR 0162 decision 1: the prediction marker's `writes` column is the import fence of the r2 mode, not a proof version predicate. A flip of it ONLY, between the opening identity read and the
// closing identity read of the coverage, is not a movement; an actual generation movement still is.
{
 const flipped=blank();
 film(flipped,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);
 putDocument(flipped,'letterboxd/facts/links.json',{});
 const opening=await readPredictionIdentityObservations(env(flipped),['lid-a']);
 assert.equal(opening.results[0].status,'ready');
 assert.equal(opening.results[0].token.writes,'open');
 sqlite(flipped,"UPDATE prediction_domain_authority SET writes='held' WHERE id=1");
 const closed=(await readPredictionCoverage(env(flipped),opening.results)).results[0];
 assert.equal(closed.read,'incomplete');
 assert.equal(closed.readReason,'seeds_absent');
 assert.equal(closed.write,'first_write');
 assert.equal(closed.token.identity.writes,'open','the value read at the opening stays on the token as diagnostic data');
 const back=blank();
 film(back,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);
 putDocument(back,'letterboxd/facts/links.json',{});
 sqlite(back,"UPDATE prediction_domain_authority SET writes='held' WHERE id=1");
 const heldOpening=await readPredictionIdentityObservations(env(back),['lid-a']);
 sqlite(back,"UPDATE prediction_domain_authority SET writes='open' WHERE id=1");
 const reopened=(await readPredictionCoverage(env(back),heldOpening.results)).results[0];
 assert.equal(reopened.write,'first_write','a flip back to open is equally not a movement');
 // The actual movements still refuse.
 const moved=blank();
 film(moved,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);
 putDocument(moved,'letterboxd/facts/links.json',{});
 const movedOpening=await readPredictionIdentityObservations(env(moved),['lid-a']);
 sqlite(moved,"UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1");
 const generationMoved=(await readPredictionCoverage(env(moved),movedOpening.results)).results[0];
 assert.equal(generationMoved.readReason,'identity_moved');
 assert.equal(generationMoved.write,'none');
 const profile=blank();
 film(profile,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);
 putDocument(profile,'letterboxd/facts/links.json',{});
 const profileOpening=await readPredictionIdentityObservations(env(profile),['lid-a']);
 sqlite(profile,"UPDATE prediction_domain_authority SET profile_generation=profile_generation+1 WHERE id=1");
 assert.equal((await readPredictionCoverage(env(profile),profileOpening.results)).results[0].readReason,'identity_moved','a profile generation movement is still a movement');
}

console.log('prediction-coverage-reader: ok');
