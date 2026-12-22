import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-965: the receipt operation-key compatibility probe reads the four named catalog objects in one sqlite_master scan.
// Classification stays ready / absent / invalid, and an unreadable catalog still throws. Offline sqlite stand-in only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {OPERATION_KEY_PROBE_SQL,operationKeyStatus} from '../src/canonical-receipts.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air965-probe-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const exec=(file,text)=>{const result=sqlite(file,text);if(result.status!==0)throw new Error(result.stderr);return result;};
const files=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const read=name=>fs.readFileSync('migrations/'+name,'utf8');
const current=path.join(root,'current.sqlite');
exec(current,files.map(read).join('\n'));
const before39=path.join(root,'before39.sqlite');
exec(before39,files.filter(name=>Number(name.slice(0,4))<39).map(read).join('\n'));
const envOf=file=>({DB:d1Standin(file)});
const plan=(file,sql)=>{
 const result=sqlite(file,'EXPLAIN QUERY PLAN '+sql+';');
 if(result.status!==0)throw new Error(result.stderr);
 return result.stdout.split('\n').map(line=>line.trim()).filter(line=>line&&line!=='QUERY PLAN');
};
const scans=details=>details.filter(detail=>/SCAN sqlite_master/i.test(detail)).length;

const previous="SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='canonical_write_receipt' AND sql LIKE '%operation_key%') AS col,(SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN ('canonical_write_receipt_operation_unresolved','canonical_write_receipt_operation_history')) AS idx,(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='canonical_write_receipt_operation_key_immutable') AS trg";
assert.equal(scans(plan(current,previous)),3,'the previous probe scanned sqlite_master three times');
assert.equal(scans(plan(current,OPERATION_KEY_PROBE_SQL)),1,'the current probe scans sqlite_master once');
assert.match(OPERATION_KEY_PROBE_SQL,/schema_contract/);
assert.doesNotMatch(OPERATION_KEY_PROBE_SQL,/COUNT\(\*\) FROM sqlite_master/);

assert.equal(await operationKeyStatus(envOf(current)),'ready');
assert.equal(await operationKeyStatus(envOf(before39)),'absent');

const partial=path.join(root,'partial.sqlite');
fs.copyFileSync(current,partial);
exec(partial,'DROP TRIGGER canonical_write_receipt_operation_key_immutable');
assert.equal(await operationKeyStatus(envOf(partial)),'invalid','a partial apply is neither absent nor ready');

const missingIndex=path.join(root,'missing-index.sqlite');
fs.copyFileSync(current,missingIndex);
exec(missingIndex,'DROP INDEX canonical_write_receipt_operation_history');
assert.equal(await operationKeyStatus(envOf(missingIndex)),'invalid');

const leftover=path.join(root,'leftover.sqlite');
fs.copyFileSync(before39,leftover);
exec(leftover,"CREATE TRIGGER canonical_write_receipt_operation_key_immutable BEFORE UPDATE ON canonical_write_receipt FOR EACH ROW BEGIN SELECT 1; END;");
assert.equal(await operationKeyStatus(envOf(leftover)),'invalid','objects below schema 39 are not treated as absent');

await assert.rejects(()=>operationKeyStatus({DB:{prepare(){throw new Error('D1 down');}}}),error=>error.code==='film_person_unavailable');
await assert.rejects(()=>operationKeyStatus({DB:{prepare(){return {bind(){return this;},async first(){return {version:83,objects:'not-json'};}};}}}),error=>error.code==='film_person_unavailable');

console.log('air-965-receipt-probe: ok');
