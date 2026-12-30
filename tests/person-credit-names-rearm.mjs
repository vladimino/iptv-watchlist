// AIR-1194: the re-arm operator, on the real migrated schema, the real inbox, drain and producer. Injected responses and synthetic ids only; no network, nothing applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopy} from './schema-template.mjs';
import {tools,movie,upstream} from './catalog-enrichment-fixtures.mjs';
import * as D from '../src/catalog-enrichment-drain.js';
import * as Op from '../scripts/person-credit-names-rearm-production.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-credit-names-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr||text);return r;};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const T='2026-11-26T10:00:00.000Z';
const at=s=>new Date(Date.parse(T)+s*1000).toISOString();
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+
 "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T+"');";
const FILM='film:tmdb:603';
let n=0;
const world=()=>{
 const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);
 sqlite(file,OPEN+`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',2,NULL,'Kept','${T}');INSERT INTO film_external_id VALUES ('${FILM}','tmdb','603',1,0,NULL);`+
  `DELETE FROM enrichment_signal;INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:603','rated','',1,'pending','${T}');`);
 return {file,env:{DB:d1Standin(file)}};
};
// 60 actors and one director: two credits chunks; one actor has no name at the source
const cast=Array.from({length:60},(_,i)=>({id:100+i,name:i===7?'':'Актёр '+i,original_name:i===7?'':'Actor '+i,order:i}));
const tm=movie({credits:{cast,crew:[{id:12,name:'Лана',original_name:'Lana',job:'Director'}]}});
let tick=0;
const drain=async(w,now,answer=tm)=>{const impl=upstream({tm:answer}),log=console.log;console.log=()=>{};try{await D.drain(w.env,{runId:'run-names-'+(tick++)+'-abcdef',clock:()=>now,tools,fetchImpl:impl});}finally{console.log=log;}return impl.calls.filter(url=>url.includes('themoviedb')).length;};
const aliasCount=file=>rows(file,"SELECT (SELECT COUNT(*) FROM person_alias) AS legacy,(SELECT COUNT(*) FROM person_record_alias) AS record")[0];
const named=file=>rows(file,"SELECT DISTINCT person_id FROM person_alias ORDER BY person_id").map(row=>row.person_id);
const credits=file=>rows(file,'SELECT person_id,role FROM film_person_credit ORDER BY person_id,role');
const creditRows=file=>rows(file,"SELECT status,json_array_length(expected_json,'$.items[0]') AS width FROM catalog_enrichment_state WHERE part='credits' AND source='tmdb' ORDER BY slot");
const stateOf=w=>JSON.stringify(['enrichment_signal','catalog_enrichment_state','film_person_credit','person_alias'].map(table=>rows(w.file,'SELECT * FROM '+table+' ORDER BY 1,2,3')));
const argv=(...args)=>['node','op','--target','iptv',...args];
const applyArgs=['--apply','--confirm','apply','--at',at(100),'--operator-sha256',Op.operatorSha256(),'--limit','10'];
const run=(w,args)=>Op.runRearmProduction({argv:argv(...args),deps:{binding:d1Standin(w.file)}});

// a Film enriched before names were kept: settled credits, two-element expected items, no alias of any Person
async function old(){
 const w=world();
 await drain(w,at(10));
 assert.equal(credits(w.file).length,61);
 sqlite(w.file,"DELETE FROM person_alias;DELETE FROM person_record_alias;UPDATE catalog_enrichment_state SET expected_json=json_set(expected_json,'$.items',json((SELECT json_group_array(json_array(json_extract(value,'$[0]'),json_extract(value,'$[1]'))) FROM json_each(expected_json,'$.items')))) WHERE part='credits' AND expected_json IS NOT NULL");
 assert.deepEqual(creditRows(w.file),[{status:'complete',width:2},{status:'complete',width:2}]);
 return w;
}

