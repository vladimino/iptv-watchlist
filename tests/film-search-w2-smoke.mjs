import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-878 S5b W2 smoke: the wiring (scripts/film-search-w2-adapter.mjs) over the existing sqlite
// D1 stand-in behind a fake provider transport — representative setup through one batch request,
// one writer-shaped atomic batch (alias + term/sort replacement) in a single provider request,
// readback through the same wiring, and the read-only production instance refusing unapproved SQL
// with zero provider calls. Fully offline: the fake transport executes rendered SQL on the stand-in
// and synthesizes provider-shaped meta from the stand-in's row counters (labelled approximation:
// per-statement rows_written lands on the batch's last item).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createW2Adapter,W2AdapterError} from '../scripts/film-search-w2-adapter.mjs';
import {d1Standin} from './d1-standin.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-w2-smoke-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const file=path.join(root,'shadow.sqlite');
const rowStats={read:0,written:0};
const standin=d1Standin(file,{rowStats});
let transportCalls=0;
async function fakeFetch(url,opts){
 transportCalls++;
 assert.ok(String(url).endsWith('/query'),'every provider call posts to the query endpoint: '+url);
 const body=JSON.parse(opts.body);
 const t0=performance.now();
 const meta=(readDelta,writeDelta)=>({rows_read:readDelta,rows_written:writeDelta,duration:Math.max(1,Math.round(performance.now()-t0))});
 if(Array.isArray(body.batch)){
  const before={...rowStats};
  const prepared=body.batch.map(s=>standin.prepare(s.sql).bind());
  const items=await standin.batch(prepared);
  const written=rowStats.written-before.written;
  return {ok:true,status:200,json:async()=>({success:true,result:items.map((item,i)=>({success:true,results:item.results||[],meta:meta(0,i===items.length-1?written:0)}))})};
 }
 const sql=body.sql;
 const isRead=/^\s*SELECT/i.test(sql);
 const before={...rowStats};
 let results=[];
 if(isRead)results=(await standin.prepare(sql).bind().all()).results;
 else await standin.prepare(sql).bind().run();
 return {ok:true,status:200,json:async()=>({success:true,result:[{success:true,results,meta:meta(rowStats.read-before.read,rowStats.written-before.written)}]})};
}
const target={accountId:'a'.repeat(32),apiToken:'test-token',endpoint:'https://api.cloudflare.com/client/v4'};
const UUID='3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb';
const shadow=createW2Adapter({target,databaseId:UUID,fetchImpl:fakeFetch});

// Representative setup through the wiring: schema + seed in single batch requests.
await shadow.db.batch([
 shadow.db.prepare('CREATE TABLE film (id TEXT PRIMARY KEY, original_title TEXT)').bind(),
 shadow.db.prepare('CREATE TABLE film_alias (film_id TEXT, kind TEXT, value TEXT)').bind(),
 shadow.db.prepare('CREATE TABLE film_search_term (kind TEXT, term TEXT, film_id TEXT, name_id INTEGER, src_mask INTEGER)').bind(),
 shadow.db.prepare('CREATE TABLE film_search_sort (film_id TEXT PRIMARY KEY, sort_key TEXT, unnamed INTEGER)').bind(),
]);
await shadow.db.batch([
 shadow.db.prepare('INSERT INTO film (id, original_title) VALUES (?,?)').bind('film:1','Old Title'),
 shadow.db.prepare('INSERT INTO film_alias (film_id, kind, value) VALUES (?,?,?)').bind('film:1','alias','Old Alias'),
 shadow.db.prepare('INSERT INTO film_search_term (kind, term, film_id, name_id, src_mask) VALUES (?,?,?,?,?)').bind('name','old title','film:1',0,1),
 shadow.db.prepare('INSERT INTO film_search_sort (film_id, sort_key, unnamed) VALUES (?,?,?)').bind('film:1','old title',0),
]);
assert.equal(transportCalls,2,'setup cost two provider requests total');

// One writer-shaped atomic batch: alias add + unit replacement (delete terms, insert name+gram, upsert sort).
const before=transportCalls;
await shadow.db.batch([
 shadow.db.prepare('INSERT INTO film_alias (film_id, kind, value) VALUES (?,?,?)').bind('film:1','alias','New Alias'),
 shadow.db.prepare('DELETE FROM film_search_term WHERE film_id=?').bind('film:1'),
 shadow.db.prepare('INSERT INTO film_search_term (kind, term, film_id, name_id, src_mask) VALUES (?,?,?,?,?)').bind('name','new title','film:1',0,1),
 shadow.db.prepare('INSERT INTO film_search_term (kind, term, film_id, name_id, src_mask) VALUES (?,?,?,?,?)').bind('gram','new','film:1',0,1),
 shadow.db.prepare('INSERT INTO film_search_sort (film_id, sort_key, unnamed) VALUES (?,?,?) ON CONFLICT(film_id) DO UPDATE SET sort_key=excluded.sort_key').bind('film:1','new title',0),
]);
assert.equal(transportCalls,before+1,'the whole writer batch is exactly one provider request');
const batchRecord=shadow.requests.at(-1);
assert.equal(batchRecord.kind,'batch');
assert.equal(batchRecord.statements.length,5);
assert.ok(batchRecord.metas.reduce((s,m)=>s+m.rows_written,0)>=5,'rows_written recorded from provider meta');

// Readback through the same wiring proves the index unit moved with the batch.
const terms=await shadow.db.prepare('SELECT term FROM film_search_term WHERE film_id=? ORDER BY term').bind('film:1').all();
assert.deepEqual(terms.results.map(r=>r.term),['new','new title']);
const sort=await shadow.db.prepare('SELECT sort_key FROM film_search_sort WHERE film_id=?').bind('film:1').first();
assert.deepEqual(sort,{sort_key:'new title'});
const aliases=await shadow.db.prepare('SELECT COUNT(*) AS n FROM film_alias WHERE film_id=?').bind('film:1').first();
assert.deepEqual(aliases,{n:2});

// Production instance over the same transport: approved read works, everything else sends nothing.
const prod=createW2Adapter({target,databaseId:UUID,fetchImpl:fakeFetch,readOnly:true});
const exported=await prod.exportRead('SELECT COUNT(*) AS n FROM film');
assert.deepEqual(exported.rows,[{n:1}]);
assert.equal(exported.meta.rows_written,0);
const callsAfterExport=transportCalls;
await assert.rejects(()=>prod.exportRead('DELETE FROM film'),/read-only SELECT/);
assert.throws(()=>prod.db.prepare('SELECT 1'),e=>e instanceof W2AdapterError&&e.code==='read_only_instance');
assert.equal(transportCalls,callsAfterExport,'unapproved SQL produced zero provider calls');
console.log('ok film-search-w2-smoke');
