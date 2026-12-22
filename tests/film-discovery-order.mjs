import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// Canonical discovery-order fact: write fences, merge, and the indexed keyset, on the real film table plus the unnumbered DDL.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {DISCOVERY_ORDER_EXPR,DISCOVERY_ORDER_STATE,FILM_DISCOVERY_ORDER_DDL,attributeHistoricalDiscovery,discoveryOrderMergeStatement,discoveryOrderProofDigest,discoveryOrderSql,historicalDiscoveryProofDigest,readDiscoveryOrder,recordDiscoveryOrder} from '../src/film-discovery-order.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-discovery-order-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr||r.stdout);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const vmSteps=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'.stats vmstep\n'+text+';\n',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const m=/VM-steps:\s*(\d+)/.exec(String(r.stdout));assert.ok(m,String(r.stdout));return Number(m[1]);};
const planOf=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+text+';\n',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);return String(r.stdout);};
let n=0;
const BASE=`
CREATE TABLE film (
 id TEXT PRIMARY KEY CHECK (id LIKE 'film:%'),
 contract_version INTEGER NOT NULL,
 canonical_identity TEXT,
 original_title TEXT,
 updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE film_external_id (
 film_id TEXT NOT NULL REFERENCES film(id),
 scheme TEXT NOT NULL,
 value TEXT NOT NULL,
 trusted INTEGER NOT NULL CHECK (trusted IN (0,1)),
 conflicting INTEGER NOT NULL CHECK (conflicting IN (0,1)),
 provenance_json TEXT,
 PRIMARY KEY (film_id,scheme,value)
) STRICT;
CREATE TABLE film_redirect (
 from_id TEXT PRIMARY KEY,
 to_film_id TEXT NOT NULL,
 at TEXT NOT NULL
) STRICT;
CREATE TABLE discovery_authority (
 id INTEGER PRIMARY KEY CHECK (id=1),
 mode TEXT NOT NULL,
 cutover TEXT NOT NULL,
 programme_run_id TEXT,
 generation INTEGER NOT NULL,
 published_programme_run_id TEXT
) STRICT;
CREATE TABLE discovery_lease (
 id INTEGER PRIMARY KEY CHECK (id=1),
 lease_id TEXT,
 expires_at INTEGER NOT NULL,
 programme_run_id TEXT
) STRICT;
INSERT INTO discovery_authority (id,mode,cutover,programme_run_id,generation) VALUES (1,'d1','open','run-1',4);
INSERT INTO discovery_lease (id,lease_id,expires_at,programme_run_id) VALUES (1,'lease-1',9000000000000,'run-1');
CREATE TABLE discovery_transfer (
 id INTEGER PRIMARY KEY CHECK (id=1),
 state TEXT NOT NULL,
 programme_run_id TEXT,
 batches INTEGER NOT NULL
) STRICT;
INSERT INTO discovery_transfer (id,state,programme_run_id,batches) VALUES (1,'committed','run-1',1);
CREATE TABLE film_person_authority (
 id INTEGER PRIMARY KEY CHECK (id=1),
 mode TEXT NOT NULL,
 cutover TEXT NOT NULL,
 generation INTEGER NOT NULL
) STRICT;
INSERT INTO film_person_authority (id,mode,cutover,generation) VALUES (1,'d1','open',2);
CREATE TABLE discovery_admission (
 film_id TEXT PRIMARY KEY,
 tmdb_id TEXT NOT NULL,
 media_kind TEXT NOT NULL,
 canonical_identity TEXT NOT NULL,
 observation_key TEXT,
 programme_run_id TEXT,
 generation INTEGER NOT NULL,
 state TEXT NOT NULL,
 payload_json TEXT NOT NULL
) STRICT;
`;
const fresh=(ddl=true)=>{
 const file=path.join(root,'f-'+(n++)+'.sqlite');
 sqlite(file,BASE+(ddl?FILM_DISCOVERY_ORDER_DDL:''));
 return file;
};
const envOf=file=>({DB:d1Standin(file)});
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const insert=(file,id,{ms=null,source=null,generation=null,programme=null,digest=null}={})=>{
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at,discovered_at_ms,discovery_source,discovery_generation,discovery_programme_run_id,discovery_proof_digest) VALUES (${q(id)},1,'t',${ms==null?'NULL':ms},${source==null?'NULL':q(source)},${generation==null?'NULL':generation},${programme==null?'NULL':q(programme)},${digest==null?'NULL':q(digest)})`);
};
const fact=(file,id)=>rows(file,`SELECT discovered_at_ms,discovery_source,discovery_generation,discovery_programme_run_id,discovery_proof_digest FROM film WHERE id=${q(id)}`)[0];
const code=async promise=>{try{await promise;assert.fail('expected a refusal');}catch(error){return error.code;}};
const hex=digit=>digit.repeat(64);
async function proof(over={}){
 const input={filmId:'film:tmdb:1',discoveredAtMs:1_700_000_000_000,generation:4,programmeRunId:'run-1',tmdbId:1,mediaKind:'movie',observationKey:'obs-1',leaseId:'lease-1',...over};
 if(!Object.prototype.hasOwnProperty.call(over,'proofDigest'))input.proofDigest=await discoveryOrderProofDigest(input);
 return input;
}
function admit(file,{filmId='film:tmdb:1',tmdbId=1,mediaKind='movie',ms=1_700_000_000_000,observationKey='obs-1',generation=4,programme='run-1'}={}){
 const catalog=(mediaKind==='tv'?'tmdb_tv_':'tmdb_')+tmdbId;
 const canon=(mediaKind==='tv'?'tmdb_tv:':'tmdb:')+tmdbId;
 const scheme=mediaKind==='tv'?'tmdb_tv':'tmdb';
 const iso=new Date(ms).toISOString();
 sqlite(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(filmId)},${q(scheme)},${q(String(tmdbId))},1,0)`);
 sqlite(file,`INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES (${q(catalog)},${q(String(tmdbId))},${q(mediaKind)},${q(canon)},${observationKey==null?'NULL':q(observationKey)},${q(programme)},${generation},'current',${q(JSON.stringify({discoveredAt:iso}))})`);
}

