import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-712: the offline census operator is read-only, exact-allowlisted, budgeted, pinned and truthful about what it does not know.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {d1Standin} from './d1-standin.mjs';
import {runCensus,restQuery,writeCensus,main,CensusError,CENSUS_SCHEMA,CENSUS_SQL} from '../scripts/prediction-alias-census.mjs';

const sha=text=>createHash('sha256').update(text).digest('hex');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'census-'));
const quote=value=>"'"+String(value).replace(/'/g,"''")+"'";
function world({link='ok',queue}={}){
 const file=path.join(dir,'w'+Math.random().toString(36).slice(2)+'.sqlite');
 const db=d1Standin(file,{});
 for(const name of fs.readdirSync('migrations').filter(n=>/^\d{4}_.*\.sql$/.test(n)).sort())db.sql(fs.readFileSync('migrations/'+name,'utf8'));
 db.sql("UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1' WHERE id=1;UPDATE discovery_authority SET mode='d1' WHERE id=1;UPDATE watchlist_authority SET mode='d1' WHERE id=1");
 const film=(n,tm,lid,extra='')=>db.sql(`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:${n}',1,'t');INSERT INTO film_external_id VALUES ('film:${n}','tmdb','${tm}',1,0,NULL);INSERT INTO film_external_id VALUES ('film:${n}','letterboxd','${lid}',1,0,NULL);${extra}`);
 const pointer=(id,hash)=>db.sql(`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES ('${id}','k/${id}','${hash}','t','{}')`);
 film(1,'100','aaa');film(2,'200','bbb');film(3,'300','ccc');
 pointer('aaa','h1');pointer('tmdb_100','h2');pointer('bbb','h3');
 db.sql("INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('tmdb_100','100','movie','x',1,'current','{}'),('tmdb_300','300','movie','y',1,'current','{}')");
 db.sql(`INSERT INTO prediction_queue (seq,chunk_text,generation) VALUES (0,${quote(JSON.stringify(queue??{pending:['tmdb_200','tmdb_300'],hotPending:[],coldPending:[],retries:{tmdb_300:{kind:'x'}}}))},0)`);
 if(link!=='absent'){
  const body=link==='bad'?'{':JSON.stringify({'letterboxd:aaa':'f1','tmdb:100':'f1','letterboxd:zzz':'f1','letterboxd:ccc':'f3'});
  db.sql(`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('letterboxd/facts/links.json',0,${quote(body)},'${link==='bad'?'x':sha(body)}','t')`);
 }
 return db;
}
const asQuery=db=>async(sql,params)=>(await db.prepare(sql).bind(...params).all()).results;

// 1. Counts, with the second pointer, single holder with another spelling queued, seeds and candidates.
{
 const out=await runCensus({query:asQuery(world()),scriptSha256:'t'});
 assert.equal(out.schema,CENSUS_SCHEMA);
 const c=out.counts;
 assert.equal(c.films.total,3);
 assert.equal(c.holders.filmsWithSecondPointer,1);
 assert.equal(c.holders.secondPointerDifferentBodyHash,1);
 assert.equal(c.holders.filmsByHolderSpellings.several,1);assert.equal(c.holders.filmsByHolderSpellings.one,1);assert.equal(c.holders.filmsByHolderSpellings.none,1);
 assert.equal(c.singleHolderWithQueuedOtherSpelling,1);
 assert.equal(c.seeds.filmsAllSeedsPresent+c.seeds.filmsSomeSeedAbsent+c.seeds.filmsNoSeedPresent+c.seeds.filmsUnproven,3);
 assert.equal(c.seeds.filmsSomeSeedAbsent,1);
 assert.equal(c.seeds.filmsWithUnresolvedOrUnknownCandidates,1);
 assert.equal(c.decision.population.includes('not eligibleEnrichmentFilms'),true);
 assert.equal(c.decision.intersections.admissionOnly.two.several.allSeedsPresent,1);
 assert.equal(c.decision.intersections.admissionOnly.two.none.someSeedAbsent,1);
 assert.equal(c.decision.intersections.historicalHolderOnly.two.one.noSeedPresent,1);
 assert.equal(c.decision.unmappedKeys,0);
 assert.equal(out.basis.queue.digest,out.basis.queue.digestAfter);
 assert.equal(c.keys.bySource.catalog,2);
 assert.equal(out.basis.link.state,'ok');
 assert.match(out.completeness.linkIndex,/NOT read/);
 assert.equal(out.completeness.currentness,'unknown');
 assert.ok(out.cost.statements>0&&out.cost.statements<40&&out.cost.rowsRead>0);
 assert.doesNotMatch(JSON.stringify(out),/film:|tmdb_|"aaa"|"bbb"/);
}
// 2. Absent, malformed and unreadable evidence is unknown, never zero.
for(const link of ['absent','bad']){
 const out=await runCensus({query:asQuery(world({link})),scriptSha256:'t'});
 assert.notEqual(out.basis.link.state,'ok');
 assert.equal(out.counts.seeds.filmsAllSeedsPresent,null);
 assert.equal(out.counts.decision.intersections,null);
 assert.match(out.completeness.linkIndex,/null/);
}
{
 const out=await runCensus({query:asQuery(world({queue:{}})),scriptSha256:'t'});
 assert.equal(out.counts.queue.verified,false);
 assert.equal(out.counts.queue.pendingKeys,null);
 assert.equal(out.counts.holders.retryKeysOnly,null);
}
// 3. The transport boundary: not on the allowlist, a write, a second statement, budgets.
{
 const db=world(),q=asQuery(db);
 await assert.rejects(runCensus({query:q,budget:{statements:3}}),/budget/);
 await assert.rejects(runCensus({query:q,budget:{rows:1}}),/budget/);
 await assert.rejects(runCensus({query:q,clock:(()=>{let t=0;return()=>t+=100000;})(),budget:{wallMs:50000}}),/budget/);
 let calls=0;
 await assert.rejects(runCensus({query:async()=>{calls++;if(calls===1)throw new CensusError('reader refused',2);return [{mode:'d1',cutover:'open',generation:1}];}}),/reader refused/);
 assert.equal(calls,1);
 await assert.rejects(runCensus({query:async()=>({rows:[{mode:'d1',cutover:'open',generation:1}],rowsRead:400001}),budget:{rows:1000}}),/crossed/);
}
// 4. Non-progress paging.
{
 const q=asQuery(world());
 const query=async(sql,p)=>{if(/FROM discovery_admission/.test(sql)&&!/FROM discovery_admission LIMIT 1/.test(sql))return [{film_id:'b'},{film_id:'a'}];return q(sql,p);};
 await assert.rejects(runCensus({query,budget:{page:2}}),/no progress/);
}
// 5. restQuery demands exactly one successful result with zero-write accounting.
{
 const allow=new Map([[sha('SELECT 1'),null]]);
 const mk=(body,ok=true)=>restQuery({accountId:'a'.repeat(32),apiToken:'t',databaseId:'d',allowlist:allow,fetchImpl:async()=>({ok,status:ok?200:500,json:async()=>body})});
 const meta={changed_db:false,rows_written:0,rows_read:3};
 assert.deepEqual(await mk({success:true,result:[{success:true,results:[{a:1}],meta}]})('SELECT 1'),{rows:[{a:1}],rowsRead:3});
 await assert.rejects(restQuery({accountId:'a'.repeat(32),apiToken:'t',databaseId:'d',allowlist:allow,fetchImpl:async()=>({ok:true,status:200,json:async()=>({success:true,result:[{success:true,results:[],meta}]})})})('DELETE FROM film'),/allowlist/);
 for(const bad of [
  {success:true,result:[]},{success:true,result:[{results:[],meta},{results:[],meta}]},{success:true,result:[{results:null,meta}]},
  {success:true,result:[{results:[],meta:{changed_db:false,rows_read:1}}]},{success:true,result:[{success:true,results:[],meta:{changed_db:false,rows_read:1.5}}]},{success:true,result:[{results:[],meta}]},
  {success:true,result:[{results:[],meta:{changed_db:false,rows_written:0}}]},{success:false,result:[{results:[],meta}]},
 ])await assert.rejects(mk(bad)('SELECT 1',['secret-param']),e=>e instanceof CensusError&&!/secret-param|SELECT 1/.test(e.message));
 await assert.rejects(restQuery({accountId:'a',apiToken:'t',databaseId:'d',timeoutMs:5,allowlist:allow,fetchImpl:(u,{signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted'))))})('SELECT 1'),/timed out/);
}
// 6. Markers that move during the read make the cut inconclusive.
{
 const db=world(),q=asQuery(db);let n=0;
 const query=async(sql,p)=>{if(/FROM ratings_domain_authority WHERE id=1$/.test(sql)&&++n===2)return [{mode:'d1',cutover:'open',generation:9}];return q(sql,p);};
 await assert.rejects(runCensus({query}),/moved/);
 const held=world();held.sql("UPDATE ratings_domain_authority SET cutover='held'");
 await assert.rejects(runCensus({query:asQuery(held)}),/ratings/);
 const discoveryHeld=world();discoveryHeld.sql("UPDATE discovery_authority SET cutover='held'");
 await assert.rejects(runCensus({query:asQuery(discoveryHeld)}),/discovery/);
 const watchHeld=world();watchHeld.sql("UPDATE watchlist_authority SET writes='held'");
 await assert.rejects(runCensus({query:asQuery(watchHeld)}),/Watchlist/);
 const watchMissing=world();watchMissing.sql('DELETE FROM watchlist_current');
 await assert.rejects(runCensus({query:asQuery(watchMissing)}),/Watchlist/);
 let discoveryReads=0;
 const movedDiscovery=asQuery(world());
 await assert.rejects(runCensus({query:async(sql,p)=>{if(/FROM discovery_authority WHERE id=1$/.test(sql)&&++discoveryReads===2)return [{mode:'d1',cutover:'open',generation:9}];return movedDiscovery(sql,p);}}),/moved/);
}
// 7. Output validation: outside the repository, never overwritten, never a link; pins checked before any read.
{
 const out=path.join(dir,'o.json');
 const w=await writeCensus({a:1},out);assert.equal(w.sha256,sha(fs.readFileSync(out,'utf8')));
 assert.equal(fs.statSync(out).mode&0o777,0o600);
 await assert.rejects(writeCensus({a:1},out),/never overwritten/);
 let called=0;const fetchImpl=async()=>{called++;throw new Error('no');};
 const env={D1_BACKFILL_ACCOUNT_ID:'a'.repeat(32),D1_BACKFILL_API_TOKEN:'t',D1_BACKFILL_DATABASE_ID:'0'.repeat(8)+'-0000-0000-0000-'+'0'.repeat(12)};
 const run=async argv=>{process.exitCode=0;const errors=[];const orig=console.error;console.error=m=>errors.push(m);try{await main(argv,{env,fetchImpl});}finally{console.error=orig;}const code=process.exitCode;process.exitCode=0;return {code,errors};};
 const self=sha(fs.readFileSync('scripts/prediction-alias-census.mjs','utf8'));
 const pin=['--account',env.D1_BACKFILL_ACCOUNT_ID];
 let r=await run(['--output',path.join(dir,'p.json'),'--database',env.D1_BACKFILL_DATABASE_ID,...pin,'--script-sha256','0'.repeat(64)]);assert.equal(r.code,2);
 r=await run(['--output',path.join(dir,'p.json'),'--database','1'.repeat(8)+'-0000-0000-0000-'+'0'.repeat(12),...pin,'--script-sha256',self]);assert.equal(r.code,2);
 r=await run(['--output',path.join(dir,'p.json'),'--database',env.D1_BACKFILL_DATABASE_ID,'--account','b'.repeat(32),'--script-sha256',self]);assert.equal(r.code,2);
 r=await run(['--max-statements','1','--output',path.join(dir,'p.json'),'--database',env.D1_BACKFILL_DATABASE_ID,...pin,'--script-sha256',self]);assert.equal(r.code,2);
 r=await run(['--output',path.resolve('inside.json'),'--database',env.D1_BACKFILL_DATABASE_ID,...pin,'--script-sha256',self]);assert.equal(r.code,2);
 r=await run(['--output','rel.json','--database',env.D1_BACKFILL_DATABASE_ID,...pin,'--script-sha256',self]);assert.equal(r.code,2);
 fs.symlinkSync(out,path.join(dir,'l.json'));
 r=await run(['--output',path.join(dir,'l.json'),'--database',env.D1_BACKFILL_DATABASE_ID,...pin,'--script-sha256',self]);assert.equal(r.code,2);
 assert.equal(called,0);
 r=await run(['--output',path.join(dir,'q.json'),'--database',env.D1_BACKFILL_DATABASE_ID,...pin,'--script-sha256',self]);assert.equal(r.code,3);assert.equal(called,1);
 const stopped=JSON.parse(fs.readFileSync(path.join(dir,'q.json'),'utf8'));
 assert.equal(stopped.complete,false);assert.equal(stopped.counts,null);assert.ok(stopped.cost&&Number.isInteger(stopped.cost.statements));
 assert.doesNotMatch(stopped.reason,/SELECT|secret|Bearer/);
}
{
 const db=world();
 db.sql("INSERT INTO film (id,contract_version,updated_at) VALUES ('film:9',1,'t'),('film:4',1,'t')");
 db.sql("INSERT INTO film_external_id VALUES ('film:9','tmdb','999',1,0,NULL),('film:4','tmdb','400',1,0,NULL),('film:4','letterboxd','ddd',1,0,NULL)");
 db.sql("INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('tmdb_400','400','movie','z',1,'current','{}')");
 db.sql("INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r1','film:9','retire','ddd','999','1','{}','{\"by\":\"owner\",\"at\":\"t\",\"source\":\"t\"}','owner_request','{}','t')");
 const index={'letterboxd:ddd':'f4','tmdb:400':'f4','tmdb:999':'f4'};
 const body=JSON.stringify(index);
 db.sql('DELETE FROM ratings_document');
 db.sql(`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES ('letterboxd/facts/links.json',0,${quote(body)},'${sha(body)}','t')`);
 const out=await runCensus({query:asQuery(db),scriptSha256:'t'});
 assert.equal(out.counts.films.total,4);
 assert.equal(out.counts.seeds.filmsWithOnlySettledCandidates,0);
 assert.equal(out.counts.decision.intersections.admissionOnly.two.none.allSeedsPresent,1);
 assert.equal(out.counts.seeds.filmsWithUnresolvedOrUnknownCandidates>=1,true);
}
{
 const out=await runCensus({query:asQuery(world()),scriptSha256:'t'});
 const catalog=out.cost.requests.filter(r=>r.kind==='catalog');
 assert.ok(catalog.length>=1);
 for(const request of out.cost.requests){
  assert.equal(Object.keys(request).sort().join(','),'bytes,elapsedMs,kind,rowsRead,rowsReturned');
  assert.equal(JSON.stringify(request).includes('tmdb_'),false);
 }
 const db=path.join(dir,'plan.sqlite');
 execFileSync('sqlite3',[db,"CREATE TABLE discovery_admission (film_id TEXT PRIMARY KEY, tmdb_id TEXT NOT NULL, media_kind TEXT NOT NULL, state TEXT NOT NULL); CREATE UNIQUE INDEX discovery_admission_identity ON discovery_admission(media_kind, tmdb_id);"]);
 const plan=execFileSync('sqlite3',[db,'EXPLAIN QUERY PLAN '+CENSUS_SQL.catalog],{encoding:'utf8'});
 assert.match(plan,/discovery_admission_identity \(media_kind=\? AND tmdb_id>\?\)/);
 assert.doesNotMatch(plan,/TEMP B-TREE/);
 const old="SELECT film_id FROM discovery_admission WHERE state='current' AND media_kind='movie' AND film_id>? ORDER BY film_id LIMIT ?";
 const oldPlan=execFileSync('sqlite3',[db,'EXPLAIN QUERY PLAN '+old],{encoding:'utf8'});
 assert.match(oldPlan,/TEMP B-TREE FOR ORDER BY/);
}
console.log('prediction-alias-census: ok');
