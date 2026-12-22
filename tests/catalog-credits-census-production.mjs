import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-817 (ADR 0244 D8b): the dormant SELECT-only paced production reader of the credits-parity census
// (scripts/catalog-credits-census-production.mjs). Offline only: a D1 REST stub over a scratch sqlite database
// built from the real migration chain; no network, no credential value, no production access.
//  - arguments and GO pins: --status is local; --estimate needs --target iptv; --run needs HTTPS GO, --confirm census,
//    three 64-hex digests, --max-statements, --catchup-expectation, a new --report-file;
//  - the transport guard: only one SELECT / WITH...SELECT is sent, every other statement is refused BEFORE any
//    request, a response that reports a write stops the run;
//  - pacing: successive request starts are at least PACING_MIN_INTERVAL_MS apart;
//  - a full run over the stub: snapshotLevel observed (never consistent), coverageIdentity count-only, liveParity
//    and retirementReady false, the printed report is aggregate-only, the report file is mode 600;
//  - digest mismatch, catch-up expectation mismatch, a consistent claim and src/wrangler/build do not import it.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {chunkCredits,expectedDigest,canonicalJson,Plan} from '../src/catalog-enrichment-plan.js';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,OperatorStop} from '../scripts/published-epg-production.mjs';
import * as C from '../scripts/catalog-credits-census.mjs';
import * as Op from '../scripts/catalog-credits-census-production.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-credits-census-prod-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const runSql=(file,text,json=false)=>{const r=spawnSync('sqlite3',[...(json?['-json']:[]),'-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+(json?';':''),encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);const o=String(r.stdout).trim();return json&&o?JSON.parse(o):o;};
const T='2026-12-16T10:00:00.000Z',CLOSE='2026-12-16T12:00:00.000Z';
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const CATCHUP_CLOSED=`INSERT INTO catalog_enrichment_catchup (id,cursor,pass,pass_started_at,trigger_witness_at,last_residual,closed_at,revision,updated_at) VALUES (1,'',1,'${T}','${T}',0,'${CLOSE}',1,'${CLOSE}');`;
const CATCHUP_OPEN=`INSERT INTO catalog_enrichment_catchup (id,cursor,pass,pass_started_at,trigger_witness_at,last_residual,closed_at,revision,updated_at) VALUES (1,'',1,'${T}','${T}',NULL,NULL,1,'${T}');`;
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const template=path.join(root,'template.sqlite');
runSql(template,chain);
for(const text of ["UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])runSql(template,text);
assert.deepEqual(runSql(template,'SELECT mode,cutover FROM film_person_authority',true),[{mode:'d1',cutover:'open'}]);

const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const fid=n=>'film:f'+String(n).padStart(4,'0'),pid=(role,key)=>'person:'+role+'/'+key;
async function seedCurrent(file,{n=1,catchup='closed'}={}){
 const film=fid(n),anchor='A'+n,person=pid('actor','p'+n);
 const items=[{personId:person,role:'actor'}],digest=await expectedDigest(items),chunk=chunkCredits(items)[0];
 const expected=JSON.stringify({digest,total:1,items:chunk.items.map(item=>[item.personId,item.role])});
 const anchors={letterboxd:anchor,tmdb:null};
 const anchorDigest=crypto.createHash('sha256').update(canonicalJson({anchors:Plan.computeAnchors([{scheme:'letterboxd',value:anchor,trusted:1,conflicting:0,otherOwner:false,retired:false}]).digestRows})).digest('hex');
 const filmJson=JSON.stringify({applicable:['letterboxd'],anchors,anchorDigest});
 runSql(file,[
  catchup==='closed'?CATCHUP_CLOSED:catchup==='open'?CATCHUP_OPEN:'',
  `INSERT INTO film (id,contract_version,updated_at) VALUES (${q(film)},1,${q(T)});`,
  `INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(film)},1,${q(T)});`,
  `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(person)},${q(person.slice(7))},1,${q(T)});`,
  `INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES (${q(film)},${q(person)},'actor',0);`,
  `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(film)},'letterboxd',${q(anchor)},1,0);`,
  `INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,due_since,updated_at,plan_epoch,film_json) VALUES (${q(film)},'film','*',0,'active',NULL,${q(T)},${q(T)},3,${q(filmJson)});`,
  `INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,anchor,due_since,updated_at,refresh_epoch,source_version,expected_json,gaps_json) VALUES (${q(film)},'credits','letterboxd',0,'complete',NULL,${q(anchor)},${q(T)},${q(T)},1,'v1',${q(expected)},NULL);`
 ].join('\n'));
}

const GO='https://trello.com/c/Rqg2B3EJ#comment-d8b-census-go';
const env={D1_BACKFILL_ACCOUNT_ID:PRODUCTION_ACCOUNT_ID,D1_BACKFILL_API_TOKEN:'dummy-not-a-credential'};
const A=(...rest)=>rest;
const runArgv=(reportFile,extra=[])=>['--run','--target','iptv','--by','operator:AIR-817','--go',GO,'--confirm','census','--operator-sha256',Op.operatorSha256(),'--adapter-sha256',Op.adapterSha256(),'--statements-digest',C.statementsDigest(),'--max-statements','80','--catchup-expectation','closed','--report-file',reportFile,...extra];
const dumpOf=file=>String(spawnSync('sqlite3',[file,'.dump'],{encoding:'utf8',maxBuffer:1<<30}).stdout);
const stub=(file,identity,{wire}={wire:[]})=>async(url,init={})=>{
 wire.push({url:String(url),method:init.method||'GET',body:init.body?JSON.parse(init.body):null});
 if((init.method||'GET')==='GET')return new Response(JSON.stringify({success:true,result:identity}),{status:200});
 const sql=JSON.parse(init.body).sql;
 const r=spawnSync('sqlite3',['-json','-bail',file],{input:sql,encoding:'utf8',maxBuffer:1<<28});
 if(r.status!==0)return new Response(JSON.stringify({success:false,errors:[{message:String(r.stderr).slice(0,120)}]}),{status:400});
 const out=String(r.stdout).trim();
 return new Response(JSON.stringify({success:true,result:[{success:true,results:out?JSON.parse(out):[],meta:{rows_read:1,rows_written:0,changed_db:false}}]}),{status:200});
};
const identity={uuid:PRODUCTION_DATABASE_ID,name:PRODUCTION_DATABASE_NAME};
const stops=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.stack||error).slice(0,400));return error;}assert.fail('expected '+reason);};

