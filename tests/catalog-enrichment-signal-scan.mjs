import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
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

// A new signal kind must be placed on purpose: the Film lane names its kinds (fail-closed), so a kind added by a later migration has to be
// listed here AND in the Film-lane statements (or in the Person lane), never silently skipped.
const checkKinds=sqlite3Kinds();
function sqlite3Kinds(){
 const r=sqliteSync(['-json','-bail',file],{input:"SELECT sql FROM sqlite_master WHERE type='table' AND name='enrichment_signal';",encoding:'utf8'});
 const sql=JSON.parse(r.stdout)[0].sql;
 return [...(/kind TEXT NOT NULL CHECK \(kind IN \(([^)]*)\)\)/.exec(sql)?.[1]||'').matchAll(/'([a-z_]+)'/g)].map(m=>m[1]).sort();
}
assert.deepEqual(checkKinds,['admitted','anchor_changed','person_admitted','person_changed','present','protection_released','source_changed'],'the signal kinds changed: classify the new kind into the Film lane (store.js runnableSignals) or the Person lane');

// One merged-away Film with a pending `present` signal (the film-insert trigger emits it), so mootPresent selects and counts.
sqlite(`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:synthetic:a',2,NULL,'a','${T}'),('film:synthetic:b',2,NULL,'b','${T}');
 INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:synthetic:a','film:synthetic:b','${T}');`);
const seen=[];
const env={DB:d1Standin(file,{onQuery:async text=>{seen.push(text);}})};
await S.runnableSignals(env,{now:T,universal:true});
await S.runnableSignals(env,{now:T,universal:false});
await S.mootPending(env);
await S.mootPresent(env,{generation:0,leaseId:'lease-synthetic-aaaaaaaa',now:T,pick:{enabled:true}});
const statements=[...new Set(seen.filter(text=>/FROM enrichment_signal s\b/.test(text)))];
assert.ok(statements.some(text=>/film_redirect r WHERE r\.from_id=s\.subject\) LIMIT \d+/.test(text)),'mootPresent select is exercised');
assert.ok(statements.length>=6,'the Film lane reads its signals through at least four statements, saw '+statements.length);
for(const text of statements){
 const plan=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+text.replace(/;\s*$/,'')+';',encoding:'utf8'}).stdout;
 assert.ok(!plan.includes('enrichment_signal_by_state'),'a Film-lane signal read must not walk the pending set of every kind:\n'+text.slice(0,160)+'\n'+plan);
 assert.match(plan,/sqlite_autoindex_enrichment_signal_1 \(kind=\?\)/,'a Film-lane signal read searches by kind:\n'+plan);
}
// Behaviour is unchanged: the only runnable signal is the live Film's `present`; the Person inbox is never selected by the Film lane.
const runnable=await S.runnableSignals(env,{now:T,universal:true});
assert.deepEqual(runnable.map(row=>[row.kind,row.subject]),[['present','film:synthetic:b']]);
console.log('catalog-enrichment-signal-scan: ok ('+statements.length+' statements)');