// ---- arguments ----
for(const bad of [['--apply'],['--dry-run','--apply'],['--dry-run','--films','film:1','--after','film:0'],applyArgs.slice(0,-2),[...applyArgs.slice(0,-1),String(Op.MAX_LIMIT+1)],['--withdraw','--confirm','apply']])assert.throws(()=>Op.parseArgs(argv(...bad)),error=>error.exit===2,JSON.stringify(bad));

// ---- the drain alone never names them; dry run writes nothing; apply arms once; one TMDB request writes the names; credits are unchanged ----
{
 const w=await old(),shown=credits(w.file);
 assert.equal(await drain(w,at(20)),0);
 assert.deepEqual(aliasCount(w.file),{legacy:0,record:0});
 const before=stateOf(w);
 const dry=await run(w,['--dry-run']);
 assert.equal(dry.exit,0,JSON.stringify(dry.result));
 assert.deepEqual(dry.result.totals,{examined:1,eligible:1,armed:0,nameless:61,linkFilms:0});
 assert.equal(stateOf(w),before,'dry run writes nothing');
 assert.equal((await run(w,applyArgs.map(value=>value===Op.operatorSha256()?'a'.repeat(64):value))).result.reason,'operator_sha256_mismatch');
 const applied=await run(w,applyArgs);
 assert.equal(applied.result.totals.armed,1,JSON.stringify(applied.result));
 assert.deepEqual(creditRows(w.file).map(row=>row.status),['complete','complete'],'rows are reopened by the drain, not by the operator');
 assert.equal((await run(w,applyArgs)).result.skipped.already_armed,1);
 assert.equal(await drain(w,at(200)),1);
 assert.equal(named(w.file).length,60,'every Person the source names');
 assert.ok(!named(w.file).includes('person:tmdb_actor/107'));
 assert.deepEqual(credits(w.file),shown);
 assert.deepEqual(creditRows(w.file),[{status:'complete',width:4},{status:'complete',width:4}]);
 const after=await run(w,applyArgs);
 assert.deepEqual([after.result.totals.armed,after.result.skipped.already_armed,after.result.outstandingBefore],[0,1,0],'a Person the source cannot name does not re-arm the Film');
}

// ---- withdraw closes what the drain has not consumed and the Film can be armed again; ineligible Films are typed ----
{
 const w=await old();
 assert.equal((await run(w,[...applyArgs,'--films',FILM+',film:absent'])).result.totals.armed,1);
 const back=await run(w,['--withdraw','--confirm','withdraw','--operator-sha256',Op.operatorSha256()]);
 assert.deepEqual([back.exit,back.result.withdrawn],[0,1],JSON.stringify(back.result));
 assert.equal(await drain(w,at(150)),0);
 for(const [set,undo,reason] of [["held=1","held=0",'held'],["status='due'","status='complete'",'unfinished']]){
  const where=" WHERE part='credits' AND source='tmdb' AND slot=1";
  sqlite(w.file,'UPDATE catalog_enrichment_state SET '+set+where);
  assert.equal((await run(w,['--dry-run','--films',FILM])).result.films[0].reason,reason);
  sqlite(w.file,'UPDATE catalog_enrichment_state SET '+undo+where);
 }
 sqlite(w.file,"UPDATE film_external_id SET trusted=0");
 assert.equal((await run(w,['--dry-run','--films',FILM])).result.films[0].reason,'no_tmdb_anchor');
 sqlite(w.file,"UPDATE film_external_id SET trusted=1");
 assert.equal((await run(w,applyArgs)).result.totals.armed,1);
}

