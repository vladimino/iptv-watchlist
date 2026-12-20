// AIR-648: the READ-ONLY pre-activation preflight of the internal FilmAggregateV1 route (scripts/film-aggregate-activation-preflight-production.mjs). Offline only: a scratch sqlite database built from
// the real migration chain behind a stub of the D1 REST endpoint; no network, no credential value, no production access.
//  1. arguments (no argument is ever echoed);  2. the exact index definition (0040, 0043);  3. the G1 constants are the aggregate's;
//  4. an open world passes over REST inside its envelope and the report names nothing;
//  5. the STRICT read path over REST: a missing, extra, malformed or unaccounted statement result, an HTTP failure, a missing aggregate or count row, malformed numbers, enumerations and markers are
//     controlled FAILURES of the run, never an empty table and never a pass; a valid answer that says "empty" (an empty record range) is a real result;
//  6. text from the database or the transport never reaches the report or an error;  7. the profile and its lineage;
//  8. route-level blockers versus section-level observations (an unserved marker degrades a section inside a 200 answer, it is not a route refusal);
//  9. the work bound at the read: the one-statement SQL-side size-only measure over a cap + 1 slice, its boundary, growth of the range before the measure, the marker fence around it, the double capture;
// 10. the ledger (reserved before the request, settled against rows_read) and the envelope;  11. bounded counts;  12. the operator;  13. evaluate() directly.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME} from '../scripts/published-epg-production.mjs';
import {
 parseArgs,indexExact,capture,evaluate,preflight,sanitize,run,profileFacts,createLedger,strictReader,envelope,PLAN,G1,CAP_CEILINGS,DEFAULT_ROWS,COUNT_ROWS,SMALL_ROWS,SCHEMA_ROWS,FILM_MARKER_REQUESTS,REQUIRED_INDEXES,COUNT_TABLES,LINKS_KEY,validateFilmMarkerRows,
} from '../scripts/film-aggregate-activation-preflight-production.mjs';
import {UsageError,ControlledError} from '../scripts/letterboxd-claim-cohort-preflight-production.mjs';
import {LINK_DOCUMENT_MAX_PARTS,LINK_DOCUMENT_MAX_BYTES,FACT_RECORD_MAX_PARTS,FACT_RECORD_MAX_BYTES} from '../src/film-aggregate.js';
import {readMarker} from '../src/film-person-authority.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-activation-preflight-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const argv=(...rest)=>['node','script',...rest];
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const HEAD=Number(chain.at(-1).slice(0,4));
const AT='2026-11-28T10:00:00.000Z',RUN='run-1';
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const sha256=text=>crypto.createHash('sha256').update(text).digest('hex');
const OPEN=[
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1",
 "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1",
 "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
 `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${RUN}','published','${AT}','${'a'.repeat(64)}','${AT}')`,
 `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${RUN}',generation=1 WHERE id=1`,
 "UPDATE watchlist_authority SET mode='d1' WHERE id=1",
 `INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256,lineage_json) VALUES (4,'p4',1,'${AT}','enrichment/profile.json','${'d'.repeat(64)}',NULL)`,
].join(';\n');
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(schema,OPEN);
let n=0;
const blank=()=>{const file=path.join(root,'f-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;};
const dump=file=>String(sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<30}).stdout);
const PART=G1.partBytes;
const put=(file,key,bytes,{etag=null}={})=>{
 const text='x'.repeat(bytes),tag=etag??sha256(text),parts=[];for(let at=0;at<text.length;at+=PART)parts.push(text.slice(at,at+PART));if(!parts.length)parts.push('');
 sqlite(file,`DELETE FROM ratings_document WHERE key=${q(key)};`+parts.map((body,part)=>`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},${part},${q(body)},${q(tag)},${q(AT)});`).join(''));
};
const world=()=>{const f=blank();put(f,LINKS_KEY,1000);return f;};
const ID={uuid:PRODUCTION_DATABASE_ID,name:PRODUCTION_DATABASE_NAME};
const env={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'dummy-not-a-credential'};
const json=(payload,status=200)=>new Response(JSON.stringify(payload),{status});

// The D1 REST endpoint over a scratch database. `hook(sql,index)` runs before a statement, `tweak(sql,payload,index)` may replace what the endpoint answers, `status(sql,index)` an HTTP status.
const rest=(file,{identity=ID,hook=null,tweak=null,status=null,rowsRead=null}={})=>{
 const posts=[];
 const fetchImpl=async(url,init={})=>{
  const method=String(init.method||'GET').toUpperCase();
  if(method==='GET')return json({success:true,result:identity});
  const {sql}=JSON.parse(init.body);
  posts.push(sql);
  if(hook)hook(sql,posts.length);
  const code=status?status(sql,posts.length):0;
  if(code)return json({success:false},code);
  const r=sqliteSync(['-json','-bail',file],{input:sql,encoding:'utf8',maxBuffer:1<<28});
  if(r.status!==0)return json({success:false,errors:[{message:'statement failed'}]},400);
  const out=String(r.stdout).trim();
  const rows=out?JSON.parse(out):[];
  let payload={success:true,result:[{success:true,results:rows,meta:{rows_read:rowsRead?rowsRead(sql,rows):rows.length,rows_written:0,changed_db:false}}]};
  if(tweak)payload=tweak(sql,payload,posts.length)??payload;
  return json(payload);
 };
 return {fetchImpl,posts};
};
const go=(file,options={},args=['--expect-version',String(HEAD)])=>{
 const endpoint=rest(file,options),logged=[];
 return {endpoint,logged,promise:()=>run({argv:argv(...args),env,fetchImpl:endpoint.fetchImpl,log:text=>logged.push(text)})};
};
const failsWith=async(file,options,code,args)=>{const {endpoint,promise}=go(file,options,args);await assert.rejects(promise,error=>error instanceof ControlledError&&error.code===code,code);return endpoint;};
const reportOf=async(file,options={},args)=>{const {logged,promise}=go(file,options,args);const report=await promise();assert.equal(logged.length,1);return report;};
const isG1Range=sql=>sql.startsWith('WITH b AS');
const isG1Links=sql=>sql.includes('FROM ratings_document WHERE key=');
const isCount=sql=>sql.startsWith('SELECT COUNT(*) AS n FROM (SELECT 1 FROM');
const only=(predicate,rewrite)=>(sql,payload,index)=>predicate(sql,index)?rewrite(payload,sql):payload;

// A complete Watchlist snapshot (staging, members, snapshot row, the current pointer), for the section and the plan tests.
let snapshots=0;
const snapshot=(file,lids,{drained=true,filmCount=lids.length}={})=>{
 const version=Number(JSON.parse(sqliteSync(['-json',file],{input:'SELECT version FROM watchlist_current WHERE id=1;',encoding:'utf8'}).stdout)[0].version)+1;
 const id='snap-'+version+'-'+(snapshots++),sum='b'.repeat(64);
 sqlite(file,`INSERT INTO watchlist_staging (snapshot_id,attempt_id,expected_count,expected_sha256,started_at) VALUES (${q(id)},${q(id)},${filmCount},${q(sum)},${q(AT)});`
  +lids.map((lid,i)=>`INSERT INTO watchlist_member (snapshot_id,ordinal,lid,title,year,url) VALUES (${q(id)},${i},${q(lid)},'T',2000,'https://letterboxd.com/film/x/');`).join('')
  +`INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version) VALUES (${q(id)},${version},'scan',${q(AT)},${q(AT)},${filmCount},${q(sum)},${version-1});`
  +`UPDATE watchlist_current SET version=${version},snapshot_id=${q(id)},list_sha256=${q(sum)},film_count=${filmCount},last_success_at=${q(AT)},effects_drained_version=${drained?version:'effects_drained_version'},revision=revision+1,updated_at=${q(AT)} WHERE id=1;`);
 return id;
};

// ---- 1. arguments: no argument is ever echoed -------------------------------------------------------------------------------------------------------------------------
assert.throws(()=>parseArgs(argv()),/--expect-version/,'the schema version the GO names is required');
assert.throws(()=>parseArgs(argv('--expect-version','42')),/43 to/,'below the 0043 chain is refused');
assert.throws(()=>parseArgs(argv('--expect-version','x')),/integer/);
assert.throws(()=>parseArgs(argv('--expect-version','54','--rows','0')),/1 to/);
assert.throws(()=>parseArgs(argv('--expect-version','54','--rows',String(CAP_CEILINGS.rows+1))),/1 to/,'a cap above its ceiling is refused');
for(const secret of ['--sk-secret-token','SECRET_ARGUMENT'])assert.throws(()=>parseArgs(argv('--expect-version','54',secret)),error=>error instanceof UsageError&&!/secret/i.test(error.message),'an unknown option is never echoed');
assert.deepEqual(parseArgs(argv('--expect-version','54')),{expectVersion:54,rows:DEFAULT_ROWS});
assert.deepEqual(parseArgs(argv('--expect-version','54','--rows','1000')),{expectVersion:54,rows:1000});

