import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-952 (review of PR 1635, P1.1): the real decision writer, a rejected commit and a failing settlement read. The commit's own exception must stay reachable for the Workflow's failure log, apart from the
// read's, without changing the writer's outcome (it still throws the read's error), and no raw message, SQL or identifier may reach the log line. Ambiguous and quoted wording is covered through the emitted line.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import * as Authority from '../src/discovery-authority.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-first-failure-'));
const chain=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority','0011_discovery_authority'];
const file=path.join(root,'f.sqlite');
const migrate=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain.map(name=>fs.readFileSync('migrations/'+name+'.sql','utf8')).join('\n'),encoding:'utf8'});
if(migrate.status!==0)throw new Error(migrate.stderr||'migration failed');
const sql=text=>{const result=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");

const state={failCommit:null,failRead:null,armed:false};
const setup={DB:d1Standin(file,{onBatch:async statements=>{if(state.failCommit&&statements.some(item=>/INSERT INTO discovery_decision \(/.test(String(item?.text??item?.sql??item)))){state.armed=true;throw state.failCommit;}},onQuery:async()=>{if(state.armed&&state.failRead){state.armed=false;throw state.failRead;}}}),BUCKET:new MemoryBucket(),discoveryLease:null};
const taken=await Authority.acquireLease(setup,{programmeRunId:null});
setup.discoveryLease=taken.lease;
const item={key:'film r|2001',title:'Film R',normalizedTitle:'film r',year:2001,durations:[96],duration:96,shows:[{channelId:'c',channel:'C',start:Date.now()+3600000,end:Date.now()+7200000}],seenInLatestScan:true};
await Authority.ingestLedger(setup,{programmeRunId:'run-ff',handoff:true,lease:taken.lease,items:(async function*(){yield item;})()});
const evidenceKey=sql("SELECT evidence_key FROM discovery_observation WHERE observation_key='film r|2001'")[0].evidence_key;
const next={status:'verified',filmId:'member-1',tmdbId:'101',identitySource:'tmdb_detail',anchor:[90],evidenceKey};

// The workflow code that formats the log line.
const lines=[];
const context=vm.createContext({console:{log(){},warn(){},error:text=>lines.push(JSON.parse(text))},Date,Promise,Map,Set,JSON,WeakSet});
for(const name of ['src/domain/film-person.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js','src/continuation.js','src/discovery-workflow.js'])vm.runInContext(fs.readFileSync(name,'utf8').replace(/export \{[^}]+\};/g,'').replace(/^export (async function|function|const)/gm,'$1'),context);
const logFailure=vm.runInContext('logWorkflowFailure',context);

const FIRST=new Error('D1_ERROR: Worker exceeded CPU time while running "INSERT INTO discovery_decision VALUES (\'secret-id-77\')"');
const SECOND=new Error('D1_ERROR: database is busy, secret-key-91');
state.failCommit=FIRST;state.failRead=SECOND;
let thrown=null;
try{await Authority.writeDecisionDelta(setup,{[item.key]:{previous:null,next}},{lease:taken.lease});}catch(error){thrown=error;}
assert.ok(thrown,'the writer still throws when the settlement read fails');
assert.equal(thrown.code,'discovery_unavailable','the writer throws the read\'s typed error as before, no changed verdict');
assert.equal(thrown.cause,SECOND,'the secondary exception is the read\'s');
assert.ok(thrown.firstError===FIRST||thrown.firstError?.cause===FIRST,'the first exception stays reachable (itself or as the cause of the commit wrapper)');
assert.equal(Object.keys(thrown).includes('firstError'),false,'not enumerable: it does not travel with the error object');
assert.equal(sql("SELECT COUNT(*) n FROM discovery_decision")[0].n,0,'nothing landed');

logFailure('chunk',thrown,{statements:3,batches:1,requests:2},0);
const line=lines.pop();
assert.equal(line.event,'discovery_workflow_step_failed');
assert.deepEqual(line.tokens.flat().sort(),['database'],'the thrown chain names the secondary only');
assert.deepEqual(line.first.tokens.flat().sort(),['cpu','database','exceeded'],'the first exception is fingerprinted apart from the secondary: '+JSON.stringify(line));
assert.ok(!/secret|INSERT|CPU time|busy/.test(JSON.stringify(line)),'no raw message, SQL or identifier reaches the log: '+JSON.stringify(line));

// A settlement that does not throw keeps the writer's behaviour and sets no first error.
state.failCommit=null;state.failRead=null;state.armed=false;
const clean=await Authority.writeDecisionDelta(setup,{[item.key]:{previous:null,next}},{lease:taken.lease});
assert.deepEqual([...clean.written],[item.key]);

// Ambiguous and unknown wording: an empty hint, no invented class; the secondary stays distinguishable.
for(const [text,expected] of [['D1_ERROR: resource limit',['database','resource']],['unexpected',[]],['',[]]]){
 logFailure('chunk',Object.assign(new Error('wrapper'),{cause:new Error(text)}),{statements:1,batches:0,requests:1},0);
 const entry=lines.pop();
 assert.equal(JSON.stringify(entry.tokens[1]),JSON.stringify(expected),'hint for '+JSON.stringify(text));
 assert.equal(entry.first,null,'no first exception was attached');
}
console.log('discovery first-failure fingerprint ok');
