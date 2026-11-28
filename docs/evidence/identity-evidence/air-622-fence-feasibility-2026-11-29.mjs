// AIR-622 offline feasibility of the commit-time fence (Proposed ADR 0227). Run: node docs/evidence/identity-evidence/air-622-fence-feasibility-2026-11-29.mjs
// Real SQLite through the `sqlite3` CLI with `PRAGMA foreign_keys=ON` (the suite's D1 stand-in): no network, no credential, no production access.
// It checks the MECHANISM only (deferred-FK orphan guard, trigger-consumed witness, exact tuple binding); it is not D1 certification and not a test of the delivered writers.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fence-')),db=path.join(dir,'f.db');
const sql=(text,json=false)=>spawnSync('sqlite3',['-bail',...(json?['-json']:[]),db],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8'});
const must=text=>{const r=sql(text);assert.equal(r.status,0,r.stderr);};
const val=text=>{const r=sql(text+';',true);assert.equal(r.status,0,r.stderr);const o=r.stdout.trim();return o?Object.values(JSON.parse(o)[0])[0]:null;};
const ACTIVE="EXISTS(SELECT 1 FROM ctl WHERE writer=? AND state IN('pending','on'))";
must(`
CREATE TABLE ctl(writer TEXT PRIMARY KEY,state TEXT NOT NULL,generation INTEGER NOT NULL);
INSERT INTO ctl VALUES('discovery_decision','pending',1),('discovery_owner','off',0),('claim_alias_bridge','pending',1);
CREATE TABLE ev(evidence_key TEXT PRIMARY KEY);
CREATE TABLE guard(id INTEGER PRIMARY KEY CHECK(id=0));
CREATE TABLE witness(
 kind TEXT NOT NULL CHECK(kind IN('history','claim')),c1 TEXT NOT NULL,c2 TEXT NOT NULL,c3 TEXT NOT NULL,c4 TEXT NOT NULL,
 writer TEXT NOT NULL,control_generation INTEGER NOT NULL,mode TEXT NOT NULL CHECK(mode IN('evidence','exempt')),k1 TEXT,k2 TEXT,
 unconsumed INTEGER NOT NULL DEFAULT 1 CHECK(unconsumed=1) REFERENCES guard(id) DEFERRABLE INITIALLY DEFERRED,
 CHECK((mode='evidence' AND k1 IS NOT NULL) OR (mode='exempt' AND k1 IS NULL AND k2 IS NULL)),CHECK(k2 IS NULL OR k1 IS NOT NULL),
 PRIMARY KEY(kind,c1,c2,c3,c4));
CREATE TABLE hist(observation_key TEXT NOT NULL,revision INTEGER NOT NULL,writer TEXT NOT NULL,payload_json TEXT NOT NULL,PRIMARY KEY(observation_key,revision));
CREATE TABLE fei(film_id TEXT NOT NULL,scheme TEXT NOT NULL,value TEXT NOT NULL,trusted INTEGER NOT NULL,conflicting INTEGER NOT NULL,provenance_json TEXT,PRIMARY KEY(film_id,scheme,value));
CREATE TABLE receipt(request_id TEXT PRIMARY KEY,state TEXT NOT NULL);
CREATE TABLE chg(writer TEXT NOT NULL,kind TEXT NOT NULL);
CREATE TABLE pin(name TEXT PRIMARY KEY,sql TEXT NOT NULL);
CREATE TRIGGER hist_fence BEFORE INSERT ON hist
WHEN NEW.writer IN('resolver_chunk','owner_assign')
 AND EXISTS(SELECT 1 FROM ctl WHERE writer=CASE WHEN NEW.writer='owner_assign' THEN 'discovery_owner' ELSE 'discovery_decision' END AND state IN('pending','on'))
BEGIN
 SELECT RAISE(ABORT,'fence_no_witness') WHERE NOT EXISTS(
  SELECT 1 FROM witness w JOIN ctl c ON c.writer=w.writer
  WHERE w.kind='history' AND w.c1=NEW.observation_key AND w.c2=CAST(NEW.revision AS TEXT) AND w.c3=NEW.writer AND w.c4=NEW.payload_json
   AND w.writer=CASE WHEN NEW.writer='owner_assign' THEN 'discovery_owner' ELSE 'discovery_decision' END AND w.control_generation=c.generation
   AND (w.mode='exempt' OR ((w.k1 IS NULL OR EXISTS(SELECT 1 FROM ev WHERE evidence_key=w.k1)) AND (w.k2 IS NULL OR EXISTS(SELECT 1 FROM ev WHERE evidence_key=w.k2)))));
 DELETE FROM witness WHERE kind='history' AND c1=NEW.observation_key AND c2=CAST(NEW.revision AS TEXT) AND c3=NEW.writer AND c4=NEW.payload_json;
END;
CREATE TRIGGER fei_fence BEFORE INSERT ON fei
WHEN NEW.scheme='letterboxd' AND NEW.trusted=1 AND NEW.conflicting=0 AND json_extract(NEW.provenance_json,'$.source')='ratings_alias_bridge' AND json_extract(NEW.provenance_json,'$.adr')='0184'
 AND EXISTS(SELECT 1 FROM ctl WHERE writer='claim_alias_bridge' AND state IN('pending','on'))
BEGIN
 SELECT RAISE(ABORT,'fence_no_witness') WHERE NOT EXISTS(
  SELECT 1 FROM witness w JOIN ctl c ON c.writer=w.writer
  WHERE w.kind='claim' AND w.c1=NEW.film_id AND w.c2=NEW.value AND w.c3=json_extract(NEW.provenance_json,'$.tmdb') AND w.c4=''
   AND w.writer='claim_alias_bridge' AND w.control_generation=c.generation
   AND (w.mode='exempt' OR (w.k1 IS NOT NULL AND EXISTS(SELECT 1 FROM ev WHERE evidence_key=w.k1))));
 DELETE FROM witness WHERE kind='claim' AND c1=NEW.film_id AND c2=NEW.value AND c3=json_extract(NEW.provenance_json,'$.tmdb') AND c4='';
END;
INSERT INTO pin SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN('hist_fence','fei_fence');
CREATE TRIGGER chg_gate BEFORE INSERT ON chg WHEN NEW.kind IN('activate','drain_complete')
BEGIN SELECT RAISE(ABORT,'fence_definition_missing') WHERE (SELECT count(*) FROM sqlite_master m JOIN pin p ON p.name=m.name AND p.sql=m.sql WHERE m.type='trigger')<>2; END;
`);
const cases=[];
const run=(label,text,expect,after)=>{const r=sql('BEGIN;\n'+text+'\nCOMMIT;');const got=r.status===0?'COMMIT':'ABORT';assert.equal(got,expect,label+': '+r.stderr);if(after)after();cases.push([label,got+(got==='ABORT'?' ('+(r.stderr.match(/(fence_\w+|FOREIGN KEY constraint failed|CHECK constraint failed)/)||[''])[0]+')':'')]);};
const count=t=>val(`SELECT count(*) FROM ${t}`);
const H=(o,r,w,p)=>`INSERT INTO hist VALUES('${o}',${r},'${w}','${p}');`;
const W=(kind,c1,c2,c3,c4,writer,gen,mode,k1='NULL',k2='NULL')=>`INSERT INTO witness(kind,c1,c2,c3,c4,writer,control_generation,mode,k1,k2) VALUES('${kind}','${c1}','${c2}','${c3}','${c4}','${writer}',${gen},'${mode}',${k1},${k2});`;
run('old history batch, no witness, E2a pending',H('o1',1,'resolver_chunk','{"s":1}'),'ABORT',()=>assert.equal(count('hist'),0));
run('compatible history batch (evidence, witness, history)',`INSERT INTO ev VALUES('K1');`+W('history','o1','1','resolver_chunk','{"s":1}','discovery_decision',1,'evidence',"'K1'")+H('o1',1,'resolver_chunk','{"s":1}'),'COMMIT',()=>{assert.equal(count('hist'),1);assert.equal(count('witness'),0);});
run('orphan-only batch (witness, no guarded statement) fails AT COMMIT',W('history','o9','1','resolver_chunk','{}','discovery_decision',1,'exempt'),'ABORT',()=>assert.equal(count('witness'),0));
run('orphan plus an unrelated committed write is also refused',`INSERT INTO ev VALUES('KX');`+W('history','o9','1','resolver_chunk','{}','discovery_decision',1,'exempt'),'ABORT',()=>assert.equal(count('ev'),1));
run('replay of the same effect without a new witness',H('o1',1,'resolver_chunk','{"s":1}'),'ABORT');
run('witness for another payload cannot authorize (exact payload)',W('history','o2','1','resolver_chunk','{"s":1}','discovery_decision',1,'exempt')+H('o2',1,'resolver_chunk','{"s":2}'),'ABORT',()=>assert.equal(count('witness'),0));
run('stale control generation',W('history','o3','1','resolver_chunk','{}','discovery_decision',0,'exempt')+H('o3',1,'resolver_chunk','{}'),'ABORT');
run('evidence mode with a missing key',W('history','o4','1','resolver_chunk','{}','discovery_decision',1,'evidence',"'NOPE'")+H('o4',1,'resolver_chunk','{}'),'ABORT');
run('owner step, E2c off: not gated',H('o5',1,'owner_assign','{}'),'COMMIT');
run('policy writer: not gated',H('o6',1,'catalog_policy_exclude','{}'),'COMMIT');
sql(`UPDATE ctl SET state='on',generation=2 WHERE writer='discovery_owner';`);
run('owner step, E2c on, no witness',H('o7',1,'owner_assign','{}'),'ABORT');
run('owner step, E2c on, two keys present',`INSERT INTO ev VALUES('KA');INSERT INTO ev VALUES('KB');`+W('history','o8','1','owner_assign','{}','discovery_owner',2,'evidence',"'KA'","'KB'")+H('o8',1,'owner_assign','{}'),'COMMIT');
run('owner step, second key missing',W('history','o10','1','owner_assign','{}','discovery_owner',2,'evidence',"'KA'","'MISSING'")+H('o10',1,'owner_assign','{}'),'ABORT');
const PROV=t=>`'{"source":"ratings_alias_bridge","tmdb":"${t}","adr":"0184"}'`;
// the real claim shape: `src/canonical-mutations.js` writes the external id as an UPSERT with trusted 1 and conflicting 0
const UPS=(film,lid,t)=>`INSERT INTO fei(film_id,scheme,value,trusted,conflicting,provenance_json) VALUES('${film}','letterboxd','${lid}',1,0,${PROV(t)}) ON CONFLICT(film_id,scheme,value) DO UPDATE SET trusted=excluded.trusted,conflicting=excluded.conflicting,provenance_json=excluded.provenance_json;`;
run('old claim batch (scheme letterboxd, bridge provenance), no witness',`${UPS('film:1','lid1','603')}`,'ABORT');
run('compatible rooted claim',`INSERT INTO ev VALUES('KC');`+W('claim','film:1','lid1','603','','claim_alias_bridge',1,'evidence',"'KC'")+`${UPS('film:1','lid1','603')}`,'COMMIT',()=>assert.equal(count('witness'),0));
run('compatible rootless claim (exempt)',W('claim','film:2','lid2','604','','claim_alias_bridge',1,'exempt')+`${UPS('film:2','lid2','604')}`,'COMMIT');
run('claim witness for another film cannot authorize',W('claim','film:3','lid3','605','','claim_alias_bridge',1,'exempt')+`${UPS('film:4','lid3','605')}`,'ABORT');
run('same-key conflict: an old claim UPSERT over the existing bridged row still needs a witness',UPS('film:1','lid1','603'),'ABORT');
run('seed: a bridged LID claimed compatibly on film:6',W('claim','film:6','lid6','606','','claim_alias_bridge',1,'exempt')+UPS('film:6','lid6','606'),'COMMIT');
run('merge transfer of that bridged LID to film:7 with E2b pending (trusted 0 copy, delete source, restore trust)',`INSERT INTO fei(film_id,scheme,value,trusted,conflicting,provenance_json) SELECT 'film:7',scheme,value,0,conflicting,provenance_json FROM fei WHERE film_id='film:6' ON CONFLICT(film_id,scheme,value) DO NOTHING;DELETE FROM fei WHERE film_id='film:6';UPDATE fei SET trusted=1 WHERE film_id='film:7' AND scheme='letterboxd' AND value='lid6' AND conflicting=0;`,'COMMIT',()=>assert.equal(val("SELECT trusted FROM fei WHERE film_id='film:7' AND value='lid6'"),1));
run('merge transfer onto a Film that already holds the same key (DO NOTHING)',`INSERT INTO fei(film_id,scheme,value,trusted,conflicting,provenance_json) SELECT 'film:7',scheme,value,0,conflicting,provenance_json FROM fei WHERE film_id='film:7' ON CONFLICT(film_id,scheme,value) DO NOTHING;`,'COMMIT');
run('a claim insert shape with trusted 0 is not a claim (merge copy classification)',`INSERT INTO fei VALUES('film:8','letterboxd','lid8',0,0,${PROV('608')});`,'COMMIT');
run('witness shape: evidence mode with both keys NULL is rejected by the table',W('history','o11','1','resolver_chunk','{}','discovery_decision',1,'evidence')+H('o11',1,'resolver_chunk','{}'),'ABORT');
run('witness shape: exempt mode carrying a key is rejected by the table',W('history','o12','1','resolver_chunk','{}','discovery_decision',1,'exempt',"'KA'")+H('o12',1,'resolver_chunk','{}'),'ABORT');
run('witness shape: second key without the first is rejected by the table',W('history','o13','1','owner_assign','{}','discovery_owner',2,'evidence','NULL',"'KB'")+H('o13',1,'owner_assign','{}'),'ABORT');
run('other canonical external-id writer (other source): not gated',`INSERT INTO fei VALUES('film:5','tmdb','5',1,0,${"'{\"source\":\"other\"}'"});`,'COMMIT');
run('receipt-only settlement: not gated',`INSERT INTO receipt VALUES('r1','pending');UPDATE receipt SET state='applied' WHERE request_id='r1';`,'COMMIT');
run('activation with the pinned trigger definitions',`INSERT INTO chg VALUES('discovery_decision','activate');`,'COMMIT');
must(`DROP TRIGGER fei_fence;CREATE TRIGGER fei_fence BEFORE INSERT ON fei BEGIN SELECT 1; END;`);
run('activation after a trigger was altered (same name, other body)',`INSERT INTO chg VALUES('discovery_decision','drain_complete');`,'ABORT');
must(`DROP TRIGGER fei_fence;DROP TRIGGER hist_fence;`);
run('activation after the triggers were removed',`INSERT INTO chg VALUES('discovery_decision','activate');`,'ABORT');
console.log(cases.map(([a,b])=>b.padEnd(48)+a).join('\n'));
fs.rmSync(dir,{recursive:true,force:true});
