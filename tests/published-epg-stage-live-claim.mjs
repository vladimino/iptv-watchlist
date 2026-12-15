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
assert.equal(fs.readdirSync('migrations').some(name=>/^\d{4}_.*\.sql$/.test(name)&&fs.readFileSync('migrations/'+name,'utf8').includes('published_epg_stage_live_claim')),false);
assert.equal(fs.readFileSync('src/catalog-enrichment-drain.js','utf8').includes('published_epg_stage_live_claim'),false);

const template=path.join(root,'template.sqlite');
assert.equal(sqlite(template,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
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
const fingerprint=file=>rows(file,'SELECT programme_run_id,state,claim_expires_at FROM published_epg_stage ORDER BY programme_run_id');
const indexSql=file=>{const found=rows(file,"SELECT sql FROM sqlite_master WHERE type='index' AND name='published_epg_stage_live_claim'");return found.length?found[0].sql:null;};
const ver=file=>rows(file,'SELECT version FROM schema_contract WHERE id=1')[0].version;
const envelope=(pred)=>`BEGIN;\nINSERT INTO schema_contract (id, version, note)\nSELECT 0, 0, 'refused'\nWHERE NOT (\n (SELECT COUNT(*) FROM schema_contract) = 1\n AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = ${pred})\n AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')\n AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'published_epg_stage')\n AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'published_epg_stage_live_claim')\n);\n${CREATE}\nUPDATE schema_contract SET version = ${pred+1}, note = 'staged live-claim index proof' WHERE id = 1 AND version = ${pred};\nCOMMIT;\n`;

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
 const window=async file=>D.epgPublicationWindow({DB:d1Standin(file)},base);
 assert.deepEqual(await window(plain),await window(indexed));
 assert.deepEqual(await window(indexed),{until:base+D.EPG_RECHECK_MS,evidence:'epg_stage'});
 assert.equal(sqlite(indexed,"UPDATE published_epg_stage SET claim_expires_at="+(base+90_000)+", updated_at='"+T+"' WHERE programme_run_id='load' AND state='loading' AND claim_expires_at>"+base).status,0);
 assert.deepEqual(await window(indexed),{until:base+D.EPG_RECHECK_MS,evidence:'epg_stage'});
 assert.equal(rows(indexed,'SELECT MAX(claim_expires_at) AS expiresAt FROM published_epg_stage WHERE state IN (\'loading\',\'validated\') AND claim_expires_at IS NOT NULL AND claim_expires_at>'+base)[0].expiresAt,base+90_000);
 assert.equal(sqlite(indexed,"UPDATE published_epg_stage SET state='published', updated_at='"+T+"' WHERE programme_run_id='val' AND state='validated'").status,0);
 assert.equal(sqlite(indexed,"UPDATE published_epg_stage SET state='published', updated_at='"+T+"' WHERE programme_run_id='load' AND state='loading'").status,0);
 assert.equal(sqlite(indexed,"UPDATE published_epg_stage SET claim_expires_at=NULL, updated_at='"+T+"' WHERE programme_run_id='old'").status,0);
 assert.equal(await window(indexed),null);
 assert.equal(sqlite(indexed,"DELETE FROM published_epg_stage WHERE programme_run_id='edge'").status,0);
 assert.equal(rows(indexed,'SELECT COUNT(*) AS n FROM published_epg_stage')[0].n,34);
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
}
