// AIR-946: schema readiness probes go through the one isolate-level fact cache (src/schema-fact.js): a positive answer is kept per D1 binding for a bounded time, everything else is read again, and
// mutable rows stay fresh. Offline sqlite stand-in only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readSchemaFact,SCHEMA_FACT_TTL_MS,D1_BINDING} from '../src/schema-fact.js';
import {operationKeyStatus,receiptsStatus} from '../src/canonical-receipts.js';
import {scopeRequest} from '../src/prediction-d1.js';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air946-facts-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const result=sqliteSync(['-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const read=name=>fs.readFileSync('migrations/'+name,'utf8');
const current=path.join(root,'current.sqlite');
sqlite(current,files.map(read).join('\n'));
const before39=path.join(root,'before39.sqlite');
sqlite(before39,files.filter(name=>Number(name.slice(0,4))<39).map(read).join('\n'));
const counted=file=>{const seen=[];return {db:d1Standin(file,{onQuery:sql=>seen.push(sql)}),probes:()=>seen.filter(sql=>/sqlite_master|pragma_/.test(sql)).length,seen};};

// The mechanism: positive only, per binding, per key, bounded; a failed read keeps nothing.
{
 const binding={},other={};
 let reads=0,answer=false;
 const ask=(db=binding,key='k')=>readSchemaFact(db,key,async()=>{reads++;return answer;});
 assert.equal(await ask(),false);assert.equal(await ask(),false);assert.equal(reads,2,'a negative answer is read every time');
 await assert.rejects(()=>readSchemaFact(binding,'k',async()=>{throw new Error('unreadable');}));
 answer=true;
 assert.equal(await ask(),true);assert.equal(await ask(),true);assert.equal(reads,3,'a positive answer is kept');
 await ask(other);await ask(binding,'second');assert.equal(reads,5,'another binding and another key are read');
 await ask({[D1_BINDING]:binding});assert.equal(reads,5,'a wrapper shares the fact of the binding it wraps');
 const clock=Date.now;
 try{Date.now=()=>clock()+SCHEMA_FACT_TTL_MS+1;await ask();}finally{Date.now=clock;}
 assert.equal(reads,6,'an expired fact is read again');
}

// Operation key probe: `ready` is kept without any operation scope, also through a request-scoped wrapper; `absent` is not.
{
 const {db,probes}=counted(current);
 assert.equal(await operationKeyStatus({DB:db}),'ready');
 assert.equal(await operationKeyStatus({DB:db}),'ready');
 assert.equal(await operationKeyStatus(scopeRequest({DB:db})),'ready');
 assert.equal(probes(),1);
 const old=counted(before39);
 assert.equal(await operationKeyStatus({DB:old.db}),'absent');
 assert.equal(await operationKeyStatus({DB:old.db}),'absent');
 assert.equal(old.probes(),2);
}

// Receipts: the installed table is kept, the baseline seal is data and stays fresh.
{
 const {db,probes,seen}=counted(current);
 assert.equal(await receiptsStatus({DB:db}),'no_baseline');
 assert.equal(await receiptsStatus({DB:db}),'no_baseline');
 assert.equal(probes(),1);
 assert.equal(seen.filter(sql=>/canonical_receipt_baseline_seal/.test(sql)).length,2,'the seal is read on every call');
}

console.log('air-946 schema facts: ok');