// ===== 1. arguments, GO pins, --status local =====
{
 assert.throws(()=>Op.parseArgs(['--status','--target','iptv']),e=>e instanceof OperatorStop&&e.reason==='usage','status is local: no target');
 assert.throws(()=>Op.parseArgs(['--estimate']),e=>e.reason==='target_invalid');
 assert.throws(()=>Op.parseArgs(['--estimate','--target','other']),e=>e.reason==='target_invalid');
 assert.throws(()=>Op.parseArgs(['--estimate','--target','iptv','--go',GO]),e=>e.reason==='usage');
 assert.throws(()=>Op.parseArgs(['--run','--target','iptv']),e=>e.reason==='usage');
 assert.throws(()=>Op.parseArgs(['--run','--target','iptv','--by','operator:AIR-817']),e=>e.reason==='go_reference_required');
 assert.throws(()=>Op.parseArgs(['--run','--target','iptv','--by','x','--go','owner said yes','--confirm','census']),e=>e.reason==='go_reference_required');
 assert.throws(()=>Op.parseArgs(['--run','--target','iptv','--by','x','--go','http://trello.com/c/Rqg2B3EJ','--confirm','census']),e=>e.reason==='go_reference_required','HTTPS only');
 assert.throws(()=>Op.parseArgs(['--run','--target','iptv','--by','x','--go',GO,'--confirm','run','--operator-sha256',Op.operatorSha256(),'--adapter-sha256',Op.adapterSha256(),'--statements-digest',C.statementsDigest(),'--max-statements','80','--catchup-expectation','closed','--report-file','x.json']),e=>e.reason==='confirm');
 const almost=['--run','--target','iptv','--by','x','--go',GO,'--confirm','census','--operator-sha256',Op.operatorSha256(),'--adapter-sha256',Op.adapterSha256(),'--statements-digest',C.statementsDigest(),'--max-statements','80','--catchup-expectation','closed','--report-file','x.json'];
 const without=(name)=>{const out=[...almost];const i=out.indexOf(name);out.splice(i,2);return out;};
 assert.throws(()=>Op.parseArgs(without('--operator-sha256')),e=>e.reason==='usage');
 assert.throws(()=>Op.parseArgs(almost.map(x=>x===Op.operatorSha256()?x.slice(0,63):x)),e=>e.reason==='usage','the digest is 64 hex');
 assert.throws(()=>Op.parseArgs(without('--max-statements')),e=>e.reason==='max_statements_required');
 assert.throws(()=>Op.parseArgs(['--run','--target','iptv','--by','x','--go',GO,'--confirm','census','--operator-sha256',Op.operatorSha256(),'--adapter-sha256',Op.adapterSha256(),'--statements-digest',C.statementsDigest(),'--max-statements','80','--catchup-expectation','maybe','--report-file','x.json']),e=>e.reason==='catchup_expectation_required');
 assert.throws(()=>Op.parseArgs(without('--report-file')),e=>e.reason==='report_file_required');
 assert.throws(()=>Op.parseArgs(['--status','--run',...almost.slice(1)]),e=>e.reason==='usage','one command');
 assert.throws(()=>Op.parseArgs(['--bogus']),e=>e.reason==='unknown_argument');
 assert.deepEqual(Op.parseArgs([]).mode,'status');
 assert.deepEqual(Op.parseArgs(almost).mode,'run');
 assert.deepEqual(Op.PINNED_FILES,['scripts/catalog-credits-census-production.mjs','scripts/catalog-credits-census.mjs','scripts/d1-adapter.mjs','scripts/published-epg-production.mjs']);
 assert.match(Op.operatorSha256(),/^[0-9a-f]{64}$/);
 assert.match(Op.adapterSha256(),/^[0-9a-f]{64}$/);
 const envOut=[];assert.equal(await Op.main([],{env:{},fetchImpl:async()=>{throw new Error('network forbidden');},write:t=>envOut.push(t)}),0);
 const status=JSON.parse(envOut.join(''));
 assert.equal(status.operatorSha256,Op.operatorSha256());
 assert.equal(status.adapterSha256,Op.adapterSha256());
 assert.equal(status.statementsDigest,C.statementsDigest());
 assert.equal(status.snapshot.level,'observed');
 assert.equal(status.snapshot.atomic,false);
 assert.equal(status.snapshot.coverageIdentity,'count_only_membership_not_proven');
 assert.equal(status.claims.liveParity,false);
 assert.equal(status.claims.retirementReady,false);
 assert.match(status.production,/Merging authorizes nothing/);
 const spawned=spawnSync(process.execPath,['scripts/catalog-credits-census-production.mjs','--status'],{encoding:'utf8',env:{PATH:process.env.PATH}});
 assert.equal(spawned.status,0,spawned.stderr);
 assert.equal(JSON.parse(spawned.stdout).operatorSha256,Op.operatorSha256());
 assert.ok(!String(spawned.stderr||'').includes('D1_BACKFILL'));
}

