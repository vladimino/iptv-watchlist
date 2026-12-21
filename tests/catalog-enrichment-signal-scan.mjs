// P1 503 incident (2026-12-21): after the Person scope activation ~200k pending `person_admitted` signals sat at the head of
// `enrichment_signal_by_state (state, armed_at)`. Every Film-lane selection (kind 'present' / 'admitted' / the Film kinds) walked
// that whole pending set (~205k rows_read per call, ~1000 calls an hour), D1 reported d1_overloaded and the Finds/view/available
// routes answered 503. Film-lane statements must address their own kinds through the primary key (kind, subject, source, part).
// Real migrated schema, synthetic ids only. A plan is checked, not a timing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as S from '../src/catalog-enrichment-store.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-signal-scan-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const file=path.join(root,'w.sqlite');
const sqlite=text=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r;};
sqlite(fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const T='2026-12-21T12:00:00.000Z';
sqlite(`INSERT INTO enrichment_signal (kind,subject,version,acked_version,state,armed_at)
 WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<4000)
 SELECT 'person_admitted','person:synthetic:'||i,1,0,'pending','2026-12-21T12:'||printf('%02d',i%60)||':00.'||printf('%03d',i%1000)||'Z' FROM n`);

const seen=[];
const env={DB:d1Standin(file,{onQuery:async text=>{seen.push(text);}})};
await S.runnableSignals(env,{now:T,universal:true});
await S.runnableSignals(env,{now:T,universal:false});
await S.mootPending(env);
const statements=[...new Set(seen.filter(text=>/FROM enrichment_signal s\b/.test(text)))];
assert.ok(statements.length>=4,'the Film lane reads its signals through at least four statements, saw '+statements.length);
for(const text of statements){
 const plan=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+text.replace(/;\s*$/,'')+';',encoding:'utf8'}).stdout;
 assert.ok(!plan.includes('enrichment_signal_by_state'),'a Film-lane signal read must not walk the pending set of every kind:\n'+text.slice(0,160)+'\n'+plan);
 assert.match(plan,/sqlite_autoindex_enrichment_signal_1 \(kind=\?\)/,'a Film-lane signal read searches by kind:\n'+plan);
}
// Behaviour is unchanged: no Film signal is runnable, and the Person inbox is never selected by the Film lane.
assert.deepEqual(await S.runnableSignals(env,{now:T,universal:true}),[]);
console.log('catalog-enrichment-signal-scan: ok ('+statements.length+' statements)');
