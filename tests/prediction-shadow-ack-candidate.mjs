// AIR-924 (ADR 0245 node P8/G2, prepared offline): the numbered candidate GENERATED from the accepted staged carrier (scripts/prediction-shadow-ack-candidate.mjs).
// The owner assigned 0075 to Predictions G2 after 0074 for Events; the actual 0074 file is not on main yet, so there is NO v74 predecessor here and NO final-chain claim.
// What this file proves: the generator is deterministic and pinned, the numbered text is the staged DDL verbatim between ONE predecessor guard and ONE monotonic bump, and the
// guard/bump MECHANICS work on the real chain: the candidate is generated for number 74 only because the real chain today ends at v73 (a mechanics fixture, never the delivery number).
// The final-chain tests (real v74 predecessor, number 75) are rerun by the numbered delivery once the actual 0074 is available. Nothing here is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildCandidate,carrierBytes,carrierObjects,CARRIER,PREDECESSOR_OBJECTS} from '../scripts/prediction-shadow-ack-candidate.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';

const dump=file=>{
 const objs=sql(file,"SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name");
 const rows={};for(const o of objs.filter(o=>o.type==='table'&&!o.name.startsWith('sqlite_')))rows[o.name]=JSON.stringify(sql(file,'SELECT * FROM "'+o.name+'"'));
 return {objs,rows};
};
const head=file=>sql(file,'SELECT version FROM schema_contract WHERE id=1')[0].version;

{ // 1. deterministic, pinned, verbatim
 const a=buildCandidate({number:75}),b=buildCandidate({number:75});
 assert.equal(a.sha256,b.sha256,'the same number always yields the same bytes');assert.deepEqual(a.bytes,b.bytes);
 assert.notEqual(buildCandidate({number:76}).sha256,a.sha256);
 assert.equal(a.predecessor,74);assert.equal(a.number,75);
 assert.ok(a.text.includes(carrierBytes().toString('utf8').replace(/\s*$/,'\n')),'the staged carrier is included verbatim (no statement rewritten)');
 assert.equal((a.text.match(/^INSERT INTO schema_contract/gm)||[]).length,1,'exactly one predecessor guard');
 assert.equal((a.text.match(/^UPDATE schema_contract/gm)||[]).length,1,'exactly one monotonic bump');
 assert.ok(/version = 74\)/.test(a.text)&&/SET version = 75/.test(a.text)&&/WHERE id = 1 AND version = 74;/.test(a.text),'guard v74, bump 74 -> 75');
 assert.deepEqual(a.objects,carrierObjects(),'the guard lists every carrier object');
 assert.equal(a.objects.length,6);assert.equal(PREDECESSOR_OBJECTS.length,6);
 assert.equal(a.carrier.blob,CARRIER.blob);
 assert.ok(!/INSERT INTO prediction_shadow_ack/.test(a.text.replace(/^--.*$/gm,'')),'no row is inserted into the carrier table');
 assert.throws(()=>buildCandidate({number:1.5}),/integer/);assert.throws(()=>buildCandidate({number:1}),/integer/);
 // a tampered carrier is refused by its pin
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-shadow-ack-cand-'));fs.mkdirSync(root+'/migrations/staged',{recursive:true});
 fs.writeFileSync(root+'/'+CARRIER.file,carrierBytes()+'\n-- tampered\n');
 assert.throws(()=>buildCandidate({number:75,root}),/carrier pin mismatch/);
 // staged only: the candidate is not part of the active chain until the delivery admits it
 assert.equal(fs.readdirSync('migrations').filter(n=>/^0075_/.test(n)).length,0,'no numbered 0075 file is in the active chain');
 assert.ok(fs.existsSync(CARRIER.file),'the staged carrier stays outside the chain');
}
{ // 2. guard and bump MECHANICS on the real chain (number 74 only because the real chain ends at v73; this is not the delivery number)
 const file=migrated(73);assert.equal(head(file),73,'the real chain fixture is a complete v73');
 const cand=buildCandidate({number:74});
 const before=dump(file);
 sql(file,cand.text);
 const after=dump(file);
 assert.equal(head(file),74,'the version is raised by exactly one');
 const keys=new Set(before.objs.map(o=>o.type+':'+o.name));
 const added=after.objs.filter(o=>!keys.has(o.type+':'+o.name)).map(o=>o.type+':'+o.name).sort();
 assert.deepEqual(added,['index:sqlite_autoindex_prediction_shadow_ack_1','table:prediction_shadow_ack',...carrierObjects().filter(n=>n!=='prediction_shadow_ack').map(n=>'trigger:'+n)].sort(),'exactly the carrier objects are added');
 for(const o of before.objs)assert.deepEqual(after.objs.find(x=>x.type===o.type&&x.name===o.name),o,'existing object untouched: '+o.name);
 for(const [t,rows] of Object.entries(before.rows)){if(t==='schema_contract')continue;assert.equal(after.rows[t],rows,'existing rows untouched: '+t);}
 assert.equal(after.rows.prediction_shadow_ack,'[]','the carrier table is empty');
 assert.deepEqual(sql(file,'PRAGMA foreign_key_check'),[]);assert.equal(sql(file,'PRAGMA integrity_check')[0].integrity_check,'ok');
 assert.throws(()=>sql(file,cand.text),/CHECK|constraint/i,'a second application is refused by the guard');
 // the numbered text creates the same objects as the staged DDL loaded directly (the generator rewrites nothing)
 const direct=migrated(73);sql(direct,fs.readFileSync(CARRIER.file,'utf8'));
 const pick=f=>dump(f).objs.filter(o=>/prediction_shadow_ack/.test(o.name)).map(o=>JSON.stringify(o));
 assert.deepEqual(pick(file),pick(direct),'the numbered form defines the carrier objects exactly as the staged file');
}
{ // 3. the guard refuses a wrong predecessor and changes nothing
 const file=migrated(73);const before=dump(file);
 assert.throws(()=>sql(file,buildCandidate({number:75}).text),/CHECK|constraint/i,'a v75 candidate refuses a v73 database (the actual v74 predecessor is required)');
 assert.deepEqual(dump(file),before,'a refused candidate changes nothing');
 const older=migrated(72);assert.throws(()=>sql(older,buildCandidate({number:74}).text),/CHECK|constraint/i,'an older chain is refused');
 // a partial install (a carrier object already present) is refused and not re-entered
 const partial=migrated(73);sql(partial,'CREATE TABLE prediction_shadow_ack (pass_id TEXT PRIMARY KEY) STRICT');const bp=dump(partial);
 assert.throws(()=>sql(partial,buildCandidate({number:74}).text),/CHECK|constraint/i,'an existing carrier object is refused');
 assert.deepEqual(dump(partial),bp);
 // a missing predecessor object (a chain without 0068) is refused as well
 const early=migrated(67);sql(early,'UPDATE schema_contract SET version=73 WHERE id=1');
 assert.throws(()=>sql(early,buildCandidate({number:74}).text),/CHECK|constraint|no such|trigger/i,'a database without the P18 objects is refused');
}
console.log('prediction-shadow-ack-candidate: ok');