// ===== 2. the transport guard =====
{
 const answered=[];
 const echo=async(url,init)=>{answered.push({url,init});return new Response(JSON.stringify({success:true,result:[{success:true,results:[],meta:{rows_read:3,rows_written:0,changed_db:false}}]}),{status:200});};
 const stats={requests:0,rowsRead:0,rowsWritten:0};
 const guarded=Op.readOnlyTransport(echo,stats);
 const post=sql=>guarded('https://example.invalid/accounts/a/d1/database/d/query',{method:'POST',body:JSON.stringify({sql})});
 for(const good of ['SELECT 1;','  select film_id FROM film WHERE id IN (SELECT value FROM json_each(\'["x"]\')) LIMIT 5;',"WITH g AS (SELECT 1 AS a) SELECT a FROM g;","SELECT 'update me; insert into x' AS t;"])await post(good);
 assert.equal(answered.length,4,'four reads went out');
 assert.equal(stats.rowsRead,12);assert.equal(stats.rowsWritten,0);
 const before=answered.length;
 for(const bad of ['INSERT INTO film (id) VALUES (1);','UPDATE film SET id=1;','DELETE FROM film;','DROP TABLE film;','PRAGMA writable_schema=1;','SELECT 1; DELETE FROM film;','CREATE INDEX i ON film (id);','REPLACE INTO film (id) VALUES (1);','','BEGIN;'])await assert.rejects(()=>post(bad),e=>e.reason==='write_or_unknown_statement_refused',bad);
 await assert.rejects(()=>guarded('https://example.invalid/x',{method:'POST',body:JSON.stringify({batch:[{sql:'SELECT 1'}]})}),e=>e.reason==='write_or_unknown_statement_refused','a batch body is refused');
 await assert.rejects(()=>guarded('https://example.invalid/x',{method:'DELETE'}),e=>e.reason==='write_or_unknown_statement_refused');
 await assert.rejects(()=>guarded('https://example.invalid/x',{method:'POST',body:'not json'}),e=>e.reason==='write_or_unknown_statement_refused');
 assert.equal(answered.length,before,'a refused statement never reaches the network');
 const writer=Op.readOnlyTransport(async()=>new Response(JSON.stringify({success:true,result:[{success:true,results:[],meta:{rows_written:2,changed_db:true}}]}),{status:200}),{requests:0,rowsRead:0,rowsWritten:0});
 await assert.rejects(()=>writer('https://example.invalid/x',{method:'POST',body:JSON.stringify({sql:'SELECT 1'})}),e=>e.reason==='read_reported_writes','an answer that reports a write stops the run');
}

