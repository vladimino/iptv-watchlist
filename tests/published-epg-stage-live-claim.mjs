// AIR-946 O4c. The unnumbered partial index on published_epg_stage. The numbered chain does not apply it.
// A throwaway envelope proves the 0080 refusal shape. Nothing here is a production migration.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as D from '../src/catalog-enrichment-drain.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-epg-index-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const CARRIER=fs.readFileSync('migrations/staged/published-epg-stage-live-claim.sql','utf8');
const CREATE="CREATE INDEX published_epg_stage_live_claim ON published_epg_stage (claim_expires_at) WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL;";
assert.match(CARRIER,new RegExp(CREATE.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
assert.equal(CARRIER.split('\n').filter(line=>!line.startsWith('--')).join('\n').includes('schema_contract'),false);
assert.deepEqual(fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&fs.readFileSync('migrations/'+name,'utf8').includes('published_epg_stage_live_claim')),['0081_published_epg_stage_live_claim.sql']);
assert.equal(fs.readFileSync('src/catalog-enrichment-drain.js','utf8').includes('published_epg_stage_live_claim'),false);

const template=path.join(root,'template.sqlite');
const chain=upTo=>fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=upTo).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
assert.equal(sqlite(template,chain(80)).status,0);
const full=path.join(root,'full.sqlite');
assert.equal(sqlite(full,chain(81)).status,0);
assert.equal(rows(full,'SELECT version FROM schema_contract WHERE id=1')[0].version,81);
assert.match(rows(full,"SELECT sql FROM sqlite_master WHERE name='published_epg_stage_live_claim'")[0].sql,/published_epg_stage_live_claim/);
const version=()=>rows(template,'SELECT version FROM schema_contract WHERE id=1')[0].version;
const HEAD=version();
assert.ok(HEAD>=80);
assert.equal(rows(template,"SELECT name FROM sqlite_master WHERE name='published_epg_stage_live_claim'").length,0);