assert.deepEqual(fs.readdirSync('migrations').filter(name=>name.endsWith('.sql')&&fs.readFileSync('migrations/'+name,'utf8').includes('film_discovery_order')),['0078_film_discovery_order.sql']);
for(const file of ['src/discovery.js','src/discovery-authority.js','src/worker.js'])assert.equal(fs.readFileSync(file,'utf8').includes('film-discovery-order'),false,file+' does not call the writer');
const source=fs.readFileSync('src/film-discovery-order.js','utf8');
assert.equal((source.match(/Date\.now\(/g)||[]).length,1,'lease expiry uses the discovery fence clock once');
assert.equal(/new Date\(\)/.test(source),false,'the stored instant is not the wall clock');
assert.equal(/Date\.parse/.test(source),false);
assert.equal(/film_lid_admission|admitted_at|need_arose|model_input/.test(source),false,'the fact is independent of admission, need and eligibility');
assert.match(fs.readFileSync('src/canonical-mutations.js','utf8'),/discoveryOrderMergeStatement\(db,from,to\)/);

// 1. A source-bound discovery, replay, a later proof, and a stale source.
{
 const file=fresh();
 insert(file,'film:tmdb:1');
 admit(file);
 const env=envOf(file);
 const first=await proof();
 const wrote=await recordDiscoveryOrder(env,first);
 assert.equal(wrote.outcome,'written');assert.equal(wrote.discoveredAtMs,1_700_000_000_000);
 assert.deepEqual(fact(file,'film:tmdb:1'),{discovered_at_ms:1_700_000_000_000,discovery_source:'discovery',discovery_generation:4,discovery_programme_run_id:'run-1',discovery_proof_digest:first.proofDigest});
 const again=await recordDiscoveryOrder(env,await proof());
 assert.equal(again.outcome,'replay');assert.equal(again.written,false);
 const earlierMs=1_600_000_000_000;
 sqlite(file,`UPDATE discovery_admission SET payload_json=${q(JSON.stringify({discoveredAt:new Date(earlierMs).toISOString()}))} WHERE film_id='tmdb_1'`);
 const earlier=await recordDiscoveryOrder(env,await proof({discoveredAtMs:earlierMs}));
 assert.equal(earlier.outcome,'conflict');assert.equal(earlier.discoveredAtMs,1_700_000_000_000);
 assert.equal(fact(file,'film:tmdb:1').discovery_proof_digest,first.proofDigest);
 sqlite(file,`UPDATE discovery_admission SET payload_json=${q(JSON.stringify({discoveredAt:new Date(1_700_000_000_000).toISOString()}))} WHERE film_id='tmdb_1'`);
 for(const bad of [
  {generation:3},
  {programmeRunId:'run-0'},
  {generation:5,programmeRunId:'run-2'},
 ]){
  const before=JSON.stringify(fact(file,'film:tmdb:1'));
  assert.equal(await code(recordDiscoveryOrder(env,await proof({filmId:'film:tmdb:2',...bad}))),'film_discovery_stale_source',JSON.stringify(bad));
  assert.equal(JSON.stringify(fact(file,'film:tmdb:1')),before);
 }
 insert(file,'film:tmdb:2');
 sqlite(file,"UPDATE discovery_authority SET cutover='held'");
 assert.equal(await code(recordDiscoveryOrder(env,await proof({filmId:'film:tmdb:2'}))),'film_discovery_stale_source');
 sqlite(file,"UPDATE discovery_authority SET cutover='open', mode='r2'");
 assert.equal(await code(recordDiscoveryOrder(env,await proof({filmId:'film:tmdb:2'}))),'film_discovery_stale_source');
 sqlite(file,"UPDATE discovery_authority SET mode='d1'");
 sqlite(file,"UPDATE discovery_lease SET programme_run_id='other'");
 assert.equal(await code(recordDiscoveryOrder(env,await proof({filmId:'film:tmdb:2'}))),'film_discovery_stale_source');
 assert.equal(fact(file,'film:tmdb:2').discovered_at_ms,null);
}
// 1b. The lease holder, the transfer, the admission witness and the Film authority are part of the write.
{
 const file=fresh();
 insert(file,'film:tmdb:1');
 admit(file);
 const env=envOf(file);
 const before=()=>fact(file,'film:tmdb:1').discovered_at_ms;
 sqlite(file,"UPDATE discovery_lease SET expires_at=0");
 assert.equal(await code(recordDiscoveryOrder(env,await proof())),'film_discovery_stale_source');
 sqlite(file,"UPDATE discovery_lease SET expires_at=9000000000000, lease_id=NULL");
 assert.equal(await code(recordDiscoveryOrder(env,await proof())),'film_discovery_stale_source');
 sqlite(file,"UPDATE discovery_lease SET lease_id='replaced'");
 assert.equal(await code(recordDiscoveryOrder(env,await proof())),'film_discovery_stale_source');
 sqlite(file,"UPDATE discovery_lease SET lease_id='lease-1'");
 sqlite(file,"UPDATE discovery_transfer SET state='loading'");
 assert.equal(await code(recordDiscoveryOrder(env,await proof())),'film_discovery_stale_source');
 sqlite(file,"UPDATE discovery_transfer SET state='committed'");
 sqlite(file,"UPDATE discovery_authority SET generation=9");
 assert.equal(await code(recordDiscoveryOrder(env,await proof())),'film_discovery_stale_source');
 sqlite(file,"UPDATE discovery_authority SET generation=4");
 sqlite(file,"UPDATE discovery_admission SET generation=8 WHERE film_id='tmdb_1'");
 assert.equal(await code(recordDiscoveryOrder(env,await proof())),'film_discovery_unproven');
 sqlite(file,"UPDATE discovery_admission SET generation=4, payload_json='{\"discoveredAt\":\"1999-01-01T00:00:00.000Z\"}' WHERE film_id='tmdb_1'");
 assert.equal(await code(recordDiscoveryOrder(env,await proof())),'film_discovery_unproven');
 sqlite(file,`UPDATE discovery_admission SET payload_json=${q(JSON.stringify({discoveredAt:new Date(1_700_000_000_000).toISOString()}))} WHERE film_id='tmdb_1'`);
 sqlite(file,"DELETE FROM film_external_id WHERE film_id='film:tmdb:1'");
 assert.equal(await code(recordDiscoveryOrder(env,await proof())),'film_discovery_unproven');
 sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:1','tmdb','1',1,0)");
 assert.equal(await code(recordDiscoveryOrder(env,await proof({proofDigest:hex('a')}))),'film_discovery_unproven');
 sqlite(file,"UPDATE film_person_authority SET cutover='held'");
 assert.equal(await code(recordDiscoveryOrder(env,await proof())),'film_person_held');
 sqlite(file,"UPDATE film_person_authority SET mode='r2', cutover='open'");
 assert.equal(await code(recordDiscoveryOrder(env,await proof())),'film_person_not_open');
 sqlite(file,"UPDATE film_person_authority SET mode='d1', cutover='open'");
 assert.equal(before(),null);
 const wrote=await recordDiscoveryOrder(env,await proof());
 assert.equal(wrote.outcome,'written');
}
// 2. Unknown, invalid and substituted clocks write nothing. A redirect and a missing Film refuse.
{
 const file=fresh();
 insert(file,'film:tmdb:1');
 const env=envOf(file);
 const base={filmId:'film:tmdb:1',discoveredAtMs:1_700_000_000_000,generation:4,programmeRunId:'run-1',tmdbId:1,mediaKind:'movie',observationKey:'obs-1',leaseId:'lease-1',proofDigest:hex('a')};
 for(const input of [
  {...base,discoveredAtMs:0},
  {...base,discoveredAtMs:-5},
  {...base,discoveredAtMs:1.5},
  {...base,discoveredAtMs:Number.NaN},
  {...base,discoveredAtMs:'2020-01-01T00:00:00.000Z'},
  {...base,proofDigest:'ZZ'.repeat(32)},
  {...base,admittedAtMs:1_700_000_000_000},
  {...base,needAroseAt:1},
  {...base,discoveredAt:'2020-01-01T00:00:00.000Z'},
  {filmId:'film:tmdb:1',discoveredAtMs:1_700_000_000_000,generation:4,programmeRunId:'run-1'},
 ])assert.equal(await code(recordDiscoveryOrder(env,input)),'film_discovery_invalid',JSON.stringify(input));
 assert.equal(fact(file,'film:tmdb:1').discovered_at_ms,null);
 assert.equal(await code(recordDiscoveryOrder(env,await proof({filmId:'film:missing'}))),'film_discovery_unknown_film');
 admit(file);
 sqlite(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:1','film:survivor','t')");
 assert.equal(await code(recordDiscoveryOrder(env,await proof())),'film_discovery_redirect');
 assert.equal(fact(file,'film:tmdb:1').discovered_at_ms,null);
 const bare=fresh(false);
 insertBare(bare,'film:bare');
 assert.equal(await code(recordDiscoveryOrder(envOf(bare),await proof({filmId:'film:bare'}))),'film_discovery_schema');
}
function insertBare(file,id){sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,'t')`);}

// 3. Historical attribution binds the Film, the instant and an evidence key. It stores no live generation. A later discovery does not replace it.
{
 const file=fresh();
 insert(file,'film:lb:1');
 const env=envOf(file);
 const historical=async (ms,evidenceKey,over={})=>({filmId:'film:lb:1',discoveredAtMs:ms,proofDigest:await historicalDiscoveryProofDigest({filmId:'film:lb:1',discoveredAtMs:ms,evidenceKey}),attribution:{proven:true,evidenceKey},...over});
 assert.equal(await code(attributeHistoricalDiscovery(env,{filmId:'film:lb:1',discoveredAtMs:1_500_000_000_000,proofDigest:hex('c'),attribution:{proven:false,evidenceKey:'evidence:lb'}})),'film_discovery_unproven');
 assert.equal(await code(attributeHistoricalDiscovery(env,{filmId:'film:lb:1',discoveredAtMs:1_500_000_000_000,proofDigest:hex('c'),attribution:{proven:true,evidenceKey:'evidence:lb',guess:true}})),'film_discovery_unproven');
 assert.equal(await code(attributeHistoricalDiscovery(env,{filmId:'film:lb:1',discoveredAtMs:1_500_000_000_000,proofDigest:hex('c'),attribution:{proven:true}})),'film_discovery_invalid');
 assert.equal(await code(attributeHistoricalDiscovery(env,{...(await historical(1_500_000_000_000,'evidence:lb')),proofDigest:hex('c')})),'film_discovery_unproven');
 assert.equal(await code(attributeHistoricalDiscovery(env,{...(await historical(1_500_000_000_000,'evidence:lb')),generation:2,programmeRunId:'old-run'})),'film_discovery_invalid');
 assert.equal(fact(file,'film:lb:1').discovered_at_ms,null);
 const attributed=await attributeHistoricalDiscovery(env,await historical(1_500_000_000_000,'evidence:lb'));
 assert.equal(attributed.outcome,'written');assert.equal(attributed.source,'historical');
 assert.equal(fact(file,'film:lb:1').discovery_generation,null);
 assert.equal(fact(file,'film:lb:1').discovery_programme_run_id,null);
 const later=await attributeHistoricalDiscovery(env,await historical(1_800_000_000_000,'evidence:later'));
 assert.equal(later.outcome,'kept');assert.equal(fact(file,'film:lb:1').discovered_at_ms,1_500_000_000_000);
 const same=await attributeHistoricalDiscovery(env,await historical(1_500_000_000_000,'evidence:lb'));
 assert.equal(same.outcome,'replay');
 const earlier=await attributeHistoricalDiscovery(env,await historical(1_400_000_000_000,'evidence:earlier'));
 assert.equal(earlier.outcome,'written');
 assert.equal(fact(file,'film:lb:1').discovery_source,'historical');
 assert.equal(fact(file,'film:lb:1').discovery_generation,null);
 sqlite(file,"UPDATE film_person_authority SET cutover='held'");
 assert.equal(await code(attributeHistoricalDiscovery(env,await historical(1_000_000_000_000,'evidence:held'))),'film_person_held');
 sqlite(file,"UPDATE film_person_authority SET cutover='open'");
 admit(file,{filmId:'film:lb:1',tmdbId:7,ms:1_200_000_000_000});
 await recordDiscoveryOrder(env,await proof({filmId:'film:lb:1',tmdbId:7,discoveredAtMs:1_200_000_000_000}));
 assert.equal(fact(file,'film:lb:1').discovery_source,'historical','a source-bound rediscovery does not replace a stored fact');
}

// 4. Letterboxd admission does not create a fact. An external-id retirement does not clear one. A direct 0 is refused by the column.
{
 const file=fresh();
 insert(file,'film:lb:only');
 sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:lb:only','letterboxd','abc',1,0)");
 insert(file,'film:tmdb:9',{ms:1_111,source:'discovery',generation:4,programme:'run-1',digest:hex('a')});
 sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:9','tmdb','9',1,0)");
 sqlite(file,"UPDATE film_external_id SET trusted=0, conflicting=1 WHERE film_id='film:tmdb:9'");
 assert.equal(fact(file,'film:tmdb:9').discovered_at_ms,1_111);
 assert.equal(fact(file,'film:lb:only').discovered_at_ms,null);
 const page=await readDiscoveryOrder(envOf(file),{limit:10});
 assert.deepEqual(page.rows,[
  {filmId:'film:tmdb:9',discoveredMs:1_111,state:'proven'},
  {filmId:'film:lb:only',discoveredMs:0,state:'unknown'},
 ]);
 let refused=false;
 try{sqlite(file,"UPDATE film SET discovered_at_ms=0 WHERE id='film:tmdb:9'");}catch(error){refused=/CHECK/i.test(String(error));}
 assert.equal(refused,true);
 assert.equal(fact(file,'film:tmdb:9').discovered_at_ms,1_111);
}

// 5. Merge keeps the earliest proven provenance. The statement is the one mergeFilms runs.
{
 const file=fresh();
 const digestA=hex('1'),digestB=hex('2');
 insert(file,'film:from',{ms:1_000,source:'discovery',generation:4,programme:'run-1',digest:digestA});
 insert(file,'film:to',{ms:2_000,source:'discovery',generation:4,programme:'run-1',digest:digestB});
 const statement=await discoveryOrderMergeStatement(envOf(file).DB,'film:from','film:to');
 sqlite(file,bind(statement));
 sqlite(file,"DELETE FROM film WHERE id='film:from'");
 assert.deepEqual(fact(file,'film:to'),{discovered_at_ms:1_000,discovery_source:'discovery',discovery_generation:4,discovery_programme_run_id:'run-1',discovery_proof_digest:digestA});
 const equal=fresh();
 insert(equal,'film:from',{ms:1_000,source:'historical',generation:null,programme:null,digest:digestA});
 insert(equal,'film:to',{ms:1_000,source:'discovery',generation:4,programme:'run-1',digest:digestB});
 sqlite(equal,bind(await discoveryOrderMergeStatement(envOf(equal).DB,'film:from','film:to')));
 sqlite(equal,"DELETE FROM film WHERE id='film:from'");
 assert.equal(fact(equal,'film:to').discovery_proof_digest,digestB,'equal proven instants keep the survivor');
 assert.equal(fact(equal,'film:to').discovery_source,'discovery');
 assert.deepEqual((await readDiscoveryOrder(envOf(equal),{limit:10})).rows,[{filmId:'film:to',discoveredMs:1_000,state:'proven'}]);
 const onlyFrom=fresh();
 insert(onlyFrom,'film:from',{ms:3_000,source:'historical',generation:null,programme:null,digest:digestA});
 insert(onlyFrom,'film:to');
 sqlite(onlyFrom,bind(await discoveryOrderMergeStatement(envOf(onlyFrom).DB,'film:from','film:to')));
 assert.equal(fact(onlyFrom,'film:to').discovered_at_ms,3_000);
 assert.equal(fact(onlyFrom,'film:to').discovery_source,'historical');
 const neither=fresh();
 insert(neither,'film:from');insert(neither,'film:to');
 sqlite(neither,bind(await discoveryOrderMergeStatement(envOf(neither).DB,'film:from','film:to')));
 assert.equal(fact(neither,'film:to').discovered_at_ms,null);
 const bare=fresh(false);
 insertBare(bare,'film:from');insertBare(bare,'film:to');
 assert.equal(await discoveryOrderMergeStatement(envOf(bare).DB,'film:from','film:to'),null);
 sqlite(bare,"ALTER TABLE film ADD COLUMN discovered_at_ms INTEGER");
 assert.equal(await code(discoveryOrderMergeStatement(envOf(bare).DB,'film:from','film:to')),'film_discovery_schema');
}
function bind([sql,params]){
 let i=0;
 return sql.replace(/\?/g,()=>{const value=params[i++];if(value==null)return 'NULL';return typeof value==='number'?String(value):q(value);});
}

// 5b. A bare timestamp is unknown. It does not win a merge, and a verified write fills it.
{
 const digestA=hex('1'),digestB=hex('2');
 const merged=async(fromSpec,toSpec)=>{
  const file=fresh();
  insert(file,'film:from',fromSpec);
  insert(file,'film:to',toSpec);
  sqlite(file,bind(await discoveryOrderMergeStatement(envOf(file).DB,'film:from','film:to')));
  sqlite(file,"DELETE FROM film WHERE id='film:from'");
  return {stored:fact(file,'film:to'),page:await readDiscoveryOrder(envOf(file),{limit:10})};
 };
 const bareLoses=await merged({ms:100},{ms:200,source:'historical',generation:null,programme:null,digest:digestB});
 assert.deepEqual(bareLoses.page.rows,[{filmId:'film:to',discoveredMs:200,state:'proven'}]);
 assert.equal(bareLoses.stored.discovery_proof_digest,digestB);
 const provenMoves=await merged({ms:200,source:'historical',generation:null,programme:null,digest:digestA},{ms:100});
 assert.deepEqual(provenMoves.page.rows,[{filmId:'film:to',discoveredMs:200,state:'proven'}]);
 assert.equal(provenMoves.stored.discovery_proof_digest,digestA);
 const live=fresh();
 insert(live,'film:tmdb:1',{ms:100});
 admit(live);
 const wrote=await recordDiscoveryOrder(envOf(live),await proof());
 assert.equal(wrote.outcome,'written');
 assert.equal(fact(live,'film:tmdb:1').discovered_at_ms,1_700_000_000_000);
 assert.equal(fact(live,'film:tmdb:1').discovery_source,'discovery');
 const laterBare=fresh();
 insert(laterBare,'film:tmdb:1',{ms:1_800_000_000_000});
 admit(laterBare);
 const earlierProof=await recordDiscoveryOrder(envOf(laterBare),await proof());
 assert.equal(earlierProof.outcome,'written');
 assert.equal(fact(laterBare,'film:tmdb:1').discovered_at_ms,1_700_000_000_000);
 const historicalFile=fresh();
 insert(historicalFile,'film:lb:1',{ms:100});
 const evidenceKey='evidence:later-than-bare',ms=500;
 const historicalWrote=await attributeHistoricalDiscovery(envOf(historicalFile),{filmId:'film:lb:1',discoveredAtMs:ms,proofDigest:await historicalDiscoveryProofDigest({filmId:'film:lb:1',discoveredAtMs:ms,evidenceKey}),attribution:{proven:true,evidenceKey}});
 assert.equal(historicalWrote.outcome,'written');
 assert.equal(fact(historicalFile,'film:lb:1').discovered_at_ms,500);
 assert.equal(fact(historicalFile,'film:lb:1').discovery_generation,null);
 assert.equal(fact(historicalFile,'film:lb:1').discovery_programme_run_id,null);
 assert.deepEqual((await readDiscoveryOrder(envOf(historicalFile),{limit:10})).rows,[{filmId:'film:lb:1',discoveredMs:500,state:'proven'}]);
 const partialDigest=hex('9'),provenDigest=hex('8');
 const partialSurvivor=await merged({ms:200,source:'historical',generation:null,programme:null,digest:provenDigest},{ms:100,digest:partialDigest});
 assert.deepEqual(partialSurvivor.page.rows,[{filmId:'film:to',discoveredMs:200,state:'proven'}]);
 assert.equal(partialSurvivor.stored.discovery_proof_digest,provenDigest);
 const partials=[
  {ms:100,digest:partialDigest},
  {source:'historical',digest:partialDigest},
  {ms:100,source:'discovery',programme:'run',digest:partialDigest},
 ];
 for(const spec of partials){
  const historicalPartial=fresh();
  insert(historicalPartial,'film:lb:1',spec);
  assert.deepEqual((await readDiscoveryOrder(envOf(historicalPartial),{limit:10})).rows,[{filmId:'film:lb:1',discoveredMs:0,state:'unknown'}],JSON.stringify(spec));
  const evidenceKey='evidence:partial';
  const filled=await attributeHistoricalDiscovery(envOf(historicalPartial),{filmId:'film:lb:1',discoveredAtMs:500,proofDigest:await historicalDiscoveryProofDigest({filmId:'film:lb:1',discoveredAtMs:500,evidenceKey}),attribution:{proven:true,evidenceKey}});
  assert.equal(filled.outcome,'written',JSON.stringify(spec));
  assert.deepEqual((await readDiscoveryOrder(envOf(historicalPartial),{limit:10})).rows,[{filmId:'film:lb:1',discoveredMs:500,state:'proven'}]);
  const livePartial=fresh();
  insert(livePartial,'film:tmdb:1',spec);
  assert.deepEqual((await readDiscoveryOrder(envOf(livePartial),{limit:10})).rows,[{filmId:'film:tmdb:1',discoveredMs:0,state:'unknown'}]);
  admit(livePartial,{ms:500});
  const liveFilled=await recordDiscoveryOrder(envOf(livePartial),await proof({discoveredAtMs:500}));
  assert.equal(liveFilled.outcome,'written',JSON.stringify(spec));
  assert.equal(fact(livePartial,'film:tmdb:1').discovered_at_ms,500);
  assert.equal(fact(livePartial,'film:tmdb:1').discovery_source,'discovery');
 }
}

// 6. Keyset order, including ties and the zero class, matches discoveredAt DESC then film.id ascending.
{
 const file=fresh();
 const specs=[
  {id:'film:b',ms:50},{id:'film:a',ms:50},{id:'film:c',ms:50},
  {id:'film:m',ms:10},{id:'film:z',ms:80},
  {id:'film:n',ms:0},{id:'film:k',ms:0},{id:'film:p',ms:0},
 ];
 for(const spec of specs)insert(file,spec.id,spec.ms?{ms:spec.ms,source:'discovery',generation:4,programme:'run-1',digest:hex('a')}:{});
 const binary=(a,b)=>a.id<b.id?-1:a.id>b.id?1:0;
 const oracle=[...specs].sort((a,b)=>(b.ms-a.ms)||binary(a,b)).map(spec=>({filmId:spec.id,discoveredMs:spec.ms,state:spec.ms>0?'proven':'unknown'}));
 const env=envOf(file);
 const seen=[];
 let after=null;
 for(let step=0;step<20;step++){
  const page=await readDiscoveryOrder(env,{after,limit:3});
  if(!page.rows.length)break;
  seen.push(...page.rows);
  const last=page.rows[page.rows.length-1];
  after={discoveredMs:last.discoveredMs,filmId:last.filmId};
 }
 assert.deepEqual(seen,oracle);
 const mid=oracle[3];
 const suffix=await readDiscoveryOrder(env,{after:{discoveredMs:mid.discoveredMs,filmId:mid.filmId},limit:100});
 assert.deepEqual(suffix.rows,oracle.slice(4));
 assert.equal(await code(readDiscoveryOrder(env,{limit:101})),'film_discovery_bounded');
 assert.equal((await readDiscoveryOrder(envOf(fresh()),{limit:10})).rows.length,0);
 const mixed=fresh();
 const mixedIds=['film:A','film:Z','film:a','film:aB','film:ab','film:z'];
 for(const id of mixedIds)insert(mixed,id);
 const binaryOrder=[...mixedIds].sort();
 const localeOrder=[...mixedIds].sort((a,b)=>a.localeCompare(b,'en'));
 assert.notDeepEqual(binaryOrder,localeOrder,'SQLite BINARY is not localeCompare en');
 const mixedPage=await readDiscoveryOrder(envOf(mixed),{limit:100});
 assert.deepEqual(mixedPage.rows.map(row=>row.filmId),binaryOrder);
 assert.deepEqual(mixedPage.rows.map(row=>row.state),mixedIds.map(()=>'unknown'));
 const deep=await readDiscoveryOrder(envOf(mixed),{after:{discoveredMs:0,filmId:'film:Z'},limit:2});
 assert.deepEqual(deep.rows.map(row=>row.filmId),binaryOrder.slice(binaryOrder.indexOf('film:Z')+1,binaryOrder.indexOf('film:Z')+3));
 const bareTime=fresh();
 insert(bareTime,'film:bare',{ms:5_000});
 const barePage=await readDiscoveryOrder(envOf(bareTime),{limit:10});
 assert.deepEqual(barePage.rows,[{filmId:'film:bare',discoveredMs:0,state:'unknown'}]);
}

// 7. Real index plans and VM steps: early, deep, tie and zero-class pages seek, and do not grow with the catalog.
{
 const expr=DISCOVERY_ORDER_EXPR;
 const stateSql=DISCOVERY_ORDER_STATE;
 const measure=(size)=>{
  const file=fresh();
  // The first 500 ids share one discovery time, every fifth id has no fact, and the rest have distinct times. Both catalog sizes contain the same early tie and the same zero-class page.
  sqlite(file,`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<${size})
   INSERT INTO film (id,contract_version,updated_at,discovered_at_ms,discovery_source,discovery_generation,discovery_programme_run_id,discovery_proof_digest)
   SELECT 'film:'||printf('%05d',i),1,'t',
    CASE WHEN i%5=0 THEN NULL WHEN i<=500 AND i%5=1 THEN 5000000000000 ELSE 9000000000000-i*1000000 END,
    CASE WHEN i%5=0 THEN NULL ELSE 'discovery' END,
    CASE WHEN i%5=0 THEN NULL ELSE 4 END,
    CASE WHEN i%5=0 THEN NULL ELSE 'run-1' END,
    CASE WHEN i%5=0 THEN NULL ELSE ${q(hex('a'))} END
   FROM c`);
  const first=discoveryOrderSql('first').replace('LIMIT ?','LIMIT 100');
  const olderSql=`SELECT id AS film_id, ${expr} AS discovered_ms, ${stateSql} AS state FROM film WHERE ${expr} < 8998500000000 ORDER BY ${expr} DESC, id LIMIT 100`;
  const tieSql=`SELECT id AS film_id, ${expr} AS discovered_ms, ${stateSql} AS state FROM film WHERE ${expr} = 5000000000000 AND id > 'film:00020' ORDER BY id LIMIT 100`;
  const zeroSql=`SELECT id AS film_id, ${expr} AS discovered_ms, ${stateSql} AS state FROM film WHERE ${expr} = 0 AND id > 'film:00100' ORDER BY id LIMIT 100`;
  const offsetSql=`SELECT id FROM film ORDER BY ${expr} DESC, id LIMIT 100 OFFSET ${Math.floor(size*0.75)}`;
  const plans={first:planOf(file,first),older:planOf(file,olderSql),tie:planOf(file,tieSql),zero:planOf(file,zeroSql)};
  for(const [name,text] of Object.entries(plans)){
   assert.match(text,/USING INDEX film_discovery_order/,name+' seeks: '+text);
   assert.equal(/TEMP B-TREE FOR ORDER BY/.test(text),false,name+' does not sort: '+text);
  }
  assert.match(plans.tie,/<expr>=\? AND id>\?/);
  assert.match(plans.zero,/<expr>=\? AND id>\?/);
  assert.match(plans.older,/<expr></);
  return {first:vmSteps(file,first),older:vmSteps(file,olderSql),tie:vmSteps(file,tieSql),zero:vmSteps(file,zeroSql),offset:vmSteps(file,offsetSql)};
 };
 const small=measure(2000),large=measure(8000);
 console.log('discovery order VM steps at 2,000 / 8,000:',JSON.stringify({small,large}));
 for(const key of ['first','older','tie','zero'])assert.ok(large[key]<small[key]*1.5,key+' does not grow with the catalog: '+small[key]+' / '+large[key]);
 assert.ok(large.zero<large.offset,'a zero-class keyset is cheaper than walking an offset: '+large.zero+' vs '+large.offset);
 assert.ok(large.older<large.offset,'a deep keyset is cheaper than walking an offset: '+large.older+' vs '+large.offset);
}

// 8. The real mergeFilms adopts the earlier fact and leaves a Letterboxd Film without one.
{
 const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
 const load=names=>{const file=path.join(root,'chain-'+names.length+'.sqlite');sqlite(file,names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));return file;};
 const before=load(files.filter(name=>Number(name.slice(0,4))<78));
 const template=load(files);
 const {mergeFilms,mutateFilm}=await import('../src/canonical-mutations.js');
 const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1,writes='open' WHERE id=1;";
 const copy=label=>{const file=path.join(root,label+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);return file;};
 const at='2026-12-13T18:00:00.000Z';
 const bare=(()=>{const file=path.join(root,'bare.sqlite');fs.copyFileSync(before,file);sqlite(file,OPEN);return file;})();
 await mutateFilm(envOf(bare),{id:'film:from',expectedRevision:0,at,film:{contractVersion:1,originalTitle:'From',externalIds:[]}});
 await mutateFilm(envOf(bare),{id:'film:to',expectedRevision:0,at,film:{contractVersion:1,originalTitle:'To',externalIds:[]}});
 assert.equal((await mergeFilms(envOf(bare),{from:'film:from',to:'film:to',expected:{from:1,to:1},at,evidence:{verified:true}})).merged,true,'a merge without the columns is unchanged');
 const live=copy('live');
 await mutateFilm(envOf(live),{id:'film:from',expectedRevision:0,at,film:{contractVersion:1,originalTitle:'From',externalIds:[{scheme:'tmdb',value:'1',trusted:true}]}});
 await mutateFilm(envOf(live),{id:'film:to',expectedRevision:0,at,film:{contractVersion:1,originalTitle:'To',externalIds:[{scheme:'tmdb',value:'2',trusted:true}]}});
 await mutateFilm(envOf(live),{id:'film:lb:only',expectedRevision:0,at,film:{contractVersion:1,originalTitle:'Letterboxd',externalIds:[{scheme:'letterboxd',value:'only',trusted:true}]}});
 sqlite(live,`UPDATE film SET discovered_at_ms=1000, discovery_source='discovery', discovery_generation=4, discovery_programme_run_id='run-1', discovery_proof_digest=${q(hex('1'))} WHERE id='film:from'`);
 sqlite(live,`UPDATE film SET discovered_at_ms=3000, discovery_source='discovery', discovery_generation=4, discovery_programme_run_id='run-1', discovery_proof_digest=${q(hex('2'))} WHERE id='film:to'`);
 const merged=await mergeFilms(envOf(live),{from:'film:from',to:'film:to',expected:{from:1,to:1},at,evidence:{verified:true}});
 assert.equal(merged.merged,true);
 assert.deepEqual(fact(live,'film:to'),{discovered_at_ms:1000,discovery_source:'discovery',discovery_generation:4,discovery_programme_run_id:'run-1',discovery_proof_digest:hex('1')});
 assert.equal(rows(live,"SELECT id FROM film WHERE id='film:from'").length,0);
 assert.equal(fact(live,'film:lb:only').discovered_at_ms,null);
 const page=await readDiscoveryOrder(envOf(live),{limit:10});
 assert.deepEqual(page.rows.map(row=>row.filmId),['film:to','film:lb:only']);
 assert.equal(page.rows[1].state,'unknown');
}
console.log('film-discovery-order: ok');