// ===== 3. pacing =====
{
 const starts=[];
 let clock=1_000;
 const sleepCalls=[];
 const inner=async()=>{starts.push(clock);return new Response('ok',{status:200});};
 const paced=Op.pacedFetch(inner,{sleep:ms=>{sleepCalls.push(ms);clock+=ms;return Promise.resolve();},now:()=>clock,minIntervalMs:100});
 await paced('https://example.invalid/a',{method:'GET'});
 clock+=40;
 await paced('https://example.invalid/b',{method:'GET'});
 assert.deepEqual(sleepCalls,[60],'the second start waits the remainder of the interval');
 assert.equal(starts[1]-starts[0],100);
}

// ===== 4. digest mismatch refuses before any request; existing report file is untouched =====
{
 const reportFile=path.join(root,'exists.json');fs.writeFileSync(reportFile,'OLD',{mode:0o644});
 let requests=0;
 const fetchImpl=async()=>{requests++;throw new Error('network forbidden');};
 await stops(Op.main(runArgv(reportFile).map(x=>x===Op.operatorSha256()?'0'.repeat(64):x),{env,fetchImpl,write:()=>{}}),'operator_digest_mismatch');
 await stops(Op.main(runArgv(reportFile).map(x=>x===Op.adapterSha256()?'1'.repeat(64):x),{env,fetchImpl,write:()=>{}}),'adapter_digest_mismatch');
 await stops(Op.main(runArgv(reportFile).map(x=>x===C.statementsDigest()?'2'.repeat(64):x),{env,fetchImpl,write:()=>{}}),'statements_digest_mismatch');
 await stops(Op.main(runArgv(reportFile),{env,fetchImpl,write:()=>{}}),'report_file_exists');
 assert.equal(requests,0,'pins and an existing report file refuse before any request');
 assert.equal(fs.readFileSync(reportFile,'utf8'),'OLD');
}