// ---- 2. the exact index definition ---------------------------------------------------------------------------------------------------------------------------------------
const [movie,target]=REQUIRED_INDEXES;
const def=(spec,sql)=>({tbl_name:spec.table,sql});
assert.equal(indexExact(movie,def(movie,'CREATE INDEX tmdb_retirement_decision_movie ON tmdb_retirement_decision (movie_id)')),true);
assert.equal(indexExact(target,def(target,'CREATE INDEX IF NOT EXISTS "film_redirect_by_target" ON "film_redirect" ("to_film_id")')),true);
assert.equal(indexExact(target,def(target,'CREATE INDEX film_redirect_by_target\n  ON film_redirect (to_film_id);')),true,'whitespace and the trailing semicolon do not matter');
for(const bad of ['CREATE UNIQUE INDEX film_redirect_by_target ON film_redirect (to_film_id)','CREATE INDEX film_redirect_by_target ON film_redirect (to_film_id) WHERE to_film_id IS NOT NULL','CREATE INDEX film_redirect_by_target ON film_redirect (to_film_id, from_id)','CREATE INDEX film_redirect_by_target ON film_redirect (from_id)','CREATE INDEX film_redirect_by_target ON film_redirect (lower(to_film_id))','CREATE INDEX film_redirect_by_target ON film_redirect (to_film_id) -- x'])
 assert.equal(indexExact(target,def(target,bad)),false,bad);
assert.equal(indexExact(target,{tbl_name:'film',sql:'CREATE INDEX film_redirect_by_target ON film_redirect (to_film_id)'}),false,'another table');
assert.equal(indexExact(target,undefined),false);assert.equal(indexExact(target,{tbl_name:'film_redirect',sql:null}),false);

// ---- 3. constants are the aggregate's, never copies ---------------------------------------------------------------------------------------------------------------------
assert.deepEqual([G1.recordParts,G1.recordBytes,G1.linksParts,G1.linksBytes],[FACT_RECORD_MAX_PARTS,FACT_RECORD_MAX_BYTES,LINK_DOCUMENT_MAX_PARTS,LINK_DOCUMENT_MAX_BYTES]);
{const source=fs.readFileSync('scripts/film-aggregate-activation-preflight-production.mjs','utf8').replace(/\/\/.*$/gm,'');assert.ok(!/\b(480000|60000|2400000)\b/.test(source),'no G1 literal is duplicated in the operator');}

