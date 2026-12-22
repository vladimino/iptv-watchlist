import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-767 (O5): the thin production operator of dictionary demotion
// (scripts/person-dictionary-demotion-production.mjs). Offline only: sqlite D1 stand-in over the
// real migration chain. No production database, no network, no credential.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Op from '../scripts/person-dictionary-demotion-production.mjs';
import {dryRunDemotion} from '../src/person-dictionary-demotion.js';
import {PRODUCTION_DATABASE_NAME} from '../scripts/published-epg-production.mjs';

const AT='2026-12-21T10:00:00.000Z',NOW=Date.parse(AT);
const GO='https://trello.com/c/Gd9DPm5m#comment-owner-go';
const SHA=Op.operatorSha256();
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const CANONICAL="UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;";
const sql=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const A=(...a)=>['node','x',...a];
function world(){
 const file=migrated();
 sql(file,OPEN);
 sql(file,CANONICAL);
 sql(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',1,1,'${AT}','seed')`);
 sql(file,`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:p0001','p0001',1,'${AT}');`);
 sql(file,`INSERT INTO person_dimension (person_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,next_action,updated_at) VALUES ('person:p0001','localization','reviewed','dictionary','dictionary','{"authority":"dictionary"}','Крис Прэтт','dictionary',0,'keep','${AT}');`);
 sql(file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,cutoff_at,bootstrap_state,revision,updated_at) VALUES ('person',1,1,NULL,'done',1,'${AT}')`);
 return {file,db:d1Standin(file)};
}

{
 const full=['--demote','--target','iptv','--by','operator:AIR-767','--go',GO,'--confirm','demote','--operator-sha256',SHA,'--allowlist-digest','a'.repeat(64),'--allowlist-file','allowlist.json'];
 const without=(...names)=>{const out=[...full];for(const n of names){const i=out.indexOf(n);out.splice(i,2);}return out;};
 assert.deepEqual(Op.parseArgs(A()).report,{configured:false,writes:false,writeState:'none'});
 assert.throws(()=>Op.parseArgs(A('--demote')),e=>e.reason==='target_required');
 assert.throws(()=>Op.parseArgs(A('--status','--target','other')),e=>e.reason==='target_invalid');
 assert.throws(()=>Op.parseArgs(A(...without('--confirm'))),e=>e.reason==='confirm');
 assert.throws(()=>Op.parseArgs(A(...full.map(x=>x==='demote'&&full[full.indexOf(x)-1]==='--confirm'?'status':x))),e=>e.reason==='confirm','the confirmation word is exact');
 assert.throws(()=>Op.parseArgs(A(...without('--go'))),e=>e.reason==='go_reference_required');
 assert.throws(()=>Op.parseArgs(A(...full.map(x=>x===GO?'http://trello.com/c/Gd9DPm5m#x':x))),e=>e.reason==='go_reference_required','HTTPS only');
 assert.throws(()=>Op.parseArgs(A(...without('--by'))),e=>e.reason==='usage');
 assert.throws(()=>Op.parseArgs(A(...without('--allowlist-file'))),e=>e.reason==='allowlist_required');
 assert.throws(()=>Op.parseArgs(A('--status','--demote',...full.slice(1))),e=>e.reason==='usage','one command only');
 assert.throws(()=>Op.parseArgs(A('--status','--target','iptv','--go',GO)),e=>e.reason==='usage','status takes only the target');
 assert.deepEqual(Op.parseArgs(A('--target','iptv')),{command:'status',params:{}});
 assert.equal(Op.parseArgs(A('--dry-run','--target','iptv')).command,'dry-run');
 const r=spawnSync(process.execPath,['scripts/person-dictionary-demotion-production.mjs'],{encoding:'utf8',env:{PATH:process.env.PATH}});
 assert.equal(r.status,0);
 assert.deepEqual(JSON.parse(r.stdout),{configured:false,writes:false,writeState:'none'});
}

{
 const files=Op.fileDigests();
 assert.deepEqual(files.map(f=>f.file),['scripts/person-dictionary-demotion-production.mjs','src/person-dictionary-demotion.js']);
 assert.ok(files.every(f=>/^[0-9a-f]{64}$/.test(f.sha256)));
 assert.match(SHA,/^[0-9a-f]{64}$/);
}

{
 const {db}=world();
 const writes=[];
 const spy={prepare:s=>db.prepare(s),batch:async b=>{writes.push(b);return db.batch(b);}};
 const status=await Op.execute('status',{binding:spy,now:NOW,params:{}});
 assert.equal(writes.length,0);
 assert.deepEqual([status.writes,status.writeState,status.decision],[false,'none','ready']);
 assert.equal(status.facts.counts.eligible,1);
 const dry=await Op.execute('dry-run',{binding:spy,now:NOW,params:{}});
 assert.equal(writes.length,0);
 assert.equal(dry.allowlist.length,1);
}

{
 const {file,db}=world();
 const env={DB:db};
 const dry=await dryRunDemotion(env,{});
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'air-767-'));
 const allowPath=path.join(dir,'allowlist.json');
 fs.writeFileSync(allowPath,JSON.stringify(dry.allowlist));
 const writes=[];
 const spy={prepare:s=>db.prepare(s),batch:async b=>{writes.push(b);return db.batch(b);}};
 const wrong=await Op.runPersonDictionaryDemotionProduction({
  argv:A('--retire-projection','--target',PRODUCTION_DATABASE_NAME,'--by','operator:AIR-767','--go',GO,'--confirm','retire-projection','--operator-sha256',SHA),
  now:()=>NOW,
  deps:{binding:spy}
 });
 assert.notEqual(wrong.exit,0,'AIR-980: --retire-projection is no longer a command');
 assert.equal(writes.length,0);
 assert.equal(Op.COMMANDS.includes('retire-projection'),false);
 const run=await Op.runPersonDictionaryDemotionProduction({
  argv:A('--demote','--target',PRODUCTION_DATABASE_NAME,'--by','operator:AIR-767','--go',GO,'--confirm','demote','--operator-sha256',SHA,'--allowlist-digest',dry.allowlistDigest,'--allowlist-file',allowPath),
  now:()=>NOW,
  deps:{binding:spy}
 });
 assert.equal(run.exit,0);
 assert.equal(run.result.outcome,'applied');
 assert.equal(run.result.writes,true);
 assert.deepEqual(run.result.written,['person:p0001']);
 fs.rmSync(dir,{recursive:true,force:true});
}

console.log('person dictionary demotion production operator: ok');