// ===== 5. a full observed run over a stub, then catch-up / consistent / identity refusals =====
{
 const file=path.join(root,'world.sqlite');fs.copyFileSync(template,file);
 await seedCurrent(file,{catchup:'closed'});
 const before=dumpOf(file);
 const wire=[];
 const reportFile=path.join(root,'report.json');
 const printed=[];
 const code=await Op.main(runArgv(reportFile),{env,fetchImpl:stub(file,identity,{wire}),write:t=>printed.push(t),sleep:async()=>{}});
 assert.equal(code,0,printed.join(''));
 const report=JSON.parse(printed.join(''));
 assert.equal(report.verdict,'observed',JSON.stringify(report.reasons));
 assert.equal(report.snapshot.level,'observed');
 assert.equal(report.snapshot.atomic,false);
 assert.equal(report.snapshot.coverageIdentity,'count_only_membership_not_proven');
 assert.equal(report.claims.liveParity,false);
 assert.equal(report.claims.retirementReady,false);
 assert.equal(report.accounting.classified,1);
 assert.equal(report.classes.plan_current,1);
 assert.ok(wire.length>0);
 const posts=wire.filter(item=>item.method==='POST');
 assert.ok(posts.length>0&&posts.every(item=>typeof item.body.sql==='string'&&item.body.batch===undefined&&/^\s*(select|with)\b/i.test(item.body.sql)),'every request on the wire is a single read');
 assert.equal(wire[0].method,'GET','the target identity is read first');
 assert.equal(report.operator.transport.rowsWritten,0);
 assert.equal(dumpOf(file),before,'the database is byte-for-byte unchanged');
 const text=printed.join('');
 assert.ok(!/film:|person:/.test(text),'the printed report is aggregate-only');
 assert.equal(fs.statSync(reportFile).mode&0o777,0o600);
 assert.deepEqual(JSON.parse(fs.readFileSync(reportFile,'utf8')).verdict,'observed');
 assert.equal(report.operator.catchupExpectation,'closed');
 assert.equal(report.snapshot.catchup.state,'closed');
 assert.equal(report.snapshot.catchup.lastResidual,0);

 const est=[];
 await Op.main(['--estimate','--target','iptv'],{env,fetchImpl:stub(file,identity,{wire:[]}),write:t=>est.push(t),sleep:async()=>{}});
 const estimate=JSON.parse(est.join(''));
 assert.equal(estimate.cohort,1);
 assert.equal(estimate.snapshotLevel,'observed');
 assert.equal(estimate.catchup.state,'closed');
 assert.equal(estimate.coverageIdentity,'count_only_membership_not_proven');

 wire.length=0;
 await stops(Op.main(['--estimate','--target','iptv'],{env,fetchImpl:stub(file,{uuid:'00000000-0000-0000-0000-000000000000',name:'other'},{wire}),write:()=>{},sleep:async()=>{}}),'target_identity_mismatch');
 assert.deepEqual(wire.map(item=>item.method),['GET'],'only the identity read went out');

 const openFile=path.join(root,'open.sqlite');fs.copyFileSync(template,openFile);
 await seedCurrent(openFile,{catchup:'open'});
 await stops(Op.main(runArgv(path.join(root,'open-report.json')),{env,fetchImpl:stub(openFile,identity,{wire:[]}),write:()=>{},sleep:async()=>{}}),'catchup_expectation_mismatch');

 const claimed=path.join(root,'claimed.json');
 await stops(Op.main(runArgv(claimed),{env,fetchImpl:stub(file,identity,{wire:[]}),write:()=>{},sleep:async()=>{},census:async()=>({verdict:'consistent',snapshot:{level:'immutable_replica',atomic:true},claims:{}})}),'observed_reader_claimed_consistent');
 assert.ok(!fs.existsSync(claimed),'a consistent claim writes no report');
}

// ===== 6. unreachable from runtime =====
{
 const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?walk(path.join(dir,entry.name)):[path.join(dir,entry.name)]);
 for(const file of walk('src').filter(name=>/\.(js|mjs|ts)$/.test(name)))assert.ok(!fs.readFileSync(file,'utf8').includes('catalog-credits-census-production'),file+' must not import the production census');
 for(const file of ['wrangler.jsonc','build.mjs'])assert.ok(!fs.readFileSync(file,'utf8').includes('catalog-credits-census-production'),file+' does not reference it');
}

console.log('catalog-credits-census-production: ok');