const T='2026-12-15T12:00:00.000Z';
const base=Date.parse(T);
const sha='d'.repeat(64);
let n=0;
function copy(){
 const file=path.join(root,'c-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 const stage=(id,state,claim)=>`INSERT INTO published_epg_stage (programme_run_id,target_programme_run_id,phase,payload_sha256,state,owner_token,claim_nonce,claim_generation,claim_expires_at,chunk_count,member_count,show_count,document_count,created_at,updated_at) VALUES ('${id}','${id}','published','${sha}','${state}','tok',NULL,1,${claim==null?'NULL':claim},1,0,0,0,'${T}','${T}')`;
 let sql='';
 for(let i=0;i<30;i++)sql+=stage('h'+i,'published',base-86_400_000)+';';
 sql+=[stage('load','loading',base+50_000),stage('val','validated',base+10_000),stage('bare','loading',null),stage('old','validated',base-1),stage('edge','loading',base)].join(';');
 assert.equal(sqlite(file,sql).status,0);
 return file;
}
const fingerprint=file=>rows(file,'SELECT * FROM published_epg_stage ORDER BY programme_run_id');
const indexSql=file=>{const found=rows(file,"SELECT sql FROM sqlite_master WHERE type='index' AND name='published_epg_stage_live_claim'");return found.length?found[0].sql:null;};
const ver=file=>rows(file,'SELECT version FROM schema_contract WHERE id=1')[0].version;
const guard=(pred)=>`(SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = ${pred})
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_epg_stage')
 AND (SELECT COUNT(*) FROM pragma_table_info('published_epg_stage') WHERE name IN ('state','claim_expires_at')) = 2
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'published_epg_stage_live_claim')`;
const envelope=(pred,tail='COMMIT;')=>`BEGIN;
INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 ${guard(pred)}
);
${CREATE}
UPDATE schema_contract SET version = ${pred+1}, note = 'staged live-claim index proof' WHERE id = 1 AND version = ${pred};
${tail}
`;

{
 const file=copy();
 const before=fingerprint(file);
 assert.equal(sqlite(file,CARRIER).status,0);
 assert.deepEqual(fingerprint(file),before);
 assert.equal(ver(file),HEAD);
 assert.equal(indexSql(file),CREATE.slice(0,-1));
 const live=rows(file,"SELECT programme_run_id FROM published_epg_stage WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL ORDER BY programme_run_id").map(row=>row.programme_run_id);
 assert.deepEqual(live,['edge','load','old','val']);
 const plan=sqliteSync(['-bail',file],{input:"EXPLAIN QUERY PLAN SELECT MAX(claim_expires_at) AS expiresAt FROM published_epg_stage WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL AND claim_expires_at>"+base+';\n',encoding:'utf8'});
 assert.equal(plan.status,0);
 assert.match(plan.stdout,/published_epg_stage_live_claim/);
 const again=sqlite(file,CARRIER);
 assert.notEqual(again.status,0);
 assert.equal(indexSql(file),CREATE.slice(0,-1));
 assert.equal(ver(file),HEAD);
 assert.deepEqual(fingerprint(file),before);
 const bare=path.join(root,'bare.sqlite');
 assert.notEqual(sqlite(bare,CARRIER).status,0);
 const plain=copy();
 const indexed=copy();
 assert.equal(sqlite(indexed,CARRIER).status,0);
 const window=async (file,now)=>D.epgPublicationWindow({DB:d1Standin(file)},now);
 const maxOf=(file,now)=>rows(file,"SELECT MAX(claim_expires_at) AS expiresAt FROM published_epg_stage WHERE state IN ('loading','validated') AND claim_expires_at IS NOT NULL AND claim_expires_at>"+now)[0].expiresAt;
 const both=async (sql,now)=>{
  assert.equal(sqlite(plain,sql).status,0);
  assert.equal(sqlite(indexed,sql).status,0);
  assert.deepEqual(fingerprint(plain),fingerprint(indexed));
  assert.equal(maxOf(plain,now),maxOf(indexed,now));
  assert.deepEqual(await window(plain,now),await window(indexed,now));
  return window(indexed,now);
 };
 assert.deepEqual(await window(plain,base),await window(indexed,base));
 assert.deepEqual(await window(indexed,base),{until:base+D.EPG_RECHECK_MS,evidence:'epg_stage'});
 const fresh=`INSERT INTO published_epg_stage (programme_run_id,target_programme_run_id,phase,payload_sha256,state,owner_token,claim_nonce,claim_generation,claim_expires_at,chunk_count,member_count,show_count,document_count,created_at,updated_at) VALUES ('fresh','fresh','published','${sha}','loading','tok',NULL,1,${base+80_000},1,0,0,0,'${T}','${T}')`;
 assert.deepEqual(await both(fresh,base),{until:base+D.EPG_RECHECK_MS,evidence:'epg_stage'});
 assert.equal(maxOf(indexed,base),base+80_000);
 const renew=`UPDATE published_epg_stage SET claim_expires_at=${base+90_000}, updated_at='${T}' WHERE programme_run_id='load' AND state='loading' AND claim_expires_at>${base}`;
 await both(renew,base);
 const toValidated=`UPDATE published_epg_stage SET state='validated', claim_expires_at=${base+90_000}, updated_at='${T}' WHERE programme_run_id='load' AND state IN ('loading','validated') AND claim_expires_at>${base}`;
 await both(toValidated,base);
 assert.equal(rows(indexed,"SELECT state FROM published_epg_stage WHERE programme_run_id='load'")[0].state,'validated');
 const publish=`UPDATE published_epg_stage SET state='published', updated_at='${T}' WHERE programme_run_id IN ('load','val') AND state='validated'`;
 await both(publish,base);
 const clear=`UPDATE published_epg_stage SET claim_expires_at=NULL, updated_at='${T}' WHERE programme_run_id='old'`;
 await both(clear,base);
 const shorten=`UPDATE published_epg_stage SET claim_expires_at=${base+1000}, updated_at='${T}' WHERE programme_run_id='fresh' AND state='loading' AND claim_expires_at>${base}`;
 assert.deepEqual(await both(shorten,base),{until:base+1000,evidence:'epg_stage'});
 const expire=`UPDATE published_epg_stage SET claim_expires_at=${base}, updated_at='${T}' WHERE programme_run_id='fresh'`;
 const lease=`UPDATE discovery_lease SET lease_id='epg-lease', expires_at=${base+3600000}, holder_kind='epg' WHERE id=1`;
 assert.deepEqual(await both(expire+';'+lease,base),{until:base+D.EPG_RECHECK_MS,evidence:'epg_lease'});
 const drop=`DELETE FROM published_epg_stage WHERE programme_run_id='edge'`;
 await both(drop,base);
 assert.equal(rows(indexed,'SELECT COUNT(*) AS n FROM published_epg_stage')[0].n,35);
}

{
 const file=copy();
 const before=fingerprint(file);
 const wrong=sqlite(file,envelope(HEAD-1));
 assert.notEqual(wrong.status,0);
 assert.equal(ver(file),HEAD);
 assert.equal(indexSql(file),null);
 assert.deepEqual(fingerprint(file),before);
 assert.equal(sqlite(file,envelope(HEAD)).status,0);
 assert.equal(ver(file),HEAD+1);
 assert.equal(indexSql(file),CREATE.slice(0,-1));
 assert.deepEqual(fingerprint(file),before);
 const dup=sqlite(file,envelope(HEAD+1));
 assert.notEqual(dup.status,0);
 assert.equal(ver(file),HEAD+1);
 assert.equal(indexSql(file),CREATE.slice(0,-1));
 assert.deepEqual(fingerprint(file),before);
 const dropped=copy();
 assert.equal(sqlite(dropped,'DROP TABLE published_epg_stage').status,0);
 assert.notEqual(sqlite(dropped,envelope(HEAD)).status,0);
 assert.equal(ver(dropped),HEAD);
 assert.equal(indexSql(dropped),null);
 const narrow=copy();
 assert.equal(sqlite(narrow,"CREATE TABLE published_epg_stage_narrow (programme_run_id TEXT PRIMARY KEY, state TEXT);INSERT INTO published_epg_stage_narrow (programme_run_id,state) SELECT programme_run_id,state FROM published_epg_stage;DROP TABLE published_epg_stage;ALTER TABLE published_epg_stage_narrow RENAME TO published_epg_stage").status,0);
 assert.notEqual(sqlite(narrow,envelope(HEAD)).status,0);
 assert.equal(ver(narrow),HEAD);
 assert.equal(indexSql(narrow),null);
 const torn=copy();
 const tornBefore=fingerprint(torn);
 assert.notEqual(sqlite(torn,envelope(HEAD,"INSERT INTO schema_contract (id, version, note) VALUES (1, 0, 'injected');\nCOMMIT;\n")).status,0);
 assert.equal(ver(torn),HEAD);
 assert.equal(indexSql(torn),null);
 assert.deepEqual(fingerprint(torn),tornBefore);
}