// ---- the ceiling of unfinished armed Films ----
{
 const w=await old();
 sqlite(w.file,`WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM i WHERE n<${Op.MAX_OUTSTANDING}) INSERT INTO enrichment_signal (kind,subject,source,part,version,state,cause_ref,armed_at) SELECT 'source_changed','film:x'||n,'tmdb','credits',1,'pending','${Op.CAUSE}','${T}' FROM i`);
 const full=await run(w,applyArgs);
 assert.deepEqual([full.exit,full.result.stopped.reason,full.result.totals.armed],[3,'outstanding_ceiling',0],JSON.stringify(full.result.stopped));
}
// ---- AIR-1287: a Film the default cause armed is armed once more under its own cause; the drain fetches TMDB again and removes what the list dropped ----
{
 const w=await old(),stale=['--cause',Op.STALE_CAUSE,'--films',FILM];
 const dropped=['person:tmdb_actor/150','person:tmdb_actor/151'];
 const shorter=movie({credits:{cast:cast.filter(item=>item.id!==150&&item.id!==151),crew:tm.credits.crew}});
 const listed=()=>credits(w.file).map(row=>row.person_id);
 assert.equal((await run(w,applyArgs)).result.totals.armed,1);
 assert.equal(await drain(w,at(200)),1);
 assert.equal((await run(w,applyArgs)).result.skipped.already_armed,1);
 // TMDB has since dropped two people; a settled Film is not read again by itself
 assert.equal(await drain(w,at(210),shorter),0);
 assert.equal(listed().length,61);

 for(const bad of [['--dry-run','--cause',Op.STALE_CAUSE],[...applyArgs,'--cause',Op.STALE_CAUSE],['--dry-run','--cause','other','--films',FILM]])assert.throws(()=>Op.parseArgs(argv(...bad)),error=>error.exit===2,JSON.stringify(bad));
 const before=stateOf(w);
 const dry=await run(w,['--dry-run',...stale]);
 assert.deepEqual([dry.exit,dry.result.cause,dry.result.totals.eligible,dry.result.outstandingBefore],[0,Op.STALE_CAUSE,1,0],JSON.stringify(dry.result));
 assert.equal(stateOf(w),before,'dry run writes nothing');

 // withdraw is per cause and frees the digest
 assert.equal((await run(w,[...applyArgs,...stale])).result.totals.armed,1);
 const withdraw=['--withdraw','--confirm','withdraw','--operator-sha256',Op.operatorSha256()];
 assert.equal((await run(w,withdraw)).result.withdrawn,0,'the default cause does not close it');
 assert.equal((await run(w,[...withdraw,'--cause',Op.STALE_CAUSE])).result.withdrawn,1);
 assert.equal(await drain(w,at(250),shorter),0);

 assert.equal((await run(w,[...applyArgs,...stale])).result.totals.armed,1);
 assert.equal((await run(w,[...applyArgs,...stale])).result.skipped.already_armed,1,'idempotent within the cause');
 assert.equal((await run(w,applyArgs)).result.skipped.already_armed,1,'the default cause does not take it back');
 assert.deepEqual([(await run(w,['--dry-run',...stale])).result.outstandingBefore,(await run(w,['--dry-run'])).result.outstandingBefore],[1,0]);
 assert.equal(await drain(w,at(300),shorter),1,'a fresh TMDB request, not a resume from D1');
 assert.equal(listed().length,59);
 assert.ok(dropped.every(id=>!listed().includes(id)));
 assert.equal(rows(w.file,`SELECT COUNT(*) AS n FROM person WHERE id IN ('${dropped.join("','")}')`)[0].n,2,'Persons stay');
 assert.deepEqual(creditRows(w.file).map(row=>row.status),['complete','complete']);
 const after=await run(w,[...applyArgs,...stale]);
 assert.deepEqual([after.result.totals.armed,after.result.skipped.already_armed,after.result.outstandingBefore],[0,1,0]);
}

// ---- AIR-1287: a Film with no nameless Person is eligible under its own cause only ----
{
 const w=world();
 await drain(w,at(10),movie({credits:{cast:cast.filter(item=>item.name),crew:tm.credits.crew}}));
 assert.equal((await run(w,['--dry-run','--films',FILM])).result.films[0].reason,'no_nameless_person');
 assert.equal((await run(w,[...applyArgs,'--cause',Op.STALE_CAUSE,'--films',FILM])).result.totals.armed,1);
}
console.log('person credit names re-arm (AIR-1194, AIR-1287): ok');
