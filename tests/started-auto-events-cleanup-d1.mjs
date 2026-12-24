// The one-off removal of the automatic `unstarted` Events (scripts/started-auto-events-cleanup.mjs) over the real migration chain in SQLite, with Events published by the real publisher. Offline only.
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';import {sqliteSync} from './sqlite-session.mjs';
import {commitMarkVisible} from '../src/started-events-d1.js';
import {renderSql} from '../scripts/d1-adapter.mjs';
import {cleanup,parseArgs,EXPECTED,FROM} from '../scripts/started-auto-events-cleanup.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-started-cleanup-')),file=path.join(root,'db.sqlite');
const sqlite=text=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
sqlite(fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite("UPDATE started_authority SET mode='d1',generation=1 WHERE id=1;UPDATE event_authority SET mode='d1',generation=1,switched_at='2026-11-01T00:00:00.000Z' WHERE id=1;");
const env={DB:d1Standin(file)};
const all=async(sql,params=[])=>(await env.DB.prepare(sql).bind(...params).all()).results;
let buffer=null;
const adapter={all,run:async(sql,params)=>{buffer.push(renderSql(sql,params)+';');},
 transaction:async fn=>{buffer=[];await fn();sqlite('BEGIN;\n'+buffer.join('\n')+'\nCOMMIT;');buffer=null;}};
const event=(id,type,film)=>({id,type,at:'2026-12-24T09:00:00.000Z',film:{id:film,title:'Фильм '+film,year:2000}});
const put=async(film,type,id)=>{const out=await commitMarkVisible(env,{mark:{id:film,started:type==='started',startedAt:type==='started'?'2026-12-23T00:00:00.000Z':null,lastEvent:event(id,type,film)}});assert.equal(out.ok,true,JSON.stringify(out));};

// The publisher stamps `published_at` with the database clock, so the window is emulated by the reading adapter.
for(let i=0;i<EXPECTED;i++)await put('auto'+i,'unstarted','auto-'+i);
await put('manual','unstarted','manual-1');await put('other','started','started-1');
const windowed={...adapter,all:async(sql,params)=>{
 const rows=await all(sql,sql.startsWith('SELECT * FROM event_record')?['0','9']:params);
 return sql.startsWith('SELECT * FROM event_record')?rows.map(row=>({...row,published_at:row.id.startsWith('auto-')?FROM:'2026-12-24T20:00:00.000Z'})):rows;}};
const count=async sql=>(await all(sql))[0].n;
const guards=()=>all("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name");
const before=await guards();

const dry=await cleanup(windowed);
assert.deepEqual([dry.counts,dry.keptUnstartedOfTheDay.map(item=>item.id)],[{events:73,refs:73,legacyKeys:73,markWitnesses:73},['manual-1']]);
assert.equal(await count('SELECT count(*) AS n FROM event_record'),75,'the dry run writes nothing');
await assert.rejects(cleanup(windowed,{apply:true,include:['absent']}),/cohort_not_expected/);

const done=await cleanup(windowed,{apply:true});
assert.deepEqual([done.remaining,done.removed.event_record.length],[0,73]);
assert.deepEqual((await all('SELECT id FROM event_record ORDER BY id')).map(row=>row.id),['manual-1','started-1']);
assert.equal(await count('SELECT count(*) AS n FROM event_ref'),2);
assert.equal(await count("SELECT count(*) AS n FROM started_mark WHERE last_event_json IS NULL AND started=0 AND rev=2"),73);
assert.deepEqual(await guards(),before,'the delete guards are restored byte for byte');
assert.throws(()=>sqlite('DELETE FROM event_record;'),/event_record_no_delete/);
// A later press on a cleaned mark publishes only its own Event, and seq is not reused.
const mark={id:'auto0',started:true,startedAt:'2026-12-25T00:00:00.000Z',lastEvent:event('again','started','auto0')};
assert.equal((await commitMarkVisible(env,{previous:{id:'auto0',started:false,lastEvent:null,rev:2},mark})).ok,true);
assert.equal(await count("SELECT seq AS n FROM event_record WHERE id='again'"),76);
assert.equal(await count('SELECT count(*) AS n FROM event_record'),3);
assert.deepEqual(parseArgs(['--include','a','--apply','--confirm','apply']),{apply:true,include:['a']});
assert.throws(()=>parseArgs(['--apply']),/usage/);
console.log('started-auto-events-cleanup-d1: dry run, one batch, guards restored, witnesses cleared, manual Events kept');