// ---- 4. an open world passes over REST; the work is inside its envelope; the report names nothing -----------------------------------------------------------
{
 const file=world(),before=dump(file);
 const {endpoint,logged,promise}=go(file);
 const report=await promise();
 assert.equal(report.decision,'pass',JSON.stringify(report.blockers));
 assert.deepEqual([report.blockers,report.schema,report.film.state],[[],{rows:1,version:HEAD},'open']);
 assert.deepEqual(report.indexes.map(item=>[item.name,item.present,item.exact]),[['tmdb_retirement_decision_movie',true,true],['film_redirect_by_target',true,true]]);
 assert.ok(report.objects.every(item=>item.present),'the 0039, 0041 and 0042 objects are present on the real chain: '+JSON.stringify(report.objects.filter(item=>!item.present)));
 assert.deepEqual([report.profile.active,report.profile.version,report.profile.lineageReadable],[1,4,true]);assert.match(report.profile.digest,/^[0-9a-f]{64}$/);
 assert.equal(dump(file),before,'the database is byte-identical');
 assert.ok(endpoint.posts.length>0&&endpoint.posts.every(sql=>/^\s*(select|with)\b/i.test(sql)),'every statement on the wire is a read');
 const bound=envelope(DEFAULT_ROWS);
 assert.equal(report.work.envelope.selectRequests,bound.maxRequests);assert.equal(report.work.envelope.describeRequests,1);assert.equal(report.work.envelope.totalRequests,bound.maxRequests+1,'the select requests plus the describe GET');
 assert.ok(report.work.used.selectRequests<=bound.maxRequests&&report.work.used.actualRowsRead<=bound.maxRowsRead,'inside the envelope');
 assert.equal(report.work.used.totalRequests,endpoint.posts.length+1,'every request on the wire is counted: the selects plus the describe GET');
 assert.equal(report.work.used.selectRequests,endpoint.posts.length,'the ledger counts exactly the select requests sent');
 assert.equal(report.work.used.selectRequests%2,0,'two identical captures');
 assert.ok(report.work.used.selectRequests/2<=PLAN.reduce((sum,item)=>sum+item.requests,0),'a capture never exceeds its plan');
 const printed=logged[0];
 assert.ok(!/film:|letterboxd\/facts|tmdb_\d|"l\d|run-1|enrichment\/|"p4"/.test(printed),'nothing taken from the database in the report');
 assert.ok(!printed.includes('dummy-not-a-credential')&&!printed.includes(PRODUCTION_DATABASE_ID),'no credential and no database id in the report');
 assert.equal(report.g1.caps.recordBytes,G1.recordBytes);
 assert.ok(report.limitations.length>=4);
 // The aggregate's own Film/Person marker reader asks marker + version on an installed domain (the plan still reserves FILM_MARKER_REQUESTS as a ceiling for the inventory fallback).
 const asked=[];
 const run1=(sql,params)=>{const r=sqliteSync(['-json',file],{input:sql.replace(/\?/g,()=>q(params.shift())),encoding:'utf8'});const o=String(r.stdout).trim();return o?JSON.parse(o):[];};
 await readMarker({DB:{prepare(sql){return {bind(...params){return {all:async()=>{asked.push(sql);return {results:run1(sql,params)};},first:async()=>{asked.push(sql);return run1(sql,params)[0]??null;}};}};}}});
 assert.equal(asked.length,2,'an installed marker pin is marker + version');
 assert.equal(asked.some(sql=>/sqlite_master/.test(sql)),false,'an installed pin does not inventory sqlite_master');
}

// ---- 5. the STRICT read path over REST: a failed or malformed measurement is a FAILURE, never evidence ---------------------------------------------------------------
{
 const file=world();
 const meta=payload=>payload.result?.[0]?.meta;
 // The reviewer's scenario: a valid part-count read and a malformed aggregate answer on BOTH passes must not certify G1 (and must not on the first statement either).
 for(const [label,mutate] of [
  ['no result array in the payload',()=>({success:true})],
  ['payload not successful',payload=>({...payload,success:false})],
  ['no statement result',payload=>({...payload,result:[]})],
  ['two statement results',payload=>({...payload,result:[payload.result[0],payload.result[0]]})],
  ['a failed statement result',payload=>({...payload,result:[{...payload.result[0],success:false}]})],
  ['no results array',payload=>({...payload,result:[{success:true,meta:meta(payload)}]})],
  ['results is not an array',payload=>({...payload,result:[{...payload.result[0],results:{}}]})],
  ['no accounting metadata',payload=>({...payload,result:[{success:true,results:payload.result[0].results}]})],
  ['rows_read missing',payload=>({...payload,result:[{...payload.result[0],meta:{rows_written:0}}]})],
  ['rows_read a string',payload=>({...payload,result:[{...payload.result[0],meta:{rows_read:'3',rows_written:0}}]})],
  ['rows_read negative',payload=>({...payload,result:[{...payload.result[0],meta:{rows_read:-1,rows_written:0}}]})],
  ['rows_read fractional',payload=>({...payload,result:[{...payload.result[0],meta:{rows_read:1.5,rows_written:0}}]})],
  ['rows_written missing',payload=>({...payload,result:[{...payload.result[0],meta:{rows_read:1}}]})],
 ]){
  await failsWith(file,{tweak:only(isG1Range,mutate)},'malformed_response');
  await failsWith(file,{tweak:only((sql,index)=>index===1,mutate)},'malformed_response');
 }
 // A missing aggregate row, a missing COUNT row and an EXTRA row (singleton cardinality) on each singleton read.
 for(const predicate of [isG1Range,isG1Links,isCount]){
  await failsWith(file,{tweak:only(predicate,payload=>({...payload,result:[{...payload.result[0],results:[]}]}))},'malformed_response');
  await failsWith(file,{tweak:only(predicate,payload=>({...payload,result:[{...payload.result[0],results:[payload.result[0].results[0],payload.result[0].results[0]]}]}))},'malformed_response');
 }
 // Malformed numbers: null, a string, a boolean, a negative, a fraction, an unsafe integer, blank: never coerced to 0.
 for(const bad of [null,'5',true,false,-1,2.5,Number.MAX_SAFE_INTEGER+2,'']){
  await failsWith(file,{tweak:only(isCount,payload=>({...payload,result:[{...payload.result[0],results:[{n:bad}]}]}))},'malformed_response');
  await failsWith(file,{tweak:only(isG1Range,payload=>({...payload,result:[{...payload.result[0],results:[{...payload.result[0].results[0],records:bad}]}]}))},'malformed_response');
  await failsWith(file,{tweak:only(isG1Links,payload=>({...payload,result:[{...payload.result[0],results:[{...payload.result[0].results[0],bytes:bad}]}]}))},'malformed_response');
 }
 // Malformed markers and enumerations: an unknown mode, a null or string generation, a negative profile generation, a flag that is not 0 or 1, a baseline that is not an integer.
 for(const [pattern,rewrite] of [
  ['FROM ratings_domain_authority WHERE id=1 LIMIT 2',row=>({...row,mode:'x'})],['FROM ratings_domain_authority WHERE id=1 LIMIT 2',row=>({...row,generation:null})],['FROM ratings_domain_authority WHERE id=1 LIMIT 2',row=>({...row,generation:'1'})],
  ['FROM prediction_domain_authority WHERE id=1 LIMIT 2',row=>({...row,writes:'maybe'})],['FROM prediction_domain_authority WHERE id=1 LIMIT 2',row=>({...row,profile_generation:-1})],
  ['FROM published_epg_authority WHERE id=1 LIMIT 2',row=>({...row,programme_run_id:5})],['FROM published_epg_authority WHERE id=1 LIMIT 2',row=>({...row,programme_run_id:''})],['FROM watchlist_authority WHERE id=1 LIMIT 2',row=>({...row,mode:'d1x'})],['FROM watchlist_membership_authority WHERE id=1 LIMIT 2',row=>({...row,baseline_version:'1'})],
  ['FROM watchlist_current WHERE id=1 LIMIT 2',row=>({...row,version:'0'})],['FROM watchlist_current WHERE id=1 LIMIT 2',row=>({...row,effects_drained_version:-1})],['FROM watchlist_current WHERE id=1 LIMIT 2',row=>({...row,film_count:1.5})],
 ])
  await failsWith(file,{tweak:only(sql=>sql.includes(pattern),payload=>({...payload,result:[{...payload.result[0],results:payload.result[0].results.map(rewrite)}]}))},'malformed_response');
 // The schema contract: a string version is malformed; zero or two rows are VALID answers that block (a finding, not a failure).
 await failsWith(file,{tweak:only(sql=>sql.startsWith('SELECT id,version FROM schema_contract'),payload=>({...payload,result:[{...payload.result[0],results:[{id:1,version:'54'}]}]}))},'malformed_response');
 for(const rows of [[],[{id:1,version:HEAD},{id:2,version:HEAD}]]){
  const report=await reportOf(file,{tweak:only(sql=>sql.startsWith('SELECT id,version FROM schema_contract'),payload=>({...payload,result:[{...payload.result[0],results:rows}]}))});
  assert.equal(report.decision,'stop');assert.ok(report.blockers.includes('schema_contract_not_one_row'),JSON.stringify(rows));
 }
 // A malformed answer INSIDE the Film/Person marker reader is a failure of the run (the reader wraps it), never an `unavailable` finding.
 await failsWith(file,{tweak:only(sql=>sql.startsWith('SELECT (SELECT COUNT(*) FROM film_person_authority'),()=>({success:true}))},'malformed_response');
 // Transport failures are controlled and typed, with no text from the failure.
 await failsWith(file,{status:(sql,index)=>index===2?401:0},'authorization_refused');
 await failsWith(file,{status:(sql,index)=>index===2?500:0},'request_failed');
 await assert.rejects(()=>run({argv:argv('--expect-version',String(HEAD)),env,fetchImpl:async(url,init={})=>{if(String(init.method||'GET').toUpperCase()==='GET')return json({success:true,result:ID});throw new Error('SECRET connection detail');},log:()=>{}}),error=>error instanceof ControlledError&&error.code==='transport_failed'&&!/SECRET/.test(String(error.message)));
 // A VALID answer that says "empty" is a real result: an empty fact-record range is measured, with zero records.
 const empty=await reportOf(file);
 assert.deepEqual([empty.g1.measured,empty.g1.records,empty.g1.partRows,empty.g1.maxParts,empty.g1.maxBytes],[true,0,0,0,0],'an empty range is a measured zero, not a missing measurement');
 assert.equal(empty.decision,'pass');
}

// ---- 6. unknown text from the database or the transport never reaches the report or an error ------------------------------------------------------------------------------
{
 const file=world();
 sqlite(file,"UPDATE prediction_profile SET profile_hash='SECRET-HASH-sk-123'");
 assert.ok(!JSON.stringify(await reportOf(file)).includes('SECRET'),'a hash is digested, never printed');
 await assert.rejects(()=>run({argv:argv('--expect-version',String(HEAD)),env,fetchImpl:rest(file,{tweak:only(sql=>sql.includes('FROM ratings_domain_authority WHERE id=1 LIMIT 2'),payload=>({...payload,result:[{...payload.result[0],results:[{mode:'SECRET-MODE',cutover:'open',generation:1}]}]}))}).fetchImpl,log:()=>{}}),error=>error.code==='malformed_response'&&!/SECRET/.test(String(error.message)));
}

// ---- 7. the profile and its lineage: legacy, array of plain objects, anything else is unreadable; the digest sees the actual lineage ---------------------------------------------------
{
 assert.equal(profileFacts({version:4,profile_hash:'h',lineage_json:null}).lineageReadable,true);
 for(const good of ['[]','[{"version":3,"profileHash":"a"}]','null'])assert.equal(profileFacts({version:4,profile_hash:'h',lineage_json:good}).lineageReadable,true,good);
 for(const bad of ['{}','5','"x"','[1]','[null]','[[]]','["a"]','not json {','{"version":4}'])assert.equal(profileFacts({version:4,profile_hash:'h',lineage_json:bad}).lineageReadable,false,bad);
 assert.throws(()=>profileFacts({version:'4',profile_hash:'h',lineage_json:null}),error=>error.code==='malformed_response');
 assert.throws(()=>profileFacts({version:4,profile_hash:'',lineage_json:null}),error=>error.code==='malformed_response');
 assert.throws(()=>profileFacts({version:4,profile_hash:'h',lineage_json:''}),error=>error.code==='malformed_response');
 assert.notEqual(profileFacts({version:4,profile_hash:'h',lineage_json:'[{"version":3,"profileHash":"a"}]'}).digest,profileFacts({version:4,profile_hash:'h',lineage_json:'[{"version":3,"profileHash":"b"}]'}).digest,'two valid but different lineages differ');
 assert.notEqual(profileFacts({version:4,profile_hash:'h',lineage_json:null}).digest,profileFacts({version:4,profile_hash:'g',lineage_json:null}).digest);
 // Through the operator: a valid-JSON lineage that is not an array is an observation (readiness unproven), not a route blocker; a legacy one is fine.
 for(const [lineage,readable] of [[null,true],['[]',true],['{}',false],['[1]',false],['not json {',false]]){
  const file=world();sqlite(file,`UPDATE prediction_profile SET lineage_json=${q(lineage)}`);
  const report=await reportOf(file);
  assert.equal(report.profile.lineageReadable,readable,String(lineage));
  assert.equal(report.decision,'pass');
  assert.equal(report.observations.includes('readiness_unproven:active_profile_lineage_unreadable'),!readable);
 }
 // The lineage moves at an UNCHANGED version and hash between the two captures: the digest sees it and the run stops.
 {
  const file=world();sqlite(file,`UPDATE prediction_profile SET lineage_json='[{"version":3,"profileHash":"a"}]'`);
  let seen=0;
  const report=await reportOf(file,{hook:sql=>{if(sql.includes('FROM prediction_profile WHERE active=1')&&++seen===2)sqlite(file,`UPDATE prediction_profile SET lineage_json='[{"version":3,"profileHash":"b"}]'`);}});
  assert.equal(report.decision,'stop');assert.ok(report.blockers.includes('state_moved_between_captures'),JSON.stringify(report.blockers));
 }
 // No active profile is a valid answer: an observation, never a failure.
 {const file=world();sqlite(file,'DELETE FROM prediction_profile');assert.ok((await reportOf(file)).observations.includes('readiness_unproven:active_profile_not_single'));}
}

// ---- 8. route-level blockers versus section-level observations ----------------------------------------------------------------------------------------------------------------
{
 const stops=async(mutate,expected,args)=>{const f=world();mutate(f);const r=await reportOf(f,{},args);assert.equal(r.decision,'stop',expected);assert.ok(r.blockers.includes(expected),expected+' in '+JSON.stringify(r.blockers));return r;};
 await stops(()=>{},'schema_version_not_expected',['--expect-version',String(HEAD+1)]);
 await stops(()=>{},'schema_version_not_expected',['--expect-version',String(HEAD-1)]);
 await stops(f=>sqlite(f,'DROP INDEX film_redirect_by_target'),'index_missing:film_redirect_by_target');
 await stops(f=>sqlite(f,'DROP INDEX tmdb_retirement_decision_movie'),'index_missing:tmdb_retirement_decision_movie');
 await stops(f=>sqlite(f,'DROP INDEX film_redirect_by_target;CREATE UNIQUE INDEX film_redirect_by_target ON film_redirect (to_film_id)'),'index_not_exact:film_redirect_by_target');
 await stops(f=>sqlite(f,'DROP INDEX film_redirect_by_target;CREATE INDEX film_redirect_by_target ON film_redirect (to_film_id) WHERE to_film_id IS NOT NULL'),'index_not_exact:film_redirect_by_target');
 await stops(f=>sqlite(f,'DROP INDEX tmdb_retirement_decision_movie;CREATE INDEX tmdb_retirement_decision_movie ON tmdb_retirement_decision (tv_id)'),'index_not_exact:tmdb_retirement_decision_movie');
 await stops(f=>sqlite(f,'DROP INDEX canonical_write_receipt_operation_unresolved'),'migration_object_missing:canonical_write_receipt_operation_unresolved');
 await stops(f=>sqlite(f,'DROP TRIGGER canonical_write_receipt_operation_key_immutable'),'migration_object_missing:canonical_write_receipt_operation_key_immutable');
 await stops(f=>sqlite(f,'PRAGMA foreign_keys=OFF;DROP TABLE identity_evidence_writer_change'),'migration_object_missing:identity_evidence_writer_change');
 await stops(f=>sqlite(f,'PRAGMA foreign_keys=OFF;DROP TABLE film_identity_evidence'),'migration_object_missing:film_identity_evidence');
 await stops(f=>sqlite(f,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1"),'film_person_marker_not_open');
 // SECTION-LEVEL: an unserved authority degrades a section inside a 200 answer. It is an observation, not a route refusal, and it names its section.
 for(const [mutate,observation] of [
  [f=>sqlite(f,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1"),'section_degraded:personal:marker_not_served'],
  [f=>sqlite(f,"UPDATE prediction_domain_authority SET mode='r2' WHERE id=1"),'section_degraded:predictions:marker_not_served'],
  [f=>sqlite(f,"UPDATE owner_review_authority SET mode='r2' WHERE id=1"),'section_degraded:display_title:marker_not_served'],
  [f=>sqlite(f,"UPDATE published_epg_authority SET cutover='held' WHERE id=1"),'section_degraded:availability:marker_not_served'],
  [f=>sqlite(f,"UPDATE watchlist_authority SET mode='epg' WHERE id=1"),'section_degraded:watchlist:source_epg_mode'],
  [f=>sqlite(f,"UPDATE watchlist_authority SET writes='held' WHERE id=1"),'section_degraded:watchlist:source_held'],
  [f=>sqlite(f,"DELETE FROM published_epg_generation"),'consistency:published_generation_row_absent_not_read_by_the_section'],
  [()=>{},'watchlist_membership_unproven:snapshot_incomplete'], // the base world has no published Watchlist snapshot yet (version 0)
  [f=>sqlite(f,"UPDATE prediction_domain_authority SET writes='held' WHERE id=1"),'readiness_unproven:prediction_marker_held'],
  [f=>sqlite(f,"UPDATE prediction_domain_authority SET mode='r2' WHERE id=1"),'readiness_unproven:prediction_not_authoritative'],
 ]){
  const f=world();
  try{mutate(f);}catch(error){if(!/CHECK|constraint|transition|FOREIGN|trigger/i.test(String(error.message)))throw error;continue;}
  const r=await reportOf(f);
  assert.equal(r.decision,'pass',observation+' is not a route blocker: '+JSON.stringify(r.blockers));
  assert.ok(r.observations.includes(observation),observation+' in '+JSON.stringify(r.observations));
  assert.equal(r.needsOwnerDecision,true);
 }
 // A held owner-review marker still serves its rows (the card: open or held).
 {const f=world();sqlite(f,"UPDATE owner_review_authority SET writes='held' WHERE id=1");assert.ok(!(await reportOf(f)).observations.some(item=>item.includes('display_title')));}
 // The Watchlist projection authority is read and reported (a value, not a verdict).
 {const report=await reportOf(world());const projection=report.markers.find(item=>item.table==='watchlist_membership_authority');assert.equal(projection.present,true);assert.ok(['producer','sync'].includes(projection.values.mode));}
 // A missing marker table is a section fact, never a failure.
 {const f=world();sqlite(f,'PRAGMA foreign_keys=OFF;DROP TABLE watchlist_membership_authority');const r=await reportOf(f);assert.ok(r.observations.includes('section_unavailable:watchlist_projection:marker_table_missing'));assert.equal(r.decision,'pass');}
}

// ---- 9. the bounded size-only G1 measure ------------------------------------------------------------------------------------------------------------------------------------
{
 const rows=60; // a small cap so the boundary is a few rows, not a table
 const args=['--expect-version',String(HEAD),'--rows',String(rows)];
 // Exactly at the cap: measured. One part row over: over_cap, no partial figure, a route-level blocker.
 {
  const f=world();for(let i=0;i<rows;i++)put(f,'letterboxd/facts/films/r'+String(i).padStart(3,'0')+'.json',10);
  const at=await reportOf(f,{},args);
  assert.deepEqual([at.g1.measured,at.g1.overCap,at.g1.records,at.g1.partRows,at.decision],[true,false,rows,rows,'pass'],'exactly the cap is measured');
  put(f,'letterboxd/facts/films/r999.json',10);
  const over=await reportOf(f,{},args);
  assert.deepEqual([over.g1.measured,over.g1.overCap,over.g1.partRows,over.decision],[false,true,null,'stop']);
  assert.ok(over.blockers.includes('g1_measure_over_row_cap'));
  for(const key of ['records','maxParts','maxBytes','overParts','overBytes','mixedEtags','totalBytes'])assert.ok(!(key in over.g1),'no partial figure for '+key);
 }
 // The measure is SQL-side, one statement per capture, and returns numbers only: no key, no body, no etag.
 {
  const f=world();put(f,'letterboxd/facts/films/secret-key.json',100);
  const answers=[];
  const e=rest(f,{tweak:(sql,payload)=>{if(isG1Range(sql)||isG1Links(sql))answers.push(payload.result[0].results);return payload;}});
  await run({argv:argv(...args),env,fetchImpl:e.fetchImpl,log:()=>{}});
  assert.ok(answers.length>=2);
  assert.ok(answers.every(list=>list.length===1&&Object.values(list[0]).every(value=>typeof value==='number')),'only numbers come back');
  assert.ok(e.posts.filter(isG1Range).every(sql=>/length\(CAST\(body AS BLOB\)\)/.test(sql)&&!/SELECT\s+(key,)?body\b/i.test(sql)),'the size is computed in SQL');
  assert.ok(e.posts.filter(isG1Range).every(sql=>/LIMIT \d+/.test(sql)),'the slice is bounded in SQL');
  assert.equal(e.posts.filter(isG1Range).length,2,'one measure statement per capture');
 }
 // GROWTH BEFORE THE MEASURE, through the real operator: the range grows past the cap just before the measure runs. There is no separate count to go stale: the one statement reads at most
 // cap + 1 slice rows, reports over_cap, and nothing partial is reported.
 {
  const f=world();put(f,'letterboxd/facts/films/a.json',10);
  let grown=false;
  const e=rest(f,{hook:sql=>{if(isG1Range(sql)&&!grown){grown=true;sqlite(f,Array.from({length:rows+20},(_,i)=>`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('letterboxd/facts/films/g${String(i).padStart(3,'0')}.json',0,'x','e',${q(AT)});`).join(''));}}});
  const report=await run({argv:argv(...args),env,fetchImpl:e.fetchImpl,log:()=>{}});
  assert.equal(report.g1.overCap,true);assert.equal(report.decision,'stop');assert.ok(!('records' in report.g1));
  assert.ok(report.work.used.actualRowsRead<=report.work.envelope.reservedRowsCeiling,'inside the envelope');
 }
 // GROWTH BETWEEN THE TWO CAPTURES moves the state; a marker that moves AROUND the measure is its own blocker.
 {
  const f=world();put(f,'letterboxd/facts/films/a.json',10);
  let measures=0;
  const moved=await reportOf(f,{hook:sql=>{if(isG1Range(sql)&&++measures===2)put(f,'letterboxd/facts/films/b.json',10);}},args);
  assert.ok(moved.blockers.includes('state_moved_between_captures'));
  const g=world();let reads=0;
  const fence=await reportOf(g,{hook:sql=>{if(sql.startsWith('SELECT mode,cutover,generation FROM ratings_domain_authority')&&++reads===2)sqlite(g,"UPDATE ratings_domain_authority SET generation=generation+1 WHERE id=1");}},args);
  assert.ok(fence.blockers.includes('ratings_marker_moved_during_measure'),JSON.stringify(fence.blockers));
 }
 // The cap boundaries of the figures themselves (exactly at 8 parts and 480 000 bytes is within, one over is counted); never a key in the report.
 {
  const f=world();
  put(f,'letterboxd/facts/films/a.json',100);put(f,'letterboxd/facts/films/b.json',G1.recordBytes);put(f,'letterboxd/facts/films/c.json',PART+1);
  const out=await reportOf(f);
  const g=out.g1;
  assert.deepEqual([g.measured,g.records,g.maxParts,g.maxBytes,g.overParts,g.overBytes,g.mixedEtags,g.totalBytes],[true,3,G1.recordParts,G1.recordBytes,0,0,0,100+G1.recordBytes+PART+1]);
  assert.deepEqual(out.observations.filter(item=>/fact_records|link_index|mixed/.test(item)),[]);assert.equal(out.decision,'pass');
  put(f,'letterboxd/facts/films/d.json',G1.recordBytes+1);
  const over=await reportOf(f);
  assert.deepEqual([over.g1.overParts,over.g1.overBytes,over.g1.maxParts,over.g1.maxBytes],[1,1,G1.recordParts+1,G1.recordBytes+1]);
  assert.ok(over.observations.includes('fact_records_over_the_g1_cap'));assert.equal(over.decision,'pass','an over-cap record is discovery_cap coverage, an observation for the owner, not a route blocker');
  sqlite(f,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('letterboxd/facts/films/m.json',0,'a','e1',${q(AT)}),('letterboxd/facts/films/m.json',1,'b','e2',${q(AT)})`);
  const mixed=await reportOf(f);assert.equal(mixed.g1.mixedEtags,1);assert.ok(mixed.observations.includes('fact_records_with_mixed_etags'));
  assert.ok(!JSON.stringify(mixed).includes('letterboxd/facts/films/'),'no key in the report');
  // The key range holds only fact records: the link index and a neighbouring prefix are not among them.
  put(f,'letterboxd/facts/films0x.json',5);put(f,'letterboxd/facts/film.json',5);
  assert.equal((await reportOf(f)).g1.records,mixed.g1.records);
  // The link index: over its cap, absent, or in more than one etag.
  const big=world();put(big,LINKS_KEY,G1.linksBytes+1);
  assert.ok((await reportOf(big)).observations.includes('link_index_over_the_g1_cap'));
  const nolinks=blank();
  assert.ok((await reportOf(nolinks)).observations.includes('link_index_absent'));
  const twice=world();sqlite(twice,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(LINKS_KEY)},1,'z','other-etag',${q(AT)})`);
  assert.ok((await reportOf(twice)).observations.includes('link_index_not_one_etag'));
  // No document table at all: the evidence is unavailable, a blocker.
  const gone=world();sqlite(gone,'PRAGMA foreign_keys=OFF;DROP TABLE ratings_document');
  assert.ok((await reportOf(gone)).blockers.includes('g1_documents_unavailable'));
 }
}

// ---- 10. the ledger: reserved before the request, settled against rows_read ----------------------------------------------------------------------------------------------------
{
 const file=world();
 const target={endpoint:'https://example.invalid/client/v4',accountId:'a'.repeat(32),apiToken:'t'};
 let sent=0;
 const tiny=createLedger({maxRequests:1,maxRowsRead:1000});
 const read=strictReader({target,fetchImpl:async()=>{sent++;return json({success:true,result:[{success:true,results:[{n:1}],meta:{rows_read:1,rows_written:0}}]});},ledger:tiny});
 assert.deepEqual(await read('SELECT 1 AS n',[],10),[{n:1}]);
 await assert.rejects(()=>read('SELECT 1 AS n',[],10),error=>error.code==='work_envelope_refused');
 assert.equal(sent,1,'the second request was refused before it was sent');
 const rowsCap=createLedger({maxRequests:10,maxRowsRead:20});
 const read2=strictReader({target,fetchImpl:async()=>{sent++;return json({success:true,result:[{success:true,results:[],meta:{rows_read:5,rows_written:0}}]});},ledger:rowsCap});
 await read2('SELECT 1 AS n',[],15);
 sent=0;
 await assert.rejects(()=>read2('SELECT 1 AS n',[],16),error=>error.code==='work_envelope_refused');
 assert.equal(sent,0,'a reservation over the rows ceiling is refused before the request');
 // A statement whose reported rows_read exceeds its own reservation stops the run (the answer is not used).
 await failsWith(file,{rowsRead:(sql,list)=>sql.startsWith('SELECT id,version FROM schema_contract')?SMALL_ROWS+1:list.length+1},'work_envelope_exceeded');
 await failsWith(file,{rowsRead:(sql,list)=>isCount(sql)?COUNT_ROWS+2:list.length+1},'work_envelope_exceeded');
 await failsWith(file,{rowsRead:(sql,list)=>sql.startsWith('SELECT type,name,tbl_name,sql FROM sqlite_master')?SCHEMA_ROWS+1:list.length+1},'work_envelope_exceeded');
 // The envelope is derived from the plan, per run, and is a different quantity from the 40-statement runtime budget of the route.
 const e=envelope(DEFAULT_ROWS);
 assert.equal(e.maxRequests,2*PLAN.reduce((sum,item)=>sum+item.requests,0));
 assert.equal(e.perCapture.rowsRead,PLAN.reduce((sum,item)=>sum+item.requests*item.rows(DEFAULT_ROWS),0));
 assert.ok(e.maxRequests>40);
 assert.equal(COUNT_TABLES.length,6);assert.equal(COUNT_TABLES.filter(item=>item.inWindowEvidence).length,4,'only the four tables the AIR-603 evidence records are marked as such');
}

// ---- 11. counts are bounded and honest ------------------------------------------------------------------------------------------------------------------------------------------
{
 const file=world();
 sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:c:1',1,'"+AT+"')");
 const e=rest(file),logged=[];
 const report=await run({argv:argv('--expect-version',String(HEAD)),env,fetchImpl:e.fetchImpl,log:text=>logged.push(text)});
 const film=report.counts.find(item=>item.table==='film');
 assert.deepEqual([film.present,film.count,film.overCap,film.inWindowEvidence],[true,1,false,true]);
 assert.equal(report.counts.find(item=>item.table==='film_redirect').inWindowEvidence,false,'the ledger and the redirects are a new baseline, not window evidence');
 assert.ok(report.limitations.some(item=>/NEW baseline/.test(item)));
 // Every count statement is bounded in SQL (a LIMIT subquery), never a bare COUNT(*) over a table.
 assert.ok(e.posts.filter(isCount).length===COUNT_TABLES.length*2);
 assert.ok(e.posts.filter(isCount).every(sql=>/FROM \(SELECT 1 FROM \w+ LIMIT \d+\)/.test(sql)));
 assert.ok(!e.posts.some(sql=>/^SELECT COUNT\(\*\) AS \w+ FROM \w+;?$/.test(sql)),'no unbounded whole-table count');
}

// ---- 12. the operator: identity first, only reads on the wire, nothing written, a wrong target stops before any statement ---------------------------------------------
{
 const f=world(),worldBefore=dump(f);
 const e=rest(f),logged=[];
 const report=await run({argv:argv('--expect-version',String(HEAD)),env,fetchImpl:e.fetchImpl,log:text=>logged.push(text)});
 assert.equal(report.decision,'pass');assert.equal(dump(f),worldBefore,'byte-identical');
 assert.equal(report.work.transport.rowsWritten,0);assert.equal(logged.length,1);
 sqlite(f,'DROP INDEX film_redirect_by_target');
 const stopped=await reportOf(f);assert.deepEqual([stopped.decision,stopped.blockers],['stop',['index_missing:film_redirect_by_target']]);
 const wrong=rest(f,{identity:{uuid:'00000000-0000-0000-0000-000000000000',name:'other'}});
 await assert.rejects(()=>run({argv:argv('--expect-version',String(HEAD)),env,fetchImpl:wrong.fetchImpl,log:()=>{}}),/target_identity_mismatch/);
 assert.equal(wrong.posts.length,0,'no statement was sent to a wrong target');
 const other=rest(f);
 await assert.rejects(()=>run({argv:argv('--expect-version',String(HEAD)),env:{...env,D1_BACKFILL_ACCOUNT_ID:'a'.repeat(32)},fetchImpl:other.fetchImpl,log:()=>{}}),error=>error.reason==='account_mismatch');
 assert.equal(other.posts.length,0);
 await assert.rejects(()=>run({argv:argv(),env,fetchImpl:async()=>{throw new Error('no request');},log:()=>{}}),/--expect-version/,'a missing version stops before any request');
 // An answer that reports a write stops the run.
 const writer=rest(f,{tweak:(sql,payload)=>({...payload,result:[{...payload.result[0],meta:{rows_read:1,rows_written:1,changed_db:true}}]})});
 await assert.rejects(()=>run({argv:argv('--expect-version',String(HEAD)),env,fetchImpl:writer.fetchImpl,log:()=>{}}),error=>error.code==='unexpected_write_reported');
}

// ---- 13. evaluate() directly: two equal captures pass, two different ones stop ----------------------------------------------------------------------------------------
{
 const f=world();
 const read=async(sql,params)=>{const list=[...params];const text=sql.replace(/\?/g,()=>q(list.shift()));const r=sqliteSync(['-json',f],{input:text+';',encoding:'utf8',maxBuffer:1<<26});const o=String(r.stdout).trim();return o?JSON.parse(o):[];};
 const a=await capture(read,{});
 assert.equal(evaluate(a,JSON.parse(JSON.stringify(a)),{expectVersion:HEAD}).decision,'pass');
 const moved=JSON.parse(JSON.stringify(a));moved.counts[0].count=(moved.counts[0].count??0)+1;
 assert.deepEqual(evaluate(a,moved,{expectVersion:HEAD}).blockers,['state_moved_between_captures']);
 const result=await preflight(read,{expectVersion:HEAD});
 assert.equal(result.decision,'pass');
 assert.equal(sanitize(result).work.used,null,'without a ledger the report states no work used');
}

// ---- 14. the Film/Person marker: raw rows are validated at the operator's binding, before the aggregate's own reader (which coerces) sees them -------------------------------------------------
{
 const file=world();
 const isMarker=sql=>sql.startsWith('SELECT (SELECT COUNT(*) FROM film_person_authority');
 const isVersion=sql=>sql==='SELECT version FROM schema_contract WHERE id=1;'||sql.startsWith('SELECT version FROM schema_contract WHERE id=1');
 const good={marker_rows:1,mode:'d1',cutover:'open',generation:2,fence_rows:1,fence_ok:1,baseline_rows:1,baseline_state:'verified',baseline_reference:'t'};
 const answer=(predicate,rows)=>only(predicate,payload=>({...payload,result:[{...payload.result[0],results:rows}]}));
 // The reviewer's scenario: a generation that is null, false or a numeric string with otherwise valid fields must NOT become an open marker with a coerced generation.
 for(const generation of [null,false,true,'2','','2.5',-1,Number.MAX_SAFE_INTEGER+2])
  await failsWith(file,{tweak:answer(isMarker,[{...good,generation}])},'malformed_response');
 // Extra singleton rows are not silently discarded; an empty answer is not a singleton either.
 await failsWith(file,{tweak:answer(isMarker,[good,good])},'malformed_response');
 await failsWith(file,{tweak:answer(isMarker,[])},'malformed_response');
 // The count fields, the fence and the baseline: closed types, exact cardinality, consistency between a count and its fields.
 for(const mutation of [
  {marker_rows:'1'},{marker_rows:2},{marker_rows:-1},{marker_rows:null},{marker_rows:0},                 // 0 rows with non-null fields is inconsistent
  {fence_rows:'1'},{fence_rows:2},{fence_rows:0},{fence_ok:'x'},{fence_ok:null},{fence_ok:-1},{fence_ok:1.5},{fence_ok:true},
  {baseline_rows:2},{baseline_rows:'1'},{baseline_rows:0},{baseline_state:'weird'},{baseline_state:null},{baseline_reference:5},{baseline_reference:''},
  {mode:'x'},{mode:null},{mode:1},{cutover:'x'},{cutover:null},{cutover:false},
 ])await failsWith(file,{tweak:answer(isMarker,[{...good,...mutation}])},'malformed_response');
 // The table inventory validator still refuses unknown or duplicate names (it runs only when a Film/Person table is absent).
 const inventorySql="SELECT name FROM sqlite_master WHERE type='table' AND name IN ('film_person_authority','film_person_cas','film_person_baseline','canonical_revision')";
 for(const rows of [[{name:'film_person_authority'},{name:'film_person_authority'}],[{name:'unknown_table'}],[{name:7}]]){
  assert.throws(()=>validateFilmMarkerRows(inventorySql,rows),error=>error.code==='malformed_response');
 }
 await failsWith(file,{tweak:answer(isVersion,[{version:'54'}])},'malformed_response');
 await failsWith(file,{tweak:answer(isVersion,[{version:-1}])},'malformed_response');
 await failsWith(file,{tweak:answer(isVersion,[{version:54},{version:54}])},'malformed_response');
 // A GENUINE missing authority row (a valid answer: zero rows, null fields) is not a failure: the aggregate's reader refuses it and the operator reports a route blocker.
 for(const row of [{...good,marker_rows:0,mode:null,cutover:null,generation:null},{...good,fence_rows:0,fence_ok:null},{...good,baseline_rows:0,baseline_state:null,baseline_reference:null}]){
  const r=await reportOf(file,{tweak:answer(isMarker,[row])});
  assert.equal(r.decision,'stop');assert.ok(r.blockers.includes('film_person_marker_not_open'),JSON.stringify(row));
 }
 // The valid row, passed through the validation, still reads as open at its real generation.
 const ok=await reportOf(file);
 assert.deepEqual([ok.film.state,ok.film.generation],['open',2]);
}

// ---- 15. typed G1 summaries must be consistent: missing proof is not an empty range ---------------------------------------------------------------------------------------------------------
{
 const file=world();put(file,'letterboxd/facts/films/a.json',100);
 const rows=60,args=['--expect-version',String(HEAD),'--rows',String(rows)];
 const base={part_rows:1,records:1,max_parts:1,max_bytes:100,over_parts:0,over_bytes:0,mixed_etags:0,total_bytes:100};
 const rewrite=(predicate,row)=>only(predicate,payload=>({...payload,result:[{...payload.result[0],results:[row]}]}));
 await reportOf(file,{tweak:rewrite(isG1Range,base)},args); // the consistent summary is accepted
 for(const mutation of [
  {part_rows:5,records:0,max_parts:0,max_bytes:0,total_bytes:0},          // parts without records
  {records:0},                                                              // a part row and no record
  {part_rows:0},                                                            // records without part rows
  {records:2},                                                              // more records than part rows
  {part_rows:rows+2,records:1,max_parts:rows+2},                            // more part rows than the slice can hold (cap + 1)
  {max_parts:0},{max_parts:2},                                              // a maximum that cannot describe the slice
  {part_rows:3,records:1,max_parts:2},                                      // part rows above records * max parts
  {max_bytes:101},{total_bytes:99},                                         // a maximum above the total
  {over_parts:2},{over_bytes:2},{mixed_etags:2},                            // more flagged records than records
  {part_rows:0,records:0,max_parts:1,max_bytes:0,over_parts:0,over_bytes:0,mixed_etags:0,total_bytes:0},                       // an empty slice with a non-zero figure
  {part_rows:0,records:0,max_parts:0,max_bytes:0,over_parts:0,over_bytes:0,mixed_etags:0,total_bytes:7},
 ])await failsWith(file,{tweak:rewrite(isG1Range,{...base,...mutation})},'malformed_response',args);
 // The link summary: parts without bytes or etags, more etags than parts, a prefix above cap + 1.
 const link={parts:2,bytes:20,etags:1};
 await reportOf(file,{tweak:rewrite(isG1Links,link)},args);
 for(const mutation of [{parts:0,bytes:5,etags:0},{parts:0,bytes:0,etags:1},{parts:2,etags:3},{parts:2,etags:0},{parts:G1.linksParts+2,bytes:1,etags:1}])
  await failsWith(file,{tweak:rewrite(isG1Links,{...link,...mutation})},'malformed_response',args);
 // Parts whose bodies are empty are legitimate (parts without bytes); a summary that is consistent but empty is an empty range (a real result), not a failure.
 await reportOf(file,{tweak:rewrite(isG1Links,{parts:3,bytes:0,etags:1})},args);
 const empty=await reportOf(file,{tweak:rewrite(isG1Range,{part_rows:0,records:0,max_parts:0,max_bytes:0,over_parts:0,over_bytes:0,mixed_etags:0,total_bytes:0})},args);
 assert.deepEqual([empty.g1.measured,empty.g1.records],[true,0]);
}

// ---- 16. the link index: over the cap only a cap + 1 prefix was seen, so no whole-document total is claimed ----------------------------------------------------------------------------------
{
 const exact=world();
 sqlite(exact,'DELETE FROM ratings_document;'+Array.from({length:G1.linksParts},(_,part)=>`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(LINKS_KEY)},${part},'x','e',${q(AT)});`).join(''));
 const at=await reportOf(exact);
 assert.deepEqual([at.g1.links.overCap,at.g1.links.parts,at.g1.links.bytes,at.g1.links.etags],[false,G1.linksParts,G1.linksParts,1],'exactly the cap is whole-document evidence');
 sqlite(exact,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(LINKS_KEY)},${G1.linksParts},'x','e',${q(AT)})`);
 for(let i=0;i<5;i++)sqlite(exact,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(LINKS_KEY)},${G1.linksParts+1+i},'x','e${i}',${q(AT)})`);
 const over=await reportOf(exact);
 assert.deepEqual(over.g1.links,{present:true,overCap:true},'over the cap: over cap only, no bytes, no etags, no parts');
 assert.ok(over.observations.includes('link_index_over_the_g1_cap'));
 assert.equal(over.decision,'pass');
 assert.ok(over.limitations.some(item=>/cap \+ 1 prefix/.test(item)));
}

// ---- 17. realistic accounting: the statement shapes offline, and cap + 1 / over-reservation rows_read through the real operator ------------------------------------------------------------
{
 const rows=60,args=['--expect-version',String(HEAD),'--rows',String(rows)];
 // The scoped query shape on the real schema: the preflight's own statements, planned. The size slice and the link measure are primary-key searches, the markers are primary-key lookups, and the
 // only table scans are the LIMIT-bounded counts (and the schema table, which has no key).
 const file=world();put(file,'letterboxd/facts/films/a.json',10);snapshot(file,['l1','l2']);
 const e=rest(file);
 await run({argv:argv(...args),env,fetchImpl:e.fetchImpl,log:()=>{}});
 assert.ok(e.posts.some(sql=>sql.includes('FROM watchlist_member WHERE')),'the world has a snapshot, so the Watchlist statements are really planned');
 const shapes=new Map();for(const sql of e.posts)shapes.set(sql.replace(/'[^']*'/g,"'?'").replace(/\b\d+\b/g,'N'),sql);
 assert.ok(shapes.size>=20,'every statement shape was planned: '+shapes.size);
 const plans=[...shapes.values()].map(sql=>{const r=sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+sql,encoding:'utf8',maxBuffer:1<<24});assert.equal(r.status,0,r.stderr);return {sql,plan:String(r.stdout).split('\n').map(line=>line.replace(/^[\s|`-]+/,'').trim()).filter(Boolean)};});
 const range=plans.find(item=>isG1Range(item.sql)),links=plans.find(item=>isG1Links(item.sql));
 assert.ok(range.plan.some(line=>/^SEARCH ratings_document USING (INDEX sqlite_autoindex_ratings_document_1|PRIMARY KEY) \(key>\? AND key<\?\)/.test(line)),'the size slice is a primary-key range search\n'+range.plan.join('\n'));
 assert.ok(!range.plan.some(line=>/^SCAN ratings_document/.test(line)),'the size slice never scans the table');
 assert.ok(links.plan.some(line=>/^SEARCH ratings_document USING (INDEX sqlite_autoindex_ratings_document_1|PRIMARY KEY) \(key=\?\)/.test(line)),'the link measure is a primary-key search\n'+links.plan.join('\n'));
 const memberCount=plans.find(item=>item.sql.includes('FROM watchlist_member WHERE'));
 assert.ok(memberCount.plan.some(line=>/^SEARCH watchlist_member USING (COVERING )?(INDEX sqlite_autoindex_watchlist_member_\d+|PRIMARY KEY) \(snapshot_id=\?\)/.test(line)),'the member count is a key-prefix search on the snapshot id\n'+memberCount.plan.join('\n'));
 for(const item of plans){
  // schema_contract is a one-row table read under LIMIT 3 (its plan is a scan of at most three rows); sqlite_master has no key; canonical_revision LIMIT 1 is a covering-index sibling probe; everything else must be a search.
  const scans=item.plan.filter(line=>/^SCAN /.test(line)&&!/^SCAN (?:(?:sqlite_master|schema_contract|canonical_revision|CONSTANT ROW|b|g|j)\b|\(subquery-\d+\))/.test(line)&&!/json_each/.test(line));
  if(isCount(item.sql)){assert.ok(/LIMIT \d+\)$/.test(item.sql.replace(/;$/,'')),'a count is bounded by a LIMIT subquery: '+item.sql);continue;}
  if(item.sql.includes('FROM watchlist_member WHERE')&&/COUNT\(\*\)/.test(item.sql)){assert.ok(/LIMIT \d+\)$/.test(item.sql.replace(/;$/,'')));continue;}
  assert.deepEqual(scans,[],'no unbounded table scan in '+item.sql.slice(0,120)+'\n'+item.plan.join('\n'));
 }
 // A REALISTIC accounting model: rows_read is the rows the statement VISITED (the cap + 1 slice, the LIMIT-bounded counts), not the rows it returned.
 const visited=(sql,list)=>isG1Range(sql)?Math.min(rows+1,1000)+5:isCount(sql)?COUNT_ROWS+1:list.length+1;
 const realistic=await reportOf(file,{rowsRead:visited},args);
 assert.equal(realistic.decision,'pass');
 assert.ok(realistic.work.used.actualRowsRead>realistic.g1.partRows,'the actual accounting counts visited rows, not returned ones');
 assert.ok(realistic.work.used.actualRowsRead<=realistic.work.envelope.reservedRowsCeiling);
 // Over the cap: the slice reads cap + 1 rows and is settled against its reservation, which it fits; one more visited row than it may read is an excessive scan and stops the run.
 const big=world();sqlite(big,Array.from({length:rows+30},(_,i)=>`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('letterboxd/facts/films/b${String(i).padStart(3,'0')}.json',0,'x','e',${q(AT)});`).join(''));
 const over=await reportOf(big,{rowsRead:(sql,list)=>isG1Range(sql)?rows+1:visited(sql,list)},args);
 assert.deepEqual([over.g1.overCap,over.decision],[true,'stop']);
 await failsWith(big,{rowsRead:(sql,list)=>isG1Range(sql)?2*(rows+1)+SMALL_ROWS+1:visited(sql,list)},'work_envelope_exceeded',args);
 await failsWith(big,{rowsRead:(sql,list)=>isG1Range(sql)?3*(rows+1):visited(sql,list)},'work_envelope_exceeded',args);
 // The ceiling is a RESERVATION of declared estimates: a response that reports more than what was reserved stops the run AFTER the response (detected, not prevented), and that is what the report says.
 assert.ok(realistic.limitations.some(item=>/detected \(the run stops\), not prevented/.test(item)));
}

// ---- 18. section semantics: exactly the runtime rules of the aggregate, with the real pointer numbers and identity digests ---------------------------------------------------------------------
{
 const has=(report,item)=>report.observations.includes(item);
 // A complete, drained snapshot with no unresolved ids: no Watchlist observation at all.
 {
  const f=world();snapshot(f,['l1','l2']);
  const r=await reportOf(f);
  assert.deepEqual(r.observations.filter(item=>/watchlist/.test(item)),[]);
  assert.deepEqual([r.watchlist.version,r.watchlist.filmCount,r.watchlist.members,r.watchlist.membersOverCap,r.watchlist.completeSnapshot,r.watchlist.lag],[1,2,2,false,true,0],'the real safe numbers are retained');
  assert.ok(!('unresolvedAdmission' in r.watchlist)&&!('unresolvedHandoff' in r.watchlist),'the unresolved-ids predicates are not measured by the preflight');
  assert.match(r.watchlist.snapshotDigest,/^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(r).includes('snap-1-0')&&!JSON.stringify(r).includes('"l1"'),'no snapshot id and no lid in the report');
 }
 // Effects not drained are LAG: reported as a number and an observation, NEVER a gate on a membership or a negative (the runtime states a negative from a complete snapshot with no unresolved ids).
 {
  const f=world();snapshot(f,['l1'],{drained:false});
  const r=await reportOf(f);
  assert.equal(r.watchlist.lag,1);assert.ok(has(r,'watchlist_projection_lag'));
  assert.ok(!r.observations.some(item=>/membership_unproven|negative_unproven/.test(item)),'lag does not withhold a membership');
  assert.equal(r.decision,'pass');
 }
 // The preflight measures the bounded member count ONLY: it never joins the members against the admission or handoff tables (that is deferred to the scoped activation smoke), even when such rows exist.
 {
  const f=world();snapshot(f,['l1']);
  sqlite(f,`INSERT INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,updated_at) VALUES ('l1','s',1,'pending',0,${q(AT)});INSERT INTO watchlist_membership_handoff (lid,first_version,state,attempts,updated_at) VALUES ('l1',1,'pending',0,${q(AT)})`);
  const e=rest(f);
  const r=await run({argv:argv('--expect-version',String(HEAD)),env,fetchImpl:e.fetchImpl,log:()=>{}});
  assert.ok(!e.posts.some(sql=>/watchlist_admission_pending|watchlist_membership_handoff/.test(sql)),'no statement touches the admission or handoff tables');
  assert.ok(!r.observations.some(item=>/negative|unresolved/.test(item)),'a negative is neither proved nor withheld by the preflight');
  assert.ok(r.limitations.some(item=>/not measured here/.test(item)&&/activation smoke/.test(item)),'the deferral is stated');
  assert.equal(e.posts.filter(sql=>sql.includes('FROM watchlist_member WHERE')).length,2,'one bounded member count per capture');
 }
 // The member count is a cap + 1 slice: over the cap it is TRUNCATED and proves nothing about equality.
 {
  const countOf=sql=>sql.startsWith('SELECT COUNT(*) AS n FROM (SELECT 1 FROM watchlist_member WHERE');
  const answerN=value=>only(countOf,payload=>({...payload,result:[{...payload.result[0],results:[{n:value}]}]}));
  // film_count within the cap while the truncated count is cap + 1: more members than the pointer says, provably incomplete.
  {const f=world();snapshot(f,['l1','l2']);const r=await reportOf(f,{tweak:answerN(COUNT_ROWS+1)});assert.deepEqual([r.watchlist.membersOverCap,r.watchlist.members,r.watchlist.completeSnapshot],[true,null,false]);assert.ok(has(r,'watchlist_membership_unproven:snapshot_incomplete'));}
  // film_count itself above the cap and the truncated count equal to cap + 1: UNMEASURED, never complete and never a proved incompleteness.
  {const f=world();snapshot(f,['l1'],{filmCount:COUNT_ROWS+1});
   const r=await reportOf(f,{tweak:answerN(COUNT_ROWS+1)});
   assert.deepEqual([r.watchlist.membersOverCap,r.watchlist.members,r.watchlist.completeSnapshot,r.watchlist.filmCount],[true,null,null,COUNT_ROWS+1],'a truncated count equal to film_count is not completeness');
   assert.ok(has(r,'watchlist_membership_unmeasured:member_count_over_cap'));assert.ok(!has(r,'watchlist_membership_unproven:snapshot_incomplete'));
   assert.equal(r.decision,'pass');assert.equal(r.needsOwnerDecision,true);}
  // Exactly at the cap with film_count equal: a real, whole count.
  {const f=world();snapshot(f,['l1'],{filmCount:COUNT_ROWS});const r=await reportOf(f,{tweak:answerN(COUNT_ROWS)});assert.deepEqual([r.watchlist.membersOverCap,r.watchlist.members,r.watchlist.completeSnapshot],[false,COUNT_ROWS,true]);}
  // More rows than the LIMIT allows cannot be a real answer.
  {const f=world();snapshot(f,['l1']);await failsWith(f,{tweak:answerN(COUNT_ROWS+2)},'malformed_response');}
  // No snapshot at all: incomplete, with no member count requested.
  {const e=rest(world());await run({argv:argv('--expect-version',String(HEAD)),env,fetchImpl:e.fetchImpl,log:()=>{}});assert.ok(!e.posts.some(sql=>sql.includes('FROM watchlist_member WHERE')),'no snapshot, no member count');}
 }
 // An incomplete snapshot (the members are not the pointer's film count) or version 0: the runtime states no membership.
 {
  const f=world();snapshot(f,['l1','l2']);sqlite(f,"DELETE FROM watchlist_member WHERE lid='l2'");
  const r=await reportOf(f);assert.ok(has(r,'watchlist_membership_unproven:snapshot_incomplete'));assert.equal(r.watchlist.completeSnapshot,false);assert.deepEqual([r.watchlist.filmCount,r.watchlist.members],[2,1]);
  assert.ok(has(await reportOf(world()),'watchlist_membership_unproven:snapshot_incomplete'),'version 0 with no snapshot');
 }
 // The source rules: epg mode and a held source each have the runtime's typed reason, and the projection authority is reported as a value.
 {
  const e=world();sqlite(e,"UPDATE watchlist_authority SET mode='epg' WHERE id=1");assert.ok(has(await reportOf(e),'section_degraded:watchlist:source_epg_mode'));
  const h=world();sqlite(h,"UPDATE watchlist_authority SET writes='held' WHERE id=1");const r=await reportOf(h);assert.ok(has(r,'section_degraded:watchlist:source_held'));assert.ok(!has(r,'section_degraded:watchlist:marker_not_served'));
 }
 // The identity of the pointer and of the published run is part of the COMPARED capture (as digests): a different snapshot or run between the two captures is movement; the report prints neither.
 {
  const f=world();snapshot(f,['l1']);
  let seen=0;
  const moved=await reportOf(f,{hook:sql=>{if(sql.startsWith('SELECT version,snapshot_id,film_count,effects_drained_version FROM watchlist_current')&&++seen===2)snapshot(f,['l1']);}});
  assert.ok(moved.blockers.includes('state_moved_between_captures'));
  const g=world();let reads=0;
  const run2=await reportOf(g,{hook:sql=>{if(sql.startsWith('SELECT mode,cutover,generation,programme_run_id FROM published_epg_authority')&&++reads===2)sqlite(g,`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run-2','published','${AT}','${'b'.repeat(64)}','${AT}');UPDATE published_epg_authority SET programme_run_id='run-2',generation=generation+1 WHERE id=1;`);}});
  assert.ok(run2.blockers.includes('state_moved_between_captures'),'a different programme run between the captures is movement');
  const printed=JSON.stringify(await reportOf(world()));
  assert.ok(!printed.includes('run-1'),'the programme run id is never printed');
  const availability=(await reportOf(world())).markers.find(item=>item.table==='published_epg_authority');
  assert.match(availability.values.runDigest,/^[0-9a-f]{64}$/);assert.equal(availability.values.generation,1);
 }
 // Availability: the runtime serves with the marker at d1/open and a programme run id; it does not read the generation table.
 {
  const n=world();sqlite(n,"UPDATE published_epg_authority SET programme_run_id=NULL WHERE id=1");
  const r=await reportOf(n);
  assert.ok(has(r,'section_degraded:availability:no_published_generation'));
  const g=world();sqlite(g,'DELETE FROM published_epg_generation');
  const gr=await reportOf(g);
  assert.ok(has(gr,'consistency:published_generation_row_absent_not_read_by_the_section'));assert.ok(!gr.observations.some(item=>item.startsWith('section_degraded:availability')),'the section does not degrade on the generation row');
 }
 // A held prediction authority still serves `predictions` (mode and generation) but not the readiness evidence: a readiness-specific observation, no silent pass.
 {
  const f=world();sqlite(f,"UPDATE prediction_domain_authority SET writes='held' WHERE id=1");
  const r=await reportOf(f);
  assert.ok(has(r,'readiness_unproven:prediction_marker_held'));assert.ok(!r.observations.some(item=>item.startsWith('section_degraded:predictions')),'the predictions section itself is served');
  assert.equal(r.needsOwnerDecision,true);
 }
}
console.log('film-aggregate-activation-preflight-production: strict REST reads (a malformed or unaccounted answer is a failure), typed values, section vs route findings, the bounded one-statement size-only G1 measure with its fence, the work ledger and envelope, the double capture and the sanitized report passed');
