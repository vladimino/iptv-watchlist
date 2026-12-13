// AIR-814: the claim re-derivation of the canonical Person writers (src/canonical-person-key.js `claimsOfList`, ADR 0249) must look the keys of a unit up through the primary key of
// `person_key_claim`, never read the whole table. D1 refuses a batch that consumes too many resources in a 10 second window (`D1_ERROR: D1 DB is overloaded`, AIR-814 RCA), and the
// DELETE of that pair used to be planned as a full `SCAN person_key_claim` with a correlated EXISTS (a production EXPLAIN QUERY PLAN showed it; ~10^5 rows, one statement per credits unit).
// Real migrated schema (sqlite3 CLI), offline. What must hold: (1) on a POPULATED table the plan of every statement of `claimsOfList` has no unindexed SCAN of person_key_claim and the
// DELETE searches its primary key; (2) the new predicate deletes exactly what the previous EXISTS form deleted, on the same data: an unchanged holder keeps its claim, a changed or
// ambiguous mapping loses it, an unrelated key is untouched, and an invalid key is ignored; (3) a key without a stored claim matches nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sqliteSync} from './sqlite-session.mjs';
import {claimsOfList} from '../src/canonical-person-key.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-claim-plan-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const run=(file,text,json=false)=>{const r=sqliteSync([...(json?['-json']:[]),'-bail',file],{input:text,encoding:'utf8',maxBuffer:1<<26});assert.equal(r.status,0,r.stderr);return String(r.stdout);};
const rows=(file,text)=>{const o=run(file,text+';',true).trim();return o?JSON.parse(o):[];};
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const template=path.join(root,'template.sqlite');
run(template,chain);
const literal=value=>"'"+String(value).replace(/'/g,"''")+"'";
const inline=([sql,params])=>{let index=0;return sql.replace(/\?/g,()=>literal(params[index++]));};

// A populated claim table. The validation triggers are dropped for the filler INSERT and recreated byte for byte (the filler belongs to no Person).
const triggers=rows(template,"SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_key_claim'");
assert.ok(triggers.length>0,'the claim table has validation triggers');
run(template,triggers.map(t=>'DROP TRIGGER "'+t.name+'";').join('\n')+"\nPRAGMA foreign_keys=OFF;WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000) INSERT INTO person_key_claim (scheme,value,person_id,revision) SELECT 'tmdb_person','filler'||i,'person:filler'||i,1 FROM n;\n"+triggers.map(t=>t.sql+';').join('\n'));
assert.equal(rows(template,'SELECT COUNT(*) AS n FROM person_key_claim')[0].n,5000);

// (1) plans
const keys=[['tmdb_person','1001'],['tmdb_person','1002'],['letterboxd_person','some-slug']];
const statements=claimsOfList(keys,['person:p1']);
assert.equal(statements.length,2,'one DELETE and one INSERT, however many keys');
for(const statement of statements){
 const plan=run(template,'EXPLAIN QUERY PLAN '+inline(statement)+';').split('\n').map(line=>line.replace(/^[|`\-\s]+/,'').trim()).filter(Boolean);
 assert.ok(!plan.some(line=>/^SCAN person_key_claim\b/.test(line)),'no full scan of person_key_claim: '+plan.join(' / '));
}
const deletePlan=run(template,'EXPLAIN QUERY PLAN '+inline(statements[0])+';');
assert.match(deletePlan,/SEARCH person_key_claim USING INDEX sqlite_autoindex_person_key_claim_1 \(scheme=\? AND value=\?\)/,'the DELETE looks every key up through the primary key');

// (2)+(3) parity with the previous EXISTS form on the same data
const previous=([sql,params])=>[sql.replace(/\(scheme,value\) IN \(SELECT k\.scheme,k\.value FROM \((.*)\) k\) AND person_id IS NOT/s,(all,inner)=>'EXISTS (SELECT 1 FROM ('+inner+') k WHERE k.scheme=person_key_claim.scheme AND k.value=person_key_claim.value) AND person_id IS NOT'),params];
assert.notEqual(previous(statements[0])[0],statements[0][0],'the previous form was reconstructed');
const seed=`PRAGMA foreign_keys=OFF;
INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:keep','keep',1,'2026-12-01T00:00:00.000Z'),('person:old','old',1,'2026-12-01T00:00:00.000Z'),('person:new','new',1,'2026-12-01T00:00:00.000Z');
INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_actor/1001','person:keep','tmdb','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z'),('person:tmdb_actor/1002','person:new','tmdb','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z');
DELETE FROM person_key_claim WHERE value IN ('1001','1002','some-slug');
INSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('tmdb_person','1001','person:keep',1),('tmdb_person','1002','person:old',1),('letterboxd_person','some-slug','person:old',1),('tmdb_person','9999','person:old',1);`;
const outcome=(builder)=>{
 const file=path.join(root,'w-'+Math.random().toString(36).slice(2)+'.sqlite');
 fs.copyFileSync(template,file);
 const triggersNow=rows(file,"SELECT name FROM sqlite_master WHERE type='trigger'"); // scratch copy: every trigger is dropped so the fixture rows can be written directly; only the DELETE predicate is compared
 run(file,triggersNow.map(t=>'DROP TRIGGER "'+t.name+'";').join('\n')+'\n'+seed);
 run(file,'PRAGMA foreign_keys=OFF;'+builder+';');
 return rows(file,"SELECT scheme,value,person_id FROM person_key_claim WHERE value NOT LIKE 'filler%' ORDER BY scheme,value");
};
const afterNew=outcome(inline(statements[0]));
const afterOld=outcome(inline(previous(statements[0])));
assert.deepEqual(afterNew,afterOld,'the new predicate deletes exactly what the previous EXISTS form deleted');
// 1001 keeps its holder (claim left alone); 1002 is held by person:new but claimed by person:old (changed mapping: deleted); the slug has no holder (ambiguous: deleted); 9999 is not in the list (untouched)
assert.deepEqual(afterNew,[{scheme:'tmdb_person',value:'1001',person_id:'person:keep'},{scheme:'tmdb_person',value:'9999',person_id:'person:old'}]);
console.log('person key claim plan (AIR-814): ok');
