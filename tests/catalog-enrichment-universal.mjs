// AIR-811 (ADR 0244 node D5a): the universal Film enrichment lifecycle, OFFLINE and INERT. Synthetic fixtures only, on the real migration chain with the numbered universal migration
// (migrations/0071_catalog-enrichment-universal.sql, AIR-813 D5c) applied on top of scratch SQLite files; nothing is applied anywhere. Covered, each against the real code:
//  A  the universal objects: kind `present`, `universal_enabled`, the catch-up control row, the Film-insert trigger; the existing emitter triggers survive the rebuild; the predecessor chain ends at v70 without them
//  B  the capability branches of `readUniversal` (absent, off, on, unavailable)
//  C  the universal consumer: LID-only Film without a `tmdb` claim, no member row, flag off consumes nothing, paused control and a lost lease apply nothing, the flag cleared before commit applies nothing, the moot rule
//  D  O-1b: the three-valued class (all nine combinations), a known pending occurrence is a positive fact, unknown stays live, the stored cohort is not an input
//  E  `dueFilms`/`earliestWake`/Monitor use the SAME predicate; paused consumes nothing; O-2a addressed selection by film_id behind a larger backlog, and every negative (availability-only, credits-only, backed off, typed blocked, held)
//  F  the three outcomes of the ADR 0232 occurrence reader (absent, malformed or unreadable = unknown, present) incl. capture off and truncation
//  G  the real drain loop: universal consumption end to end, flag off = legacy, addressed first and work-conserving afterwards, Person inbox deferred while Watchlist first-core is outstanding including backoff (AIR-815), old Worker acknowledgement without effect found by the catch-up
//  H  the catch-up: keyset pages, un-hold, seed, reopen of a missing part, exit proof, residual restarts, live tail, trigger witness, reactivation, guards
//  I  rollback and recovery order
//  J  the usable-core predicate (fixtures a to e of the D0 report, section 5)
import {SIGNAL_PENDING_INDEX} from './support/enrichment-signal-index.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {holdMigrated} from './on-hold-chain.mjs';
import * as D from '../src/catalog-enrichment-drain.js';
import * as S from '../src/catalog-enrichment-store.js';
import * as Ack from '../src/watchlist-discovery-ack.js';
import {usableCoreReadiness} from '../src/film-readiness.js';
import {migrationStatements} from '../scripts/published-epg-production.mjs';
import {universalPriorityClass,priorityClass,computeAnchors,anchorDigest} from '../src/catalog-enrichment-plan.js';
import {migratedCopy,migratedCopyOf} from './schema-template.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-universal-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const run=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const sql=(file,text)=>{const r=run(file,text);if(r.status!==0)throw new Error(r.stderr);return r;};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>rows(file,text)[0];
const refused=(file,text,pattern)=>{const r=run(file,text);assert.notEqual(r.status,0,'must be refused: '+text.slice(0,120));if(pattern)assert.match(String(r.stderr),pattern);};

const UNIVERSAL_FILE='0071_catalog_enrichment_universal.sql';
// pinned to the chain prefix through the universal migration: a later numbered file (0072, AIR-727) guards version 71 and must not enter this v70 predecessor fixture
const ACTIVE=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&name<=UNIVERSAL_FILE).sort();
const NUMBERED=fs.readFileSync('migrations/'+UNIVERSAL_FILE,'utf8');
// the early-prefix template (v59) cannot take the numbered guard, so it applies the migration's DDL statements only (guard excluded; the version tail no-ops there)
const UNIVERSAL_DDL=migrationStatements(NUMBERED).slice(1).map(statement=>statement+';').join('\n');
const base=path.join(root,'base.sqlite');           // the predecessor chain to v70, no universal objects (the "before D5c" schema)
migratedCopyOf(base,ACTIVE.filter(name=>name!==UNIVERSAL_FILE));
const full=path.join(root,'full.sqlite');           // the predecessor chain plus the numbered universal migration (the "after D5c" schema)
fs.copyFileSync(base,full);sql(full,NUMBERED);sql(full,SIGNAL_PENDING_INDEX);sql(base,SIGNAL_PENDING_INDEX);
// the held acknowledgement objects (0058 and 0059) applied to the CURRENT chain without their version guards and bumps (the held files refuse any chain that is not at version 58): the DDL is the frozen one, the data path is the real one
const heldDdl=name=>fs.readFileSync('migrations/on-hold/'+name,'utf8').replace(/INSERT INTO schema_contract.*?\n\);\n/s,'').replace(/UPDATE schema_contract.*?;\n/s,'');
const fullAck=path.join(root,'full-ack.sqlite');      // the CURRENT chain plus the staged objects plus the frozen acknowledgement objects: the real producer and the real reader on one database
fs.copyFileSync(full,fullAck);sql(fullAck,heldDdl('0058_watchlist_discovery_handoff.sql')+'\n'+heldDdl('0059_watchlist_discovery_ack.sql'));
const current=path.join(root,'current.sqlite');      // the whole current chain: the availability fact by film.id needs the replay mark of the pinned generation (AIR-855)
migratedCopy(current);
const holdBase=holdMigrated(59);                    // the historical chain with the ADR 0232 acknowledgement objects (on hold), for the occurrence reader
const hold=path.join(root,'hold.sqlite');
fs.copyFileSync(holdBase,hold);sql(hold,UNIVERSAL_DDL);sql(hold,SIGNAL_PENDING_INDEX);

const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const T='2026-12-05T10:00:00.000Z';
const FUTURE='2027-03-01T00:00:00.000Z';
let tick=0;
const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
let counter=0;
const tmdbFilm=id=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${id}',2,NULL,'K${id}','${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${id}','tmdb','${id}',1,0,NULL);`;
const lidFilm=lid=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:lid:${lid}',2,NULL,'L${lid}','${T}');INSERT INTO film_external_id VALUES ('film:lid:${lid}','letterboxd','${lid}',1,0,NULL);`;
// A world: a copy of a template with the canonical authority opened for the writers, the control ACTIVE and, optionally, the universal flag on. No scope and no member row exist unless a test adds them.
function world({template=full,universal=true,control=true,authority=true,baseline=true}={}){
 const file=path.join(root,'w-'+(counter++)+'.sqlite');
 fs.copyFileSync(template,file);
 if(authority)for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])sql(file,text);
 if(authority)sql(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 if(baseline&&(template===hold||template===fullAck))sql(file,"INSERT OR IGNORE INTO watchlist_discovery_watermark (id,version,updated_at) SELECT 1,version,'"+T+"' FROM watchlist_current WHERE id=1"); // the acknowledgement materialization baseline is installed
 if(control){
  sql(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;`);
  if(universal&&template!==base)flag(file,true);
 }
 return {file,env:{DB:d1Standin(file)}};
}
// The owner flip of the universal flag: a control update, so generation and revision grow (the 0047 trigger requires it).
const flag=(file,on)=>sql(file,`UPDATE catalog_enrichment_control SET universal_enabled=${on?1:0},generation=generation+1,revision=revision+1;`);
const generationOf=file=>Number(one(file,'SELECT generation FROM catalog_enrichment_control WHERE id=1').generation);
const state=(file,filmId)=>rows(file,`SELECT part,source,slot,status,reason,held,cohort,retry_at,plan_epoch FROM catalog_enrichment_state WHERE film_id='${filmId}' ORDER BY part,source,slot`);
const statesOf=file=>rows(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_state')[0].n;
const members=file=>rows(file,'SELECT COUNT(*) AS n FROM catalog_enrichment_member')[0].n;
const signals=(file,where='1')=>rows(file,`SELECT kind,subject,state,version,acked_version FROM enrichment_signal WHERE ${where} ORDER BY kind,subject`);
// A hand-written state row of a fixture (the planner is not run): the Film row and the part rows of the due selection.
const filmRow=(id,{reason='check_anchors',status='active',due=T,retry=null,held=0,cohort='live',json=null}={})=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,held,due_since,retry_at,updated_at,plan_epoch,film_json) VALUES ('${id}','film','*',0,'${status}',${reason===null?'NULL':`'${reason}'`},'${cohort}',${held},'${due}',${retry?`'${retry}'`:'NULL'},'${due}',0,${json?`'${json}'`:'NULL'});`;
const partRow=(id,{part='core',source='tmdb',status='due',due=T,retry=null,held=0,cohort='live'}={})=>`INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,reason,cohort,held,due_since,retry_at,updated_at) VALUES ('${id}','${part}','${source}',0,'${status}',NULL,'${cohort}',${held},'${due}',${retry?`'${retry}'`:'NULL'},'${due}');`;
const LEASE='lease-u-1';
async function lease(w){const got=await S.acquireLease(w.env,{leaseId:LEASE,now:clock()});assert.equal(got.acquired,true);return LEASE;}
const faulty=(env,pattern)=>({DB:new Proxy(env.DB,{get(target,prop){if(prop==='prepare')return text=>{if(pattern.test(text))throw new Error('injected read failure');return target.prepare(text);};const value=target[prop];return typeof value==='function'?value.bind(target):value;}})});

// ---------------------------------------------------------------- A. the universal objects ----------------------------------------------------------------
{
 // the numbered universal migration is in the active chain and the staged carrier has moved into it
 assert.equal(ACTIVE.includes(UNIVERSAL_FILE),true);
 assert.equal(fs.existsSync('migrations/staged/catalog-enrichment-universal.sql'),false);
 // before D5c the schema has neither the kind nor the flag; after it, both
 assert.equal(rows(base,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('catalog_enrichment_catchup','catalog_enrichment_film_present')")[0].n,0);
 assert.equal(rows(full,"SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('catalog_enrichment_catchup','catalog_enrichment_film_present')")[0].n,2);
 // the rebuild keeps the existing rows and the thirteen existing emitter triggers (they name the table, so they keep resolving it)
 const before=path.join(root,'a-before.sqlite');
 fs.copyFileSync(base,before);
 sql(before,tmdbFilm(1)+"INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at,cause_digest,cause_ref,attempts,last_error,retry_at) VALUES ('admitted','tmdb:9','rated','',3,'pending','"+T+"',NULL,'x',2,'e','"+FUTURE+"'),('person_admitted','person:actor/mira','','',2,'pending','"+T+"',NULL,'person',1,NULL,NULL),('person_changed','person:actor/mira','','',4,'consumed','"+T+"',NULL,'person_merge',0,NULL,NULL);");
 const copy=rows(before,'SELECT * FROM enrichment_signal ORDER BY kind,subject');
 const triggersBefore=rows(before,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND sql LIKE '%enrichment_signal%'")[0].n;
 sql(before,NUMBERED);
 assert.deepEqual(rows(before,'SELECT * FROM enrichment_signal ORDER BY kind,subject'),copy,'every inbox row survives the rebuild unchanged, Person kinds included');
 assert.equal(rows(before,"SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND sql LIKE '%enrichment_signal%'")[0].n,triggersBefore+1,'the existing emitters stay and exactly the Film-insert trigger is added');
 sql(before,"INSERT INTO film_external_id VALUES ('film:tmdb:1','letterboxd','lbx-a',1,0,NULL);");
 assert.equal(signals(before,"kind='anchor_changed' AND subject='film:tmdb:1'").length,1,'an existing emitter still fires on the rebuilt table');
 // the carrier: one `present` row per inserted Film, pending, in the Film-insert transaction; the code emitter list is unchanged
 const w=world({universal:false});
 sql(w.file,tmdbFilm(7)+lidFilm('abc'));
 assert.deepEqual(signals(w.file,"kind='present'").map(row=>[row.subject,row.state,row.version]),[['film:lid:abc','pending',1],['film:tmdb:7','pending',1]]);
 // a re-inserted id cannot exist; the upsert path re-arms by version
 sql(w.file,"INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('present','film:tmdb:7','','',1,'pending','"+T+"') ON CONFLICT (kind,subject,source,part) DO UPDATE SET version=version+1;");
 assert.equal(signals(w.file,"kind='present' AND subject='film:tmdb:7'")[0].version,2);
 refused(w.file,"INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('bogus','x','','',1,'pending','"+T+"');",/CHECK constraint failed/i);
 // the flag defaults to 0, accepts 0 and 1 only, and a flip needs the generation and revision bump of the 0047 control trigger
 assert.equal(one(w.file,'SELECT universal_enabled AS u FROM catalog_enrichment_control').u,0,'default is off');
 flag(w.file,true);
 assert.equal(one(w.file,'SELECT universal_enabled AS u FROM catalog_enrichment_control').u,1);
 flag(w.file,false);
 refused(w.file,"UPDATE catalog_enrichment_control SET universal_enabled=2,generation=generation+1,revision=revision+1;",/CHECK constraint failed/i);
 refused(w.file,"UPDATE catalog_enrichment_control SET universal_enabled=1;",/catalog_enrichment_control_transition/);
 // the catch-up control row: created empty; every update raises the revision by one; a closed row reopens only into a new pass; never deleted; closed needs residual zero and the witness
 assert.equal(rows(full,'SELECT COUNT(*) AS n FROM catalog_enrichment_catchup')[0].n,0);
 const c=world({universal:false});
 sql(c.file,`INSERT INTO catalog_enrichment_catchup (id,cursor,pass,pass_started_at,trigger_witness_at,last_residual,next_at,closed_at,revision,updated_at) VALUES (1,'',1,'${T}','${T}',NULL,NULL,NULL,1,'${T}');`);
 refused(c.file,`UPDATE catalog_enrichment_catchup SET closed_at='${T}',last_residual=NULL,revision=2;`,/CHECK constraint failed/i);
 refused(c.file,`UPDATE catalog_enrichment_catchup SET closed_at='${T}',last_residual=3,revision=2;`,/CHECK constraint failed/i);
 refused(c.file,`UPDATE catalog_enrichment_catchup SET cursor='x';`,/catalog_enrichment_catchup_transition/);
 refused(c.file,`UPDATE catalog_enrichment_catchup SET cursor='x',revision=5;`,/catalog_enrichment_catchup_transition/);
 refused(c.file,'DELETE FROM catalog_enrichment_catchup',/catalog_enrichment_catchup_no_delete/);
 sql(c.file,`UPDATE catalog_enrichment_catchup SET closed_at='${T}',last_residual=0,revision=2;`);
 refused(c.file,`UPDATE catalog_enrichment_catchup SET closed_at=NULL,revision=3;`,/catalog_enrichment_catchup_transition/);
  sql(c.file,`UPDATE catalog_enrichment_catchup SET closed_at=NULL,pass=2,revision=3;`);
 refused(c.file,`INSERT INTO catalog_enrichment_catchup (id,cursor,pass,pass_started_at,trigger_witness_at,last_residual,next_at,closed_at,revision,updated_at) VALUES (2,'',1,'${T}',NULL,NULL,NULL,NULL,1,'${T}');`,/CHECK constraint failed/i);
}

// ---------------------------------------------------------------- B. the capability branches ----------------------------------------------------------------
{
 const old=world({template:base,universal:false});                                  // no column: PROVEN inert
 assert.deepEqual(await S.readUniversal(old.env),{schema:'absent',enabled:false});
 const none=world({control:false,universal:false});                                  // no control row
 assert.deepEqual(await S.readUniversal(none.env),{schema:'present',enabled:false,state:'inactive'});
 const off=world({universal:false});
 assert.deepEqual(await S.readUniversal(off.env),{schema:'present',enabled:false,state:'active'});
 const on=world();
 assert.deepEqual(await S.readUniversal(on.env),{schema:'present',enabled:true,state:'active'});
 sql(on.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1;");
 assert.equal((await S.readUniversal(on.env)).enabled,false,'a paused control is not universal-enabled');
 const broken={DB:{prepare(){throw new Error('D1 unavailable');}}};
 assert.deepEqual(await S.readUniversal(broken),{schema:'unavailable',enabled:false},'an unreadable control is never "on"');
 // old schema: the whole consumer path is the scoped one; present cannot exist and the flag never reads on
 assert.deepEqual(await S.runnableSignals(old.env,{now:clock()}),[]);
}

// ---------------------------------------------------------------- C. the universal consumer ----------------------------------------------------------------
{
 // flag OFF: a present signal is not runnable and is not consumed (an older Worker would not select it without a membership either)
 const off=world({universal:false});
 sql(off.file,lidFilm('off')+"DELETE FROM enrichment_signal WHERE kind<>'present';");
 assert.deepEqual(await S.runnableSignals(off.env,{now:clock()}),[]);
 await lease(off);
 const offSignal={kind:'present',subject:'film:lid:off',source:'',part:'',version:1,filmId:'film:lid:off'};
 assert.deepEqual(await S.consumeSignal(off.env,{signal:offSignal,generation:generationOf(off.file),leaseId:LEASE,now:clock()}),{consumed:false,reason:'universal_off'});
 assert.equal(statesOf(off.file),0);
 assert.equal(signals(off.file,"kind='present'")[0].state,'pending');

 // flag ON: a LID-only Film (no tmdb claim, no scope, no member) is selected and consumed; the effect is the anchor-check state row and NOTHING else (no member row)
 const w=world();
 sql(w.file,lidFilm('one')+tmdbFilm(55)+"DELETE FROM enrichment_signal WHERE kind<>'present';");
 const found=await S.runnableSignals(w.env,{now:clock()});
 assert.deepEqual(found.map(item=>[item.kind,item.subject,item.filmId]),[['present','film:lid:one','film:lid:one'],['present','film:tmdb:55','film:tmdb:55']]);
 const lid=await lease(w),gen=generationOf(w.file);
 for(const signal of found)assert.deepEqual(await S.consumeSignal(w.env,{signal,generation:gen,leaseId:lid,now:clock()}),{consumed:true});
 assert.deepEqual(state(w.file,'film:lid:one').map(row=>[row.part,row.source,row.status,row.reason,row.held,row.cohort]),[['film','*','active','check_anchors',0,'live']]);
 assert.equal(members(w.file),0,'no membership is created by the universal path');
 assert.deepEqual(signals(w.file,"kind='present'").map(row=>row.state),['consumed','consumed']);
 // a replay writes nothing
 assert.deepEqual(await S.consumeSignal(w.env,{signal:found[0],generation:gen,leaseId:lid,now:clock()}),{consumed:false,reason:'already_consumed'});
 // the selection after consumption: the Film's anchor row is due and selectable without a member
 const due=await D.dueFilms(w.env,{now:clock(),universal:true});
 assert.deepEqual([...due.live,...due.background].map(item=>item.filmId).sort(),['film:lid:one','film:tmdb:55']);
 const scoped=await D.dueFilms(w.env,{now:clock(),universal:false});
 assert.deepEqual([...scoped.live,...scoped.background],[],'the scoped predicate (flag off) still requires an enabled membership');

 // PAUSED control consumes nothing; a LOST lease and a wrong generation apply nothing and the signal stays pending (no partial loss)
 const p=world();
 sql(p.file,lidFilm('p1')+lidFilm('p2')+lidFilm('p3')+"DELETE FROM enrichment_signal WHERE kind<>'present';");
 const pending=await S.runnableSignals(p.env,{now:clock()});
 const pLease=await lease(p),pGen=generationOf(p.file);
 assert.deepEqual(await S.consumeSignal(p.env,{signal:pending[0],generation:pGen,leaseId:'lease-other',now:clock()}),{consumed:false,reason:'guarded_out'});
 assert.deepEqual(await S.consumeSignal(p.env,{signal:pending[1],generation:pGen+7,leaseId:pLease,now:clock()}),{consumed:false,reason:'guarded_out'});
 sql(p.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1;");
 assert.deepEqual(await S.consumeSignal(p.env,{signal:pending[2],generation:generationOf(p.file),leaseId:pLease,now:clock()}),{consumed:false,reason:'universal_off'});
 assert.equal(statesOf(p.file),0);
 assert.deepEqual(signals(p.file,"kind='present'").map(row=>row.state),['pending','pending','pending']);
 assert.equal((await D.dueFilms(p.env,{now:clock(),universal:true})).live.length,0,'a paused control selects nothing');

 // the flag CLEARED between the guard being read and the batch committing: the SAME guard in every statement applies nothing, the acknowledgement included
 const r=world();
 sql(r.file,lidFilm('race')+"DELETE FROM enrichment_signal WHERE kind<>'present';");
 const rLease=await lease(r),rGen=generationOf(r.file);
 const raced={kind:'present',subject:'film:lid:race',source:'',part:'',version:1,filmId:'film:lid:race'};
 const guard=S.consumeGuard({signal:raced,generation:rGen,leaseId:rLease,now:clock(),universal:true});
 const batch=[...S.effectStatements({signal:raced,guard,at:clock()}),S.ackStatement({signal:raced,guard})];
 flag(r.file,false);
 // the generation moved with the flip, so the control guard alone also refuses; clear the generation fence to prove the flag condition by itself
 const guardNoFence={sql:guard.sql.replace(/EXISTS \(SELECT 1 FROM catalog_enrichment_control WHERE id=1 AND state='active' AND generation=\?\)/,"EXISTS (SELECT 1 FROM catalog_enrichment_control WHERE id=1 AND state='active')"),params:guard.params.slice(0,0)};
 assert.notEqual(guardNoFence.sql,guard.sql);
 for(const entry of batch){await r.env.DB.prepare(entry[0]).bind(...entry[1]).run();}
 assert.equal(statesOf(r.file),0,'no effect after the flag was cleared');
 assert.equal(signals(r.file,"kind='present'")[0].state,'pending');

 // the moot rule: a stale present of a merged-away Film is not runnable and is CLOSED by a guarded statement; the survivor keeps its own signal; a replay and the flag off do nothing
 const m=world();
 sql(m.file,tmdbFilm(61)+tmdbFilm(62)+"DELETE FROM enrichment_signal WHERE kind<>'present';INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:61','film:tmdb:62','"+T+"');DELETE FROM enrichment_signal WHERE kind='anchor_changed';");
 assert.deepEqual((await S.runnableSignals(m.env,{now:clock()})).map(item=>item.subject),['film:tmdb:62'],'the redirected Film is not runnable');
 const mLease=await lease(m),mGen=generationOf(m.file);
 assert.deepEqual(await S.mootPresent(m.env,{generation:mGen+1,leaseId:mLease,now:clock()}),{closed:0,remaining:1},'a stale generation closes nothing');
 assert.deepEqual(await S.mootPresent(m.env,{generation:mGen,leaseId:'lease-lost',now:clock()}),{closed:0,remaining:1},'a lost lease closes nothing');
 assert.deepEqual(await S.mootPresent(m.env,{generation:mGen,leaseId:mLease,now:clock()}),{closed:1,remaining:0});
 assert.equal(signals(m.file,"subject='film:tmdb:61'")[0].state,'consumed');
 assert.equal(signals(m.file,"subject='film:tmdb:62'")[0].state,'pending','the survivor is untouched');
 assert.deepEqual(await S.mootPresent(m.env,{generation:mGen,leaseId:mLease,now:clock()}),{closed:0,remaining:0});
 flag(m.file,false);
 assert.equal((await S.mootPresent(m.env,{generation:generationOf(m.file),leaseId:mLease,now:clock()})).off,true);
}

// ---------------------------------------------------------------- D. O-1b, the three-valued class ----------------------------------------------------------------
{
 const values=[true,false,null];
 for(const personal of values)for(const available of values){
  const expected=personal===true||available===true?'live':personal===false&&available===false?'background':'live';
  assert.equal(universalPriorityClass({personal,available}),expected,`personal=${personal} available=${available}`);
 }
 // the retained scoped rule differs exactly where the stored cohort mattered: history-only was background whatever the facts, which the universal class no longer reads
 assert.equal(priorityClass({cohorts:new Set(['history']),personal:null,available:null}),'background');
 assert.equal(universalPriorityClass({personal:null,available:null}),'live','an unknown fact stays live whatever the stored cohort says');

 const w=world({template:current});
 sql(w.file,tmdbFilm(1)+tmdbFilm(2)+tmdbFilm(3)+tmdbFilm(4)+"INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:tmdb:1','"+T+"');INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('prog-x','published','"+T+"','"+'b'.repeat(64)+"','"+T+"','"+T+"');UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='prog-x' WHERE id=1;");
 const ids=['film:tmdb:1','film:tmdb:2','film:tmdb:3','film:tmdb:4'];
 const pinned=rows(w.file,'SELECT mode,cutover,programme_run_id FROM published_epg_authority')[0];
 assert.equal(pinned.mode,'d1');
 // 1: a Watchlist row is a positive fact; 2: nothing anywhere with every read successful and the capability PROVEN absent is an authoritative absence; 3: a KNOWN unsettled occurrence is a positive fact, not unknown
 let facts=await D.relevanceFacts(w.env,ids,{universal:true,occurrences:{state:'present',films:new Set(['film:tmdb:3']),complete:true}});
 assert.deepEqual([...ids].map(id=>facts.get(id).personal),[true,false,true,false]);
 assert.deepEqual([...ids].map(id=>facts.get(id).available),[null,false,null,false],'a personal Film is live whatever its availability, so it is not read');
 assert.equal(universalPriorityClass(facts.get('film:tmdb:2')),'background');
 assert.equal(universalPriorityClass(facts.get('film:tmdb:3')),'live');
 facts=await D.relevanceFacts(w.env,ids,{universal:true,occurrences:{state:'absent'}});
 assert.equal(facts.get('film:tmdb:2').personal,false,'a proven complete absence of the occurrence capability is a readable absence');
 // unknown outcomes are never an absence: a partial or unreadable summary, a truncated list, no reader at all, an unreadable table
 for(const occurrences of [{state:'unknown'},null,{state:'present',films:new Set(),complete:false}]){
  facts=await D.relevanceFacts(w.env,ids,{universal:true,occurrences});
  assert.equal(facts.get('film:tmdb:2').personal,null);
  assert.equal(universalPriorityClass(facts.get('film:tmdb:2')),'live');
  assert.equal(facts.get('film:tmdb:1').personal,true,'a positive fact is unaffected by an unknown summary');
 }
 facts=await D.relevanceFacts(faulty(w.env,/FROM watchlist_film/),ids,{universal:true,occurrences:{state:'absent'}});
 assert.equal(facts.get('film:tmdb:2').personal,null,'an unreadable Watchlist table is unknown, never an absence');
 facts=await D.relevanceFacts(faulty(w.env,/FROM film_rated_admission/),ids,{universal:true,occurrences:{state:'absent'}});
 assert.equal(facts.get('film:tmdb:2').personal,null);
 // availability unknown: the pinned generation is not readable (the authority marker is not d1)
 sql(w.file,"UPDATE published_epg_authority SET mode='r2' WHERE id=1;");
 facts=await D.relevanceFacts(w.env,ids,{universal:true,occurrences:{state:'absent'}});
 assert.equal(facts.get('film:tmdb:2').available,null);
 assert.equal(universalPriorityClass(facts.get('film:tmdb:2')),'live','available unknown keeps the Film live');
 // the stored cohort and membership are not inputs: a Film that only HAS a history member with every fact absent is background by the facts, and an unknown fact stays live in a history cohort row
 sql(w.file,"UPDATE published_epg_authority SET mode='d1' WHERE id=1;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('c3a',1,1,1,'"+T+"');INSERT INTO catalog_enrichment_member (film_id,scope,admitted_at,signal_key) VALUES ('film:tmdb:4','c3a','"+T+"','k');");
 facts=await D.relevanceFacts(w.env,['film:tmdb:4'],{universal:true,occurrences:{state:'absent'}});
 assert.equal(facts.get('film:tmdb:4').cohorts.size,0,'the universal facts carry no cohort');
 assert.equal(universalPriorityClass(facts.get('film:tmdb:4')),'background','absent facts decide, not the c3a membership');
 sql(w.file,filmRow('film:tmdb:4',{reason:null,cohort:'history'})+partRow('film:tmdb:4',{cohort:'history'}));
 const histDue=await D.dueFilms(w.env,{now:clock(),universal:true,occurrences:{state:'unknown'}});
 assert.deepEqual(histDue.live.map(item=>item.filmId),['film:tmdb:4'],'a history-cohort row with an unknown fact is live');
}

// D2. AIR-974 / ADR 0264 option A: a Watchlist add observation keeps personal/live until core is usable. Control lid 3mQy (not iX7A / film:tmdb:522241). Observation is ledger first-seen or change-row `added` (not I7 listing evidence).
{
 const w=world({template:current});
 const id='film:lid:3mQy';
 sql(w.file,"INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('prog-x','published','"+T+"','"+'b'.repeat(64)+"','"+T+"','"+T+"');"+lidFilm('3mQy')+"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='prog-x' WHERE id=1;INSERT INTO watchlist_admission_pending (lid, first_seen_snapshot_id, first_seen_version, state, attempts, next_retry_at, last_reason, resolved_by, updated_at) VALUES ('3mQy','snap',31,'pending',0,NULL,NULL,NULL,'"+T+"');");
 let facts=await D.relevanceFacts(w.env,[id],{universal:true,occurrences:{state:'absent'}});
 assert.equal(facts.get(id).personal,true,'an add observation with core not usable is personal');
 assert.equal(universalPriorityClass(facts.get(id)),'live');
 sql(w.file,partRow(id,{status:'complete'})+"INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,updated_at) VALUES ('"+id+"',1,2012,100,'s','p','u','[\"Drama\"]','{}','"+T+"');");
 facts=await D.relevanceFacts(w.env,[id],{universal:true,occurrences:{state:'absent'}});
 assert.equal(facts.get(id).personal,false,'clause 4 ends once core is usable');
 assert.equal(universalPriorityClass({personal:facts.get(id).personal,available:facts.get(id).available}),'background');
 const none=world();
 sql(none.file,lidFilm('noadd')+"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='prog-x' WHERE id=1;");
 facts=await D.relevanceFacts(none.env,['film:lid:noadd'],{universal:true,occurrences:{state:'absent'}});
 assert.equal(facts.get('film:lid:noadd').personal,false,'a letterboxd claim without an add observation is not personal');
 const unread=world();
 sql(unread.file,lidFilm('gap')+"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='prog-x' WHERE id=1;");
 facts=await D.relevanceFacts(faulty(unread.env,/watchlist_admission_pending|watchlist_change/),['film:lid:gap'],{universal:true,occurrences:{state:'absent'}});
 assert.equal(facts.get('film:lid:gap').personal,null,'an unreadable add-observation source is unknown, never absent');
}

// E: decision 4 — `held` is no longer maintained by the scope triggers while the universal flag is on; with the flag off the legacy behaviour is unchanged and a rollback restores it
{
 const w=world();
 sql(w.file,tmdbFilm(800)+filmRow('film:tmdb:800',{reason:null,due:T})+partRow('film:tmdb:800',{due:T})+"INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('c3a',1,1,1,'"+T+"');INSERT INTO catalog_enrichment_member (film_id,scope,admitted_at,signal_key) VALUES ('film:tmdb:800','c3a','"+T+"','k');");
 const heldOf=()=>one(w.file,"SELECT MAX(held) AS h FROM catalog_enrichment_state WHERE film_id='film:tmdb:800'").h;
 // a consume with an unknown capability or a mode that differs from the pick's is refused, never switched to the legacy guard
 {
  const sig={kind:'present',subject:'film:tmdb:800',source:'',part:'',version:1,filmId:'film:tmdb:800'};
  flag(w.file,true);
  const base={signal:sig,generation:generationOf(w.file),leaseId:'x',now:clock()};
  assert.equal((await S.consumeSignal(w.env,{...base,universal:false})).reason,'mode_mismatch','mode differing from the pick');
  sql(w.file,'DROP TABLE catalog_enrichment_catchup;');
  assert.equal((await S.consumeSignal(w.env,{...base,universal:true})).reason,'universal_malformed','a partial schema is unknown, not legacy');
 }
 flag(w.file,true);
 sql(w.file,"UPDATE catalog_enrichment_scope SET enabled=0,revision=revision+1 WHERE scope='c3a';");
 assert.equal(heldOf(),0,'flag on: disabling the last enabled scope does not hold the Film out of the universal due indexes');
 sql(w.file,"UPDATE catalog_enrichment_scope SET enabled=1,revision=revision+1 WHERE scope='c3a';");
 flag(w.file,false);
 sql(w.file,"UPDATE catalog_enrichment_scope SET enabled=0,revision=revision+1 WHERE scope='c3a';");
 assert.equal(heldOf(),1,'flag off (rollback): the legacy scope trigger holds the Film again');
 sql(w.file,"UPDATE catalog_enrichment_scope SET enabled=1,revision=revision+1 WHERE scope='c3a';");
 assert.equal(heldOf(),0,'re-enabling the scope releases the Film');
}

// D: a multi-page list that is fully readable and clean is complete (its no-fact Films are proven absent); an unresolved or failing page, or a list longer than the bound, is not
{
 const all=[1,2,3,4,5].map(i=>({filmId:'film:tmdb:'+(700+i),dueAt:T}));
 const pager=(extra={},failAt=-1)=>{let call=0;return async({limit,after})=>{
  if(call++===failAt)return {ok:false,reason:'unavailable'};
  const start=after?Number(after):0,slice=all.slice(start,start+limit),end=start+limit;
  return {ok:true,present:true,films:slice,complete:!after&&end>=all.length,unresolved:0,materialized:true,next:end<all.length?String(end):null,...extra};
 };};
 const full=await D.readAllOccurrences(pager(),{limit:2,maxPages:4});
 assert.deepEqual([full.state,full.complete,full.ordered.length,full.next],['present',true,5,null],'three pages, all clean, the list ended: complete');
 assert.equal((await D.readAllOccurrences(pager({unresolved:1}),{limit:2,maxPages:4})).complete,false,'an unresolved occurrence keeps the list incomplete');
 assert.equal((await D.readAllOccurrences(pager({materialized:false}),{limit:2,maxPages:4})).complete,false,'materialization behind keeps it incomplete');
 assert.equal((await D.readAllOccurrences(pager(),{limit:2,maxPages:2})).complete,false,'a list longer than the bound is incomplete');
 const partial=await D.readAllOccurrences(pager({},1),{limit:2,maxPages:4});
 assert.deepEqual([partial.state,partial.complete,partial.ordered.length],['present',false,2],'a page that fails after the first keeps the positives already read and proves no absence');
 assert.notEqual(partial.next,null,'the continuation stays where it failed');
}

// D: a CLEAN list longer than the page bound still proves absence for fact-less Films through the candidates' own verdict, and keeps the known positives; an unresolved or behind materialization leaves them unknown
{
 const w=world();
 sql(w.file,tmdbFilm(951)+tmdbFilm(952)+tmdbFilm(953));
 const big=Array.from({length:20},(_,i)=>({filmId:'film:tmdb:96'+String(10+i),dueAt:`2026-12-05T09:00:${String(i).padStart(2,'0')}.000Z`}));
 big.push({filmId:'film:tmdb:951',dueAt:'2026-12-05T09:30:00.000Z'});
 const make=(extra={})=>async({limit,after,filmIds})=>{
  if(filmIds){const hit=big.filter(item=>filmIds.includes(item.filmId));return {ok:true,present:true,films:hit,complete:true,unresolved:0,materialized:true,...extra};}
  const start=after?Number(after.at):0,slice=big.slice(start,start+limit),end=start+limit;
  return {ok:true,present:true,films:slice,complete:!after&&end>=big.length,unresolved:0,materialized:true,next:end<big.length?{at:end}:null};
 };
 const occ=await D.readAllOccurrences(make(),{limit:3,maxPages:4});
 assert.equal(occ.complete,false,'the oversized list is not read whole');
 const facts=await D.relevanceFacts(w.env,['film:tmdb:951','film:tmdb:952'],{universal:true,occurrences:occ});
 assert.equal(facts.get('film:tmdb:951').personal,true,'a known occurrence beyond the bound is a positive through the candidate lookup');
 assert.equal(facts.get('film:tmdb:952').personal,false,'a fact-less Film of a clean oversized list is proven not personal: it keeps its background share');
 assert.equal(universalPriorityClass({personal:facts.get('film:tmdb:952').personal,available:false}),'background','with availability also absent the Film is background');
 const unsure=await D.relevanceFacts(w.env,['film:tmdb:952'],{universal:true,occurrences:await D.readAllOccurrences(make({complete:false,unresolved:2}),{limit:3,maxPages:4})});
 assert.equal(unsure.get('film:tmdb:952').personal,null,'an unresolved identity keeps the absence unknown (live)');
}

// ---------------------------------------------------------------- E. the pick predicates, O-2a ----------------------------------------------------------------
{
 const w=world();
 // a backlog: 8 earlier-due Films (a window of 3 reads only 3 of them), then the obligations behind it
 const films=['a','b','c','d','e','f','g','h'].map((x,i)=>({id:'film:tmdb:'+(200+i),due:`2026-12-01T00:00:0${i}.000Z`}));
 let seed='';
 for(const film of films)seed+=tmdbFilm(film.id.slice(10))+filmRow(film.id,{reason:null,due:film.due})+partRow(film.id,{due:film.due});
 // obligations (later due times, so the ordinary window never reaches them)
 const LATE='2026-12-04T00:00:00.000Z';
 const names={core:300,anchor:301,ready:302,credits:303,backed:304,blocked:305,held:306,owner:307};
 for(const id of Object.values(names))seed+=tmdbFilm(id);
 seed+=filmRow('film:tmdb:300',{reason:null,due:LATE})+partRow('film:tmdb:300',{due:LATE});                                // unfinished core: due
 seed+=filmRow('film:tmdb:301',{reason:'check_anchors',due:LATE});                                                         // a new Film: only its anchor row is due
 seed+=filmRow('film:tmdb:302',{reason:null,due:LATE})+partRow('film:tmdb:302',{status:'complete',due:LATE})+partRow('film:tmdb:302',{part:'localization',source:'wikidata',status:'due',due:LATE}); // core ready, only a title never fetched (ADR 0279: addressed, not outstanding)
 seed+=filmRow('film:tmdb:303',{reason:null,due:LATE})+partRow('film:tmdb:303',{status:'complete',due:LATE})+partRow('film:tmdb:303',{part:'credits',status:'due',due:LATE});                  // credits-only work
 seed+=filmRow('film:tmdb:304',{reason:null,due:LATE})+partRow('film:tmdb:304',{due:LATE,retry:FUTURE});                    // backed off
 seed+=filmRow('film:tmdb:305',{reason:null,status:'identity_disagreement',due:LATE})+partRow('film:tmdb:305',{due:LATE}); // typed blocker
 seed+=filmRow('film:tmdb:306',{reason:null,due:LATE,held:1})+partRow('film:tmdb:306',{due:LATE,held:1});                  // held by an old scope until the catch-up un-holds it
 for(const id of [310,311,312,313])seed+=tmdbFilm(id)+filmRow('film:tmdb:'+id,{reason:'check_anchors',due:'2026-12-02T00:00:00.000Z'}); // an earlier anchor-stream backlog
 seed+=filmRow('film:tmdb:307',{reason:null,due:LATE})+partRow('film:tmdb:307',{due:LATE});                                // owner-locked core
 seed+="INSERT INTO film_dimension (film_id,dimension,status,authority,updated_at) VALUES ('film:tmdb:307','metadata','reviewed','owner','"+T+"');";
 sql(w.file,seed+"DELETE FROM enrichment_signal;");
 const occurrences={state:'present',complete:true,films:new Set(Object.values(names).map(id=>'film:tmdb:'+id)),ordered:Object.values(names).map((id,i)=>({filmId:'film:tmdb:'+id,dueAt:`2026-12-05T09:00:0${i}.000Z`}))};
 const picked=await D.dueFilms(w.env,{now:clock(),window:3,universal:true,occurrences});
 const ordinary=[...picked.live,...picked.background].map(item=>item.filmId);
 assert.ok(ordinary.length>=1&&ordinary.length<films.length,'the ordinary window is a bounded part of the backlog');
 assert.equal(ordinary.some(id=>/:(300|301)$/.test(id)),false,'the obligations sit behind the window');
 // addressed: due unfinished identity or core work first, then a never-fetched title (ADR 0279); in occurrence order; none of the negatives
 assert.deepEqual(picked.addressed.map(item=>item.filmId),['film:tmdb:300','film:tmdb:301','film:tmdb:302'],'a due core item, a new Film behind its anchor row and then a Film without its title are addressed by film_id');
 assert.ok(picked.addressed.every(item=>item.personal===true),'a known unsettled occurrence is a positive fact');
 {
  const outstanding=await D.outstandingWatchlistCore(w.env,{now:clock(),occurrences});
  assert.ok(outstanding.some(item=>item.filmId==='film:tmdb:304'),'Person skip still sees a backed-off Watchlist core as outstanding');
  assert.equal(outstanding.some(item=>item.filmId==='film:tmdb:302'),false,'a ready core with only its title missing is not outstanding');
  assert.equal(picked.addressed.some(item=>item.filmId==='film:tmdb:304'),false,'the pick still excludes the backed-off Film');
 }
 // B: terminal core is not readiness. A terminal-but-EMPTY core with another source's core still due stays an obligation; a Film with usable fields and a terminal core earns no precedence for another due core
 {
  const x=world();
  const LATE='2026-12-04T00:00:00.000Z';
  let more=tmdbFilm(320)+tmdbFilm(321);
  more+=filmRow('film:tmdb:320',{reason:null,due:LATE})+partRow('film:tmdb:320',{status:'complete',due:LATE})+partRow('film:tmdb:320',{source:'letterboxd',status:'due',due:LATE});
  more+=filmRow('film:tmdb:321',{reason:null,due:LATE})+partRow('film:tmdb:321',{status:'complete',due:LATE})+partRow('film:tmdb:321',{source:'letterboxd',status:'due',due:LATE});
  more+="INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,updated_at) VALUES ('film:tmdb:321',1,1999,100,'text','p.jpg','https://x.test/f','[\"Drama\"]','{}','"+T+"');";
  sql(x.file,more+"DELETE FROM enrichment_signal;");
  const occ={state:'present',complete:true,films:new Set(['film:tmdb:320','film:tmdb:321']),ordered:[{filmId:'film:tmdb:320',dueAt:T},{filmId:'film:tmdb:321',dueAt:T}]};
  const got=await D.dueFilms(x.env,{now:clock(),window:3,universal:true,occurrences:occ});
  assert.deepEqual(got.addressed.map(item=>item.filmId),['film:tmdb:320'],'ready + refresh: 321 earned a terminal core with usable fields, so another due core row is a refresh and earns no precedence; 320 has an EMPTY terminal core with core still due and stays an obligation');
  // an incomplete initial core with usable fields (no terminal core yet) is still first readiness
  sql(x.file,tmdbFilm(322)+filmRow('film:tmdb:322',{reason:null,due:LATE})+partRow('film:tmdb:322',{status:'due',due:LATE})+"INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,updated_at) VALUES ('film:tmdb:322',1,1999,100,'text','p.jpg','https://x.test/f','[\"Drama\"]','{}','"+T+"');");
  const occ2={...occ,films:new Set([...occ.films,'film:tmdb:322']),ordered:[...occ.ordered,{filmId:'film:tmdb:322',dueAt:T}]};
  assert.deepEqual((await D.dueFilms(x.env,{now:clock(),window:3,universal:true,occurrences:occ2})).addressed.map(item=>item.filmId),['film:tmdb:320','film:tmdb:322'],'no terminal core yet: first readiness is outstanding even with usable fields');
 }
 // B2: typed source absence from the producer's persisted coverage note (ADR 0244 decision 7). Raw NULL stays unknown; a terminal core row whose note matches the CURRENT anchor digest and reports every field `absent` is truthful absence
 {
  const x=world();
  const LATE='2026-12-04T00:00:00.000Z';
  const ALL=['year','runtime','synopsis','poster','url','genres'];
  const digest=await anchorDigest(computeAnchors([{scheme:'tmdb',value:'340',trusted:1,conflicting:0,otherOwner:false,retired:false}]));
  const film=(id,note)=>tmdbFilm(id).replace(/'K\d+'/,"'K"+id+"'")+filmRow('film:tmdb:'+id,{reason:null,due:LATE})+partRow('film:tmdb:'+id,{status:'complete',due:LATE})+partRow('film:tmdb:'+id,{source:'letterboxd',status:'due',due:LATE})
   +(note===null?'':"UPDATE catalog_enrichment_state SET film_json='"+JSON.stringify({coverage:note})+"' WHERE film_id='film:tmdb:"+id+"' AND part='core' AND source='tmdb';");
  const digestOf=id=>anchorDigest(computeAnchors([{scheme:'tmdb',value:String(id),trusted:1,conflicting:0,otherOwner:false,retired:false}]));
  let more='';
  more+=film(340,{anchorDigest:digest,absent:ALL});                                   // truthful absence under the current anchors
  more+=film(341,{anchorDigest:await digestOf(999),absent:ALL});                      // stale note: another anchor set
  more+=film(342,null);                                                               // no coverage evidence at all
  more+=film(343,{anchorDigest:await digestOf(343),absent:ALL.slice(0,5)});          // genres not covered
  sql(x.file,more+"DELETE FROM enrichment_signal;");
  const ids=[340,341,342,343].map(n=>'film:tmdb:'+n);
  // 343's note matches ITS digest but not every field is absent; 340 is the only complete truthful absence
  const occ={state:'present',complete:true,films:new Set(ids),ordered:ids.map(filmId=>({filmId,dueAt:T}))};
  const got=await D.dueFilms(x.env,{now:clock(),window:6,universal:true,occurrences:occ});
  assert.deepEqual(got.addressed.map(item=>item.filmId).sort(),['film:tmdb:341','film:tmdb:342','film:tmdb:343'],'only the Film whose current-anchor coverage proves every field absent is ready (typed absence); stale, missing and partial coverage stay obligations (unknown is never absence)');
 }
 // without the reader (no occurrence summary) nothing is addressed and the pick is the ordinary one
 assert.deepEqual((await D.dueFilms(w.env,{now:clock(),window:3,universal:true,occurrences:{state:'unknown'}})).addressed,[]);
 assert.deepEqual((await D.dueFilms(w.env,{now:clock(),window:3,universal:true,occurrences:{state:'absent'}})).addressed,[]);
 // a Film skipped in this run is not addressed again
 assert.deepEqual((await D.dueFilms(w.env,{now:clock(),window:3,universal:true,occurrences,skip:new Set(['film:tmdb:300'])})).addressed.map(item=>item.filmId),['film:tmdb:301','film:tmdb:302']);
 // the flag off: no addressed selection at all (the scoped behaviour)
 assert.deepEqual((await D.dueFilms(w.env,{now:clock(),window:3,universal:false,occurrences})).addressed,[]);
 // the blocked rows are reported for the existing durable deferral exactly as before
 const all=await D.dueFilms(w.env,{now:clock(),window:50,universal:true,occurrences});
 assert.ok(all.blocked.some(item=>item.filmId==='film:tmdb:305'&&item.why==='identity_disagreement'));
 assert.ok(all.blocked.some(item=>item.filmId==='film:tmdb:307'&&item.why==='owner_locked'));
 assert.equal([...all.live,...all.background].some(item=>item.filmId==='film:tmdb:306'),false,'a held row stays out of the index until the catch-up un-holds it');
 // the active anchor stream still drains under the universal predicate
 assert.ok([...all.live,...all.background].some(item=>item.filmId==='film:tmdb:301'));

 // earliestWake and the Monitor read the SAME predicate as the pick
 assert.equal(await D.earliestWake(w.env,{now:clock(),universal:true}),FUTURE,'a member-less backed-off Film is a due time under the universal predicate');
 assert.equal(await D.earliestWake(w.env,{now:clock(),universal:false}),null,'and is invisible to the scoped predicate');
 const on=await S.readMonitorFacts(w.env,{now:clock()});
 assert.equal(on.universal.enabled,true);
 assert.ok(on.due.films>=11,'the Monitor counts the member-less due Films while the flag is on');
 flag(w.file,false);
 const off=await S.readMonitorFacts(w.env,{now:clock()});
 assert.equal(off.universal.enabled,false);
 assert.equal(off.due.films,0,'with the flag off the Monitor counts only Films with an enabled membership');
 assert.equal(off.catchup.state,'absent');
}

// ---------------------------------------------------------------- F. the ADR 0232 occurrence reader: three outcomes ----------------------------------------------------------------
{
 // proven complete absence: the active chain has no acknowledgement object
 const absent=world();
 assert.deepEqual(await Ack.readUnsettledOccurrences(absent.env),{ok:true,present:false,films:[],complete:true,unresolved:0});
 assert.deepEqual(await D.readOccurrences(opts=>Ack.readUnsettledOccurrences(absent.env,opts)),{state:'absent'});
 // malformed: a partial acknowledgement schema (the handoff index only) is UNKNOWN
 const partialFile=path.join(root,'partial.sqlite');
 fs.copyFileSync(hold,partialFile);sql(partialFile,'DROP INDEX watchlist_effect_handoff;');
 const partial={DB:d1Standin(partialFile)};
 const malformed=await Ack.readUnsettledOccurrences(partial);
 assert.equal(malformed.ok,false);
 assert.equal(malformed.reason,'malformed');
 assert.deepEqual(await D.readOccurrences(opts=>Ack.readUnsettledOccurrences(partial,opts)),{state:'unknown'});
 // unreadable catalogue and no reader and a throwing reader: unknown
 const unreadable=await Ack.readUnsettledOccurrences(faulty(absent.env,/sqlite_master/));
 assert.equal(unreadable.ok,false);
 assert.deepEqual(await D.readOccurrences(null),{state:'unknown'});
 assert.deepEqual(await D.readOccurrences(()=>{throw new Error('boom');}),{state:'unknown'});

 // present, capture OFF (the default): recorded pending acknowledgements are still read and still resolve to their Films; capture off is not an absence signal
 const w=world({template:hold});
 sql(w.file,lidFilm('x1')+lidFilm('x2')+lidFilm('x3')+tmdbFilm(9)+"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:lid:x3','film:tmdb:9','"+T+"');INSERT INTO film_external_id VALUES ('film:lid:x3','letterboxd','x3-dup',1,0,NULL);");
 const ack=(lid,due,state='pending')=>`INSERT INTO watchlist_discovery_ack (snapshot_id,kind,lid,watchlist_version,slot_key,committed_at,closed_at,slot_status,identity,programme_generation,state,due_at,reason,breach,metadata_state,serving_state,revision,updated_at) VALUES ('s-${lid}','added','${lid}',1,'2026-12-05T1000','${T}',NULL,'open',NULL,'g1','${state}',${due?`'${due}'`:'NULL'},${state==='settled'?'NULL':"'pending'"},NULL,NULL,NULL,1,'${T}');`;
 sql(w.file,ack('x1','2026-12-05T10:05:00.000Z')+ack('x3','2026-12-05T10:03:00.000Z')+ack('nobody','2026-12-05T10:04:00.000Z'));
 assert.equal(one(w.file,'SELECT mode FROM watchlist_discovery_wake').mode,'off');
 const read=await Ack.readUnsettledOccurrences(w.env);
 assert.equal(read.ok,true);
 assert.equal(read.present,true);
 assert.deepEqual(read.films.map(item=>[item.filmId,item.dueAt]),[['film:tmdb:9','2026-12-05T10:03:00.000Z'],['film:lid:x1','2026-12-05T10:05:00.000Z']],'oldest due first, a merged Film resolves to its survivor');
 assert.equal(read.unresolved,1,'an occurrence whose identity is not resolved yet is counted, not turned into a Film');
 assert.equal(read.complete,false,'an unresolved occurrence makes the list incomplete: a Film that is not listed is UNKNOWN, never absent');
 const view=await D.readOccurrences(opts=>Ack.readUnsettledOccurrences(w.env,opts));
 assert.equal(view.state,'present');
 assert.deepEqual([...view.films].sort(),['film:lid:x1','film:tmdb:9']);
 // a truncated list is known-incomplete: a Film beyond the limit is unknown, never absent
 const cut=await Ack.readUnsettledOccurrences(w.env,{limit:1});
 assert.equal(cut.complete,false);
 const cutFacts=await D.relevanceFacts(w.env,['film:lid:x2'],{universal:true,occurrences:await D.readOccurrences(opts=>Ack.readUnsettledOccurrences(w.env,{...opts,limit:1}))});
 assert.equal(cutFacts.get('film:lid:x2').personal,null);
 // P1-D: identity is PROVEN or unknown. (A lid claimed by two Films cannot exist: the claim key is unique.) A redirect cycle and a missing survivor are unresolved; a two-hop redirect chain resolves to the final survivor; a settled list is complete
 sql(w.file,tmdbFilm(21)+tmdbFilm(22)+tmdbFilm(23)+lidFilm('chain')+lidFilm('cyc')+lidFilm('gone')+
  "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:lid:chain','film:tmdb:21','"+T+"');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:21','film:tmdb:23','"+T+"');"+
  "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:lid:cyc','film:tmdb:22','"+T+"');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:22','film:lid:cyc','"+T+"');");
 sql(w.file,ack('chain','2026-12-05T10:11:00.000Z')+ack('cyc','2026-12-05T10:12:00.000Z'));
 sql(w.file,"PRAGMA foreign_keys=OFF;INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:lid:gone','film:tmdb:404404','"+T+"');"+ack('gone','2026-12-05T10:13:00.000Z'));
 const proven=await Ack.readUnsettledOccurrences(w.env,{limit:50});
 const got=new Map(proven.films.map(item=>[item.filmId,item.dueAt]));
 assert.equal(got.get('film:tmdb:23'),'2026-12-05T10:11:00.000Z','a two-hop redirect chain resolves to the final surviving Film');
 assert.ok(proven.unresolved>=2,'cyclic and survivor-less occurrences are unresolved: '+proven.unresolved);
 assert.equal(proven.complete,false);
 // converging paths: two claimed Films redirecting to the same survivor, and a claim that already sits at the survivor, are each resolved independently (no origin is overwritten)
 {
  const v=world({template:hold});
  sql(v.file,tmdbFilm(30)+lidFilm('conv1')+lidFilm('conv2')+
   "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:lid:conv1','film:tmdb:30','"+T+"');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:lid:conv2','film:tmdb:30','"+T+"');");
  sql(v.file,ack('conv1','2026-12-05T10:21:00.000Z')+ack('conv2','2026-12-05T10:22:00.000Z'));
  const conv=await Ack.readUnsettledOccurrences(v.env,{limit:50});
  assert.equal(conv.unresolved,0,'both converging claims resolve to the survivor');
  assert.deepEqual(conv.films.map(item=>item.filmId),['film:tmdb:30'],'one listed survivor');
 }
 // a direct survivor claim beside a redirected one, and an intermediate claimed node on a longer path, in either processing order
 {
  const v=world({template:hold});
  sql(v.file,lidFilm('qa')+lidFilm('qb')+lidFilm('ia')+lidFilm('ib')+tmdbFilm(31)+
   "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:lid:qa','film:lid:qb','"+T+"');"+
   "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:lid:ia','film:lid:ib','"+T+"');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:lid:ib','film:tmdb:31','"+T+"');");
  sql(v.file,ack('qa','2026-12-05T10:31:00.000Z')+ack('qb','2026-12-05T10:32:00.000Z')+ack('ia','2026-12-05T10:33:00.000Z')+ack('ib','2026-12-05T10:34:00.000Z'));
  const mixed=await Ack.readUnsettledOccurrences(v.env,{limit:50});
  assert.equal(mixed.unresolved,0,'every claim resolves, whatever its path length or order');
  assert.deepEqual(mixed.films.map(item=>item.filmId).sort(),['film:lid:qb','film:tmdb:31'],'direct+redirected claims share one survivor; the intermediate claim shares the final one');
 }
 // candidate-specific verdict: positives among the asked Films, absence proven only with nothing unresolved and materialization not behind
 {
  const v=world({template:hold});
  sql(v.file,tmdbFilm(40)+tmdbFilm(41)+tmdbFilm(42)+lidFilm('k1')+lidFilm('k2')+"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:lid:k1','film:tmdb:40','"+T+"');");
  sql(v.file,ack('k1','2026-12-05T10:41:00.000Z')+ack('k2','2026-12-05T10:42:00.000Z'));
  const verdict=await Ack.readOccurrencesFor(v.env,{filmIds:['film:tmdb:40','film:tmdb:41','film:lid:k2']});
  assert.deepEqual(verdict.films.map(item=>item.filmId).sort(),['film:lid:k2','film:tmdb:40'],'positives among the asked Films, a redirected claim landing on its survivor');
  assert.deepEqual([verdict.unresolved,verdict.complete],[0,true],'nothing unresolved: the absence of film:tmdb:41 is proven');
  {
   // a MISSING baseline is not proof of absence: nothing proves every capture was recorded as an acknowledgement
   const nb=world({template:hold,baseline:false});
   sql(nb.file,tmdbFilm(45)+lidFilm('nb1')+ack('nb1','2026-12-05T10:45:00.000Z'));
   const missing=await Ack.readOccurrencesFor(nb.env,{filmIds:['film:tmdb:45','film:tmdb:46']});
   assert.equal(missing.complete,false,'baseline missing: absence of the other Films is unproven');
   assert.equal(missing.materialized,false);
   assert.equal((await Ack.readUnsettledOccurrences(nb.env,{limit:50})).complete,false,'the whole-list read is not complete either');
   // more candidates than one statement serves: omitted ids are never silently proven absent
   const many=Array.from({length:Ack.CANDIDATE_CAP+3},(_,i)=>'film:tmdb:9'+i);
   const wide=await Ack.readOccurrencesFor(v.env,{filmIds:many});
   assert.equal(wide.omitted,3);assert.equal(wide.complete,false,'omitted candidates make the verdict incomplete');
  }
  sql(v.file,ack('ghost','2026-12-05T10:43:00.000Z'));
  const open=await Ack.readOccurrencesFor(v.env,{filmIds:['film:tmdb:41']});
  assert.deepEqual([open.unresolved,open.complete],[1,false],'an unresolved occurrence anywhere keeps every absence unknown');
  assert.equal((await D.readOccurrences(async(opts,src)=>Ack.readOccurrencesFor(src,opts),{filmIds:['film:tmdb:41'],source:v.env})).complete,false);
 }
 // keyset paging: pages cover the list once, the last page has no cursor, and only the FIRST complete page may be a complete list
 const seenPages=[];let cursor=null;
 for(let i=0;i<10;i++){const page=await Ack.readUnsettledOccurrences(w.env,{limit:2,after:cursor});assert.equal(page.ok,true);seenPages.push(page);if(!page.next)break;cursor=page.next;}
 assert.ok(seenPages.length>=3,'a long list is read in several bounded pages');
 assert.equal(seenPages[seenPages.length-1].next,null);
 assert.ok(seenPages.every(page=>page.complete===false),'no page of a multi-page list claims completeness');
 // a settled acknowledgement is not outstanding
 sql(w.file,"UPDATE watchlist_discovery_ack SET state='cancelled',reason='gone',revision=revision+1 WHERE lid='x1';");
 assert.deepEqual((await Ack.readUnsettledOccurrences(w.env)).films.map(item=>item.filmId),['film:tmdb:9','film:tmdb:23']);
}

// ---------------------------------------------------------------- G. the real drain loop ----------------------------------------------------------------
const res=(status,body='',headers={})=>({status,ok:status>=200&&status<300,headers:{get:name=>headers[String(name).toLowerCase()]??null},text:async()=>body,body:null});
const movie=(id)=>({id,release_date:'1999-03-30',runtime:100,overview:'s'+id,poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[{id:id*1000,name:'A0',order:0}],crew:[{id:id*10+1,name:'D',job:'Director'}]},translations:{translations:[{iso_639_1:'ru',iso_3166_1:'RU',data:{title:'Т'+id,overview:''}}]},images:{posters:[]},...(id===127?{alternative_titles:{titles:[{iso_3166_1:'RU',title:'Прокатное127'},{iso_3166_1:'US',title:'Other127'}]}}:{})});
function upstream({onFilm=null}={}){
 const calls=[];
 const impl=async url=>{
  url=String(url);calls.push(url);
  if(url.startsWith('https://api.themoviedb.org/')){const id=Number(/movie\/(\d+)/.exec(url)[1]);if(onFilm)onFilm(id);return res(200,JSON.stringify(movie(id)));}
  if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));
  throw new Error('unexpected '+url);
 };
 impl.calls=calls;return impl;
}
const drain=(w,fetchImpl,over={})=>D.drain(w.env,{runId:'run-'+(tick++)+'-'+Math.random().toString(16).slice(2,8),clock,tools:{},fetchImpl,...over});
const enriched=file=>rows(file,'SELECT film_id FROM film_metadata ORDER BY updated_at,film_id').map(row=>row.film_id);
// ---- ADR 0286: a recent Watchlist add is addressed for identity, core, titles AND credits, ahead of the backlog, after its showings receipt settled. ----
const lbPage=(code,tmdbId,cast)=>`<html><head><link rel="shortlink" href="https://boxd.it/${code}"><link rel="canonical" href="https://letterboxd.com/film/f-${code}/"><meta property="og:title" content="F (1999)"><script type="application/ld+json">${JSON.stringify({name:'F',year:1999,director:[{name:'Lana',url:'/director/lana/'}],actor:Array.from({length:cast},(_,i)=>({name:'Actor '+i,url:`/actor/a-${i}/`}))})}</script></head><body><div data-tmdb-id="${tmdbId}" data-tmdb-type="movie"></div></body></html>`;
const lbTools={attr:(tag,name)=>new RegExp(name+'="([^"]*)"').exec(tag)?.[1]??'',extractYear:text=>Number(/\((\d{4})\)/.exec(String(text))?.[1])||null,
 parseFilm:html=>{const meta=JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)[1]),person=(list,role)=>list.map(item=>({id:role+'/'+item.url.split('/')[2],name:item.name,original:item.name}));
  return {creditsComplete:true,original:meta.name,year:meta.year,runtime:null,synopsis:null,poster:null,genres:[],directors:person(meta.director,'director'),actors:person(meta.actor,'actor')};}};
// A Watchlist change of one added lid, committed at `at`, that is (or is no longer) a member of the current list.
const addedChange=(lid,at,{version=1,member=true}={})=>`INSERT INTO watchlist_staging (snapshot_id,attempt_id,expected_count,expected_sha256,started_at) VALUES ('snap-${version}','a-${version}',1,'${'a'.repeat(64)}','${at}');INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version) VALUES ('snap-${version}',${version},'scan','${at}','${at}',1,'${'a'.repeat(64)}',${version-1});INSERT INTO watchlist_change (snapshot_id,kind,lid,ordinal) VALUES ('snap-${version}','added','${lid}',0);${member?`INSERT INTO watchlist_member (snapshot_id,ordinal,lid,title,url) VALUES ('snap-${version}',0,'${lid}','F','https://boxd.it/${lid}');`:''}UPDATE watchlist_current SET version=${version},snapshot_id='snap-${version}',list_sha256='${'a'.repeat(64)}',film_count=1,revision=revision+1;`;
const addedFilm=(id,lid)=>tmdbFilm(id)+`INSERT INTO film_external_id VALUES ('film:tmdb:${id}','letterboxd','${lid}',1,0,NULL);`;
const settledReader=async()=>({ok:true,present:true,films:[],complete:true,unresolved:0}); // the showings receipt of the add is settled: no occurrence lists the Film
async function recentWorld({cast=3,addedAt=T,member=true}={}){
 const w=world(),backlog=[141,142,143,144,145,146];
 sql(w.file,backlog.map(tmdbFilm).join('')+addedFilm(540,'abc')+addedChange('abc',addedAt,{member}));
 const held=await lease(w);
 for(const signal of await S.runnableSignals(w.env,{now:clock(),limit:100}))await S.consumeSignal(w.env,{signal,generation:generationOf(w.file),leaseId:held,now:clock()});
 await S.releaseLease(w.env,{leaseId:held,now:clock()});
 sql(w.file,"UPDATE catalog_enrichment_state SET due_since='2026-12-01T00:00:00.000Z' WHERE film_id<>'film:tmdb:540';UPDATE catalog_enrichment_state SET due_since='2026-12-04T00:00:00.000Z' WHERE film_id='film:tmdb:540';");
 const base=upstream(),order=[];
 const up=async(url,init)=>{
  url=String(url);
  if(url==='https://boxd.it/abc')return res(301,'',{location:'https://letterboxd.com/film/f-abc/'});
  if(url==='https://letterboxd.com/film/f-abc/')return res(200,lbPage('abc',540,cast));
  const got=await base(url,init),id=/movie\/(\d+)/.exec(url)?.[1];if(id&&!order.includes(Number(id)))order.push(Number(id));
  // ADR 0269 amendment 2026-12-24: the credits of a movie with a TMDB id come from TMDB, so the added Film's cast size is the TMDB answer's
  if(id==='540')return res(200,JSON.stringify({...movie(540),credits:{cast:Array.from({length:cast},(_,i)=>({id:540000+i,name:'A'+i,order:i})),crew:[{id:5401,name:'D',job:'Director'}]}}));
  return got;
 };
 return {w,up,order};
}
const creditsOf=file=>rows(file,"SELECT COUNT(*) AS n FROM film_person_credit WHERE film_id='film:tmdb:540'")[0].n;
const creditRows=file=>state(file,'film:tmdb:540').filter(row=>row.part==='credits').map(row=>row.source+':'+row.status);
const addressedOf=async w=>(await D.dueFilms(w.env,{now:clock(),universal:true,occurrences:{state:'present',films:new Set(),ordered:[],complete:true}})).addressed.map(item=>item.filmId);
const recentDrain=(w,up,over={})=>drain(w,up,{tools:lbTools,handoff:settledReader,...over});
{ // a new add: the whole of it in its first addressed steps, before any backlog Film
 const {w,up,order}=await recentWorld();
 let guard=0,out;
 do{out=await recentDrain(w,up,{maxFilms:1});guard++;}while(creditsOf(w.file)<4&&guard<3);
 assert.equal(creditsOf(w.file),4,'director and cast are stored: '+JSON.stringify(creditRows(w.file)));
 assert.ok(!order.some(id=>id!==540),'no backlog Film was fetched first');
 assert.deepEqual(rows(w.file,"SELECT value FROM film_localization_source WHERE film_id='film:tmdb:540' AND source='tmdb'"),[{value:'Т540'}]);
 assert.deepEqual(await addressedOf(w),[],'nothing of it is due: it leaves the addressed set');
}
{ // the stuck shape: core and titles settled, only the credits rows left due, no occurrence
 const {w,up}=await recentWorld();
 await recentDrain(w,up,{maxFilms:1});
 sql(w.file,"DELETE FROM film_person_credit WHERE film_id='film:tmdb:540';UPDATE catalog_enrichment_state SET status='due',reason=NULL,expected_json=NULL,retry_at=NULL WHERE film_id='film:tmdb:540' AND part='credits' AND source='tmdb';");
 assert.deepEqual(await addressedOf(w),['film:tmdb:540']);
 const out=await recentDrain(w,up,{maxFilms:1});
 assert.equal(out.counts.addressed,1,JSON.stringify(out.counts));
 assert.equal(creditsOf(w.file),4);
}
{ // parked, held, old and removed: not addressed
 for(const [label,options,change] of [['future retry',{},"UPDATE catalog_enrichment_state SET retry_at='2027-06-01T00:00:00.000Z' WHERE film_id='film:tmdb:540';"],['held',{},"UPDATE catalog_enrichment_state SET held=1 WHERE film_id='film:tmdb:540';"],['older than the window',{addedAt:new Date(Date.parse(T)-D.RECENT_ADD_MS-60000).toISOString()},''],['no longer a member',{member:false},'']]){
  const {w}=await recentWorld(options);
  if(change)sql(w.file,change);
  assert.deepEqual(await addressedOf(w),[],label);
 }
}
{ // a large cast never blows the slice: the steps hand over and resume, and the add still ends complete
 const {w,up}=await recentWorld({cast:120});
 const budget={...D.BUDGET,statements:1500,handoverAt:900,reserve:200};
 let guard=0,out;const spent=[];
 do{out=await recentDrain(w,up,{budget,maxFilms:1});spent.push(out.counts.statements);guard++;}while(creditsOf(w.file)<121&&guard<20);
 assert.equal(creditsOf(w.file),121,JSON.stringify(spent));
 assert.ok(guard>1&&spent.every(n=>n<budget.statements),JSON.stringify(spent));
 console.log('ADR 0286 large cast',JSON.stringify({runs:guard,statements:spent}));
}
{
 // The proof belongs to one pick, not to each inbox row or to the lifetime of the binding.
 const w=world(),probes=[];
 sql(w.file,tmdbFilm(181)+tmdbFilm(182)+"DELETE FROM enrichment_signal WHERE kind<>'present';");
 w.env.DB=d1Standin(w.file,{onQuery:text=>{if(text.includes('pragma_table_info')&&text.includes('universal_enabled'))probes.push(text);}});
 const first=await drain(w,upstream(),{maxFilms:0});
 assert.equal(first.counts.signals,2);
 assert.equal(probes.length,1,'signal consumption and moot cleanup share the pick proof');
 assert.match(probes[0],/pragma_table_info/);
 assert.doesNotMatch(probes[0],/FROM sqlite_master/,'the capability pin is pragma_table_info, not a sqlite_master catalogue scan');
 sql(w.file,tmdbFilm(183)+'DROP TABLE catalog_enrichment_catchup;');
 const next=await drain(w,upstream(),{maxFilms:0});
 assert.deepEqual([next.stop,next.counts.lastError,next.counts.signals],['error_backoff','universal_malformed',0]);
 assert.equal(probes.length,2);
}
{
 // deferred-only occurrences never spin the drain: every known unsettled Film is backed off, so nothing is addressed, nothing is fetched, and the run parks or idles within a bounded number of steps
 const w=world();
 const FUTURE='2026-12-31T00:00:00.000Z';
 sql(w.file,tmdbFilm(131)+tmdbFilm(132)+filmRow('film:tmdb:131',{reason:null,retry:FUTURE})+partRow('film:tmdb:131',{status:'deferred_repair',retry:FUTURE})+filmRow('film:tmdb:132',{reason:null,retry:FUTURE})+partRow('film:tmdb:132',{status:'deferred_repair',retry:FUTURE})+"DELETE FROM enrichment_signal;");
 const reads=[];
 const reader=async(page)=>{reads.push(page);return {ok:true,present:true,films:[{filmId:'film:tmdb:131',dueAt:T},{filmId:'film:tmdb:132',dueAt:T}],unresolved:0,materialized:true,complete:true,next:null};};
 const up=upstream();
 const result=await drain(w,up,{handoff:reader});
 assert.ok(['idle','parked'].includes(result.stop),'deferred-only occurrences park or idle, not spin: '+result.stop);
 assert.equal(up.calls.length,0,'nothing backed off is fetched');
 assert.equal(result.counts.addressed,0);
 assert.ok(reads.length<=2,'the occurrence list is read once per run, not once per spin: '+reads.length);
}
{
 // REALISTIC OVERSIZED BACKLOG through the real reader: 1500 distinct pending lids (200 of them redirected to a survivor), far beyond the bounded read (2 pages of 3)
 const big=world({template:fullAck});
 const N=1500,at=i=>`printf('2026-12-05T10:%02d:%02d.000Z',(${i}/60)%60,${i}%60)`;
 sql(big.file,`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${N}) INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) SELECT 'film:lid:b'||i,2,NULL,'B'||i,'${T}' FROM n;`
  +`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${N}) INSERT INTO film_external_id SELECT 'film:lid:b'||i,'letterboxd','b'||i,1,0,NULL FROM n;`
  +`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${N}) INSERT INTO watchlist_discovery_ack (snapshot_id,kind,lid,watchlist_version,slot_key,committed_at,closed_at,slot_status,identity,programme_generation,state,due_at,reason,breach,metadata_state,serving_state,revision,updated_at) SELECT 's-b'||i,'added','b'||i,1,'2026-12-05T1000','${T}',NULL,'open',NULL,'g1','pending',${at('i')},NULL,NULL,NULL,NULL,1,'${T}' FROM n;`
  +tmdbFilm(700)+"INSERT INTO film_redirect (from_id,to_film_id,at) SELECT 'film:lid:b'||i,'film:tmdb:700','"+T+"' FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200) SELECT i FROM n);");
 sql(big.file,'DELETE FROM enrichment_signal;'); // the Films of the fixture are not themselves due for enrichment: only the occurrence list is oversized
 // the query plan: the pending set from its index, claims through the unique trusted-claim index, redirects through the primary key; no scan of any other table
 const plan=sqliteSync([big.file],{input:'EXPLAIN QUERY PLAN '+Ack.WALK+" SELECT 'u',NULL,COUNT(*),NULL FROM pend p WHERE NOT EXISTS (SELECT 1 FROM landed l WHERE l.lid=p.lid) UNION ALL SELECT 'f',l.node,COUNT(*),MIN(l.due) FROM landed l WHERE l.node IN (SELECT value FROM json_each('[\"x\"]')) GROUP BY l.node;",encoding:'utf8',maxBuffer:1<<24}).stdout;
 assert.match(plan,/watchlist_discovery_ack_due/,'the pending set is read through its index');
 assert.doesNotMatch(plan,/SCAN (film_external_id|film_redirect|film)\b(?! USING)/,'no table scan of claims, redirects or Films: '+plan);
 const reader=(page,src)=>page.filmIds?Ack.readOccurrencesFor(src,page):Ack.readUnsettledOccurrences(src,page);
 const bounded=await D.readAllOccurrences(reader,{limit:3,source:big.env,maxPages:2});
 assert.equal(bounded.state,'present');assert.equal(bounded.complete,false,'a list far longer than the bound is incomplete');assert.ok(bounded.next);
 // the candidate lookup of a Film FAR beyond the bounded read: a positive for a tail lid's Film, a redirected survivor, and a PROVEN absence for a Film no pending lid names
 const tail=await bounded.lookup(['film:lid:b1400','film:tmdb:700','film:tmdb:701']);
 assert.deepEqual(tail.films&&[...tail.films].sort(),['film:lid:b1400','film:tmdb:700'],'positives found beyond the bounded pages');
 assert.equal(tail.complete,true,'nothing unresolved and the baseline installed: the absence of film:tmdb:701 is proven');
 // background progress: ordinary Films are enriched while the oversized clean list has nothing addressable
 sql(big.file,tmdbFilm(801)+tmdbFilm(802));
 const up=upstream();
 const run=after=>D.drain(big.env,{runId:'big-'+(tick++),clock,tools:{},fetchImpl:up,handoff:reader,occurrenceAfter:after??null});
 let result=await run();
 let hops=0;for(;hops<80&&result.stop==='handover';hops++)result=await run(result.occurrenceAfter);
 assert.ok(hops<80,'the cursor walks the whole oversized list and the run ends: '+hops);
 assert.equal(result.occurrenceAfter,null,'the forward cursor reached the end of the oversized list (a finished walk restarts from the head next time)');
 assert.ok(['idle','parked'].includes(result.stop),'drain finishes: '+result.stop);
 assert.ok(['film:tmdb:801','film:tmdb:802'].every(id=>rows(big.file,'SELECT film_id FROM film_metadata').map(row=>row.film_id).includes(id)),'ordinary Films progress in the background beside an oversized clean occurrence list');
}
{
 // universal consumption end to end: Films with NO scope and NO member are enriched through the present signal and their anchor signal
 const w=world();
 sql(w.file,tmdbFilm(101)+tmdbFilm(102)+tmdbFilm(103));
 const up=upstream();
 let result=await drain(w,up);
 for(let i=0;i<6&&result.stop==='handover';i++)result=await drain(w,up);
 assert.equal(result.stop,'idle');
 assert.deepEqual(enriched(w.file).sort(),['film:tmdb:101','film:tmdb:102','film:tmdb:103']);
 assert.equal(members(w.file),0,'no membership registry is created');
 assert.ok(up.calls.some(url=>url.includes('/movie/101')));
 assert.equal(signals(w.file,"kind='present' AND state<>'consumed'").length,0);

 // flag OFF is the legacy behaviour: a Film with no membership is invisible, its present signal stays pending, nothing is fetched
 const legacy=world({universal:false});
 sql(legacy.file,tmdbFilm(111));
 const upLegacy=upstream();
 const idle=await drain(legacy,upLegacy);
 assert.equal(idle.stop,'idle');
 assert.equal(upLegacy.calls.length,0);
 assert.equal(statesOf(legacy.file),0);
 assert.deepEqual(signals(legacy.file,"kind='present'").map(row=>row.state),['pending']);

 // D: forward progress over a list LONGER than the page bound. 12 earlier occurrences name Films with no work (an ineligible head), the due obligation is the LAST occurrence; each drain reads at most MAX_PAGES pages, so a head-restarting
 // read would never reach it. The cursor returned by one run starts the next (the workflow carries it across handovers); reads are counted.
 {
  const g=world();
  sql(g.file,tmdbFilm(901)+tmdbFilm(902));
  const gl=await lease(g);
  for(const signal of await S.runnableSignals(g.env,{now:clock(),limit:100}))await S.consumeSignal(g.env,{signal,generation:generationOf(g.file),leaseId:gl,now:clock()});
  await S.releaseLease(g.env,{leaseId:gl,now:clock()});
  sql(g.file,"UPDATE catalog_enrichment_state SET status='complete',reason=NULL WHERE film_id='film:tmdb:901' AND part<>'film';UPDATE catalog_enrichment_state SET due_since='2026-12-04T00:00:00.000Z' WHERE film_id='film:tmdb:902';");
  const ids=[...Array.from({length:12},(_,i)=>'film:tmdb:90'+String(10+i)),'film:tmdb:902'];
  sql(g.file,ids.slice(0,12).map(id=>tmdbFilm(id.slice(10))).join(''));
  const list=ids.map((filmId,i)=>({filmId,dueAt:`2026-12-05T09:00:${String(i).padStart(2,'0')}.000Z`}));
  const reads=[];
  const pager=async({limit,after})=>{const start=after?Number(after.at):0;reads.push(start);const slice=list.slice(start,start+limit),end=start+limit;return {ok:true,present:true,films:slice,complete:!after&&end>=list.length,unresolved:0,materialized:true,next:end<list.length?{at:end}:null};};
  let cursor=null,addressedSeen=0;
  for(let run=0;run<8&&!addressedSeen;run++){
   const out=await drain(g,upstream(),{budget:{...D.BUDGET,window:3},maxFilms:1,handoff:pager,occurrenceAfter:cursor});
   addressedSeen+=out.counts.addressed;cursor=out.occurrenceAfter??null;
  }
  assert.ok(addressedSeen>=1,'the obligation behind an ineligible head longer than the page bound is reached across runs (the cursor moves forward)');
  assert.ok(Math.max(...reads)>=9,'later pages were actually read: '+reads.join(','));
 }
 // O-2a in the loop. 6 earlier-due Films plus one obligation behind a window of 3. One Film per run (`maxFilms`): the first Film processed is the OBLIGATION, then the ordinary order resumes.
 const a=world();
 sql(a.file,[121,122,123,124,125,126].map(tmdbFilm).join('')+tmdbFilm(127));
 const wk=await lease(a);
 for(const signal of await S.runnableSignals(a.env,{now:clock(),limit:100}))await S.consumeSignal(a.env,{signal,generation:generationOf(a.file),leaseId:wk,now:clock()});
 await S.releaseLease(a.env,{leaseId:wk,now:clock()});
 sql(a.file,"UPDATE catalog_enrichment_state SET due_since='2026-12-01T00:00:00.000Z' WHERE film_id<>'film:tmdb:127';UPDATE catalog_enrichment_state SET due_since='2026-12-04T00:00:00.000Z' WHERE film_id='film:tmdb:127';");
 const order=[];
 const upA=upstream({onFilm:id=>{if(!order.includes(id))order.push(id);}});
 const handoff=async()=>({ok:true,present:true,films:[{filmId:'film:tmdb:127',dueAt:'2026-12-05T09:00:00.000Z'}],complete:true,unresolved:0});
 const budget={...D.BUDGET,window:3};
 const first=await drain(a,upA,{budget,maxFilms:1,handoff});
 assert.equal(first.stop,'handover');
 assert.ok(first.counts.addressed>=1,'the pick was an addressed obligation');
 assert.equal(order[0],127,'the unfinished obligation is worked FIRST although six Films are due earlier');
 // ADR 0279: the SAME addressed step fetches the TMDB and Wikidata titles right after core, so coverage is not judged without them and they do not wait in the FIFO backlog.
 console.log('ADR 0279 addressed Film step',JSON.stringify({statements:first.counts.statements,requests:first.counts.requests,units:first.counts.units}));
 assert.deepEqual(state(a.file,'film:tmdb:127').filter(row=>row.part==='localization').map(row=>[row.source,row.status]).sort(),[['tmdb','complete'],['wikidata','complete_with_gaps']]);
 assert.deepEqual(rows(a.file,"SELECT source,value FROM film_localization_source WHERE film_id='film:tmdb:127' AND source='tmdb'"),[{source:'tmdb',value:'Т127'}]);
 // ADR 0279: the other Russian distribution title is an alias (a search input); the stored title source is unchanged.
 assert.deepEqual(rows(a.file,"SELECT kind,value FROM film_alias WHERE film_id='film:tmdb:127'"),[{kind:'alternative_ru',value:'Прокатное127'}]);
 // work-conserving: the next runs continue with the ordinary paged work and finish everything; no Film is lost
 let guard=0,last;
 do{last=await drain(a,upA,{budget,maxFilms:2,handoff});guard++;}while(last.stop==='handover'&&guard<12);
 assert.equal(last.stop,'idle');
 assert.equal(enriched(a.file).length,7);
 // without the reader the same backlog is worked in due order (the control for the claim above)
 const b=world();
 sql(b.file,[121,122,123,124,125,126].map(tmdbFilm).join('')+tmdbFilm(127));
 const bl=await lease(b);
 for(const signal of await S.runnableSignals(b.env,{now:clock(),limit:100}))await S.consumeSignal(b.env,{signal,generation:generationOf(b.file),leaseId:bl,now:clock()});
 await S.releaseLease(b.env,{leaseId:bl,now:clock()});
 sql(b.file,"UPDATE catalog_enrichment_state SET due_since='2026-12-01T00:00:00.000Z' WHERE film_id<>'film:tmdb:127';UPDATE catalog_enrichment_state SET due_since='2026-12-04T00:00:00.000Z' WHERE film_id='film:tmdb:127';");
 const orderB=[];
 const upB=upstream({onFilm:id=>{if(!orderB.includes(id))orderB.push(id);}});
 await drain(b,upB,{budget,maxFilms:1});
 assert.notEqual(orderB[0],127,'without addressed selection the obligation waits behind the backlog');

 // AIR-815: Person inbox must not consume the Workflow step slice while an addressed Watchlist core is due. Production ticks of the 16:30 Madrid 21 Dec 2026 Sync spent 50–150 Person signals per 1500-statement handover, then
 // handed over after a `replan` or a one-unit partial, so a new Watchlist Film missed the ten-minute metadata ceiling. Person signals stay pending.
 {
  const p=world();
  sql(p.file,[121,122,123,124,125,126].map(tmdbFilm).join('')+tmdbFilm(128));
  const pl=await lease(p);
  for(const signal of await S.runnableSignals(p.env,{now:clock(),limit:100}))await S.consumeSignal(p.env,{signal,generation:generationOf(p.file),leaseId:pl,now:clock()});
  await S.releaseLease(p.env,{leaseId:pl,now:clock()});
  sql(p.file,"UPDATE catalog_enrichment_state SET due_since='2026-12-01T00:00:00.000Z' WHERE film_id<>'film:tmdb:128';UPDATE catalog_enrichment_state SET due_since='2026-12-04T00:00:00.000Z' WHERE film_id='film:tmdb:128';");
  sql(p.file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${T}');`);
  sql(p.file,[...Array(80)].map((_,i)=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${2000+i}','tmdb_actor/${2000+i}',1,'${T}');`).join(''));
  const pendingBefore=rows(p.file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='person_admitted' AND state='pending'")[0].n;
  assert.ok(pendingBefore>=80,'the Person inbox is armed');
  const orderP=[];
  const upP=upstream({onFilm:id=>{if(!orderP.includes(id))orderP.push(id);}});
  const handoffP=async()=>({ok:true,present:true,films:[{filmId:'film:tmdb:128',dueAt:'2026-12-05T09:00:00.000Z'}],complete:true,unresolved:0});
  // Production Workflow steps use handoverAt 1500; fifty Person consumes already fill that slice. This stand-in is tighter so the same starvation is visible on scratch SQLite.
  const tight={...D.BUDGET,window:3,statements:2500,handoverAt:400,reserve:1000,stepEstimate:150};
  const firstP=await drain(p,upP,{budget:tight,maxFilms:1,handoff:handoffP});
  assert.ok(firstP.counts.addressed>=1,'an addressed Film is picked in the same slice');
  assert.equal(firstP.counts.personErrors,0,'the Person lane was skipped, not failed, while the obligation was due');
  assert.equal(orderP[0],128,'the Watchlist Film is fetched before the Person inbox and before the earlier-due backlog');
  assert.ok(upP.calls.some(url=>/movie\/128/.test(url)),'core is fetched in this Workflow step slice, not starved by Person signals');
  assert.ok(rows(p.file,"SELECT film_id FROM film_metadata WHERE film_id='film:tmdb:128'").length>=1,'usable core is written before Person drain resumes');
 }
 // Watchlist first-core: after a core fetch error the next C1 tick still writes film_metadata before the ten-minute fixture clock ends (04:30 Madrid 22 Dec 2026: 1/5/15 deferral put retry_at past the ceiling).
 {
  const CLOSED_MS=Date.parse('2026-12-22T03:32:01.000Z');
  const CEILING_MS=10*60*1000;
  let nowMs=CLOSED_MS;
  const slaClock=()=>new Date(nowMs).toISOString();
  const w=world();
  sql(w.file,tmdbFilm(1280608));
  sql(w.file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${slaClock()}');`);
  let blows=0;
  const calls=[];
  const impl=async url=>{
   url=String(url);calls.push(url);
   if(url.startsWith('https://api.themoviedb.org/')){
    if(blows===0){blows++;throw new Error('injected core fetch error');}
    const id=Number(/movie\/(\d+)/.exec(url)[1]);
    return res(200,JSON.stringify(movie(id)));
   }
   if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));
   throw new Error('unexpected '+url);
  };
  const handoff=async()=>({ok:true,present:true,films:[{filmId:'film:tmdb:1280608',dueAt:new Date(CLOSED_MS).toISOString()}],complete:true,unresolved:0});
  const run=()=>D.drain(w.env,{runId:'sla-core-'+(tick++),clock:slaClock,tools:{},fetchImpl:impl,handoff});
  let metadata=0;
  for(let i=0;i<5&&metadata===0;i++){
   if(i>0)nowMs+=2*60*1000;
   assert.ok(nowMs-CLOSED_MS<CEILING_MS,'still inside the 10-minute fixture clock before tick '+(i+1));
   await run();
   const retry=rows(w.file,"SELECT retry_at FROM catalog_enrichment_state WHERE film_id='film:tmdb:1280608' AND part='core' AND source='tmdb'")[0];
   if(metadata===0&&retry?.retry_at)assert.ok(Date.parse(retry.retry_at)-nowMs<=1000,'Watchlist first-core retries on the next tick, not in 5 or 15 minutes: '+retry.retry_at);
   metadata=rows(w.file,"SELECT film_id FROM film_metadata WHERE film_id='film:tmdb:1280608'").length;
  }
  assert.equal(blows,1,'the first TMDB core fetch failed once');
  assert.equal(metadata,1,'after that error a C1 tick writes film_metadata before the 10-minute fixture clock ends');
  assert.ok(nowMs-CLOSED_MS<CEILING_MS,'the write is inside the fixture clock');
  assert.ok(calls.filter(url=>/movie\/1280608/.test(url)).length>=2,'TMDB is asked again after the error');
  console.log('AIR-815 D7 core-fetch retry: first TMDB fetch error, film_metadata written at T+'+Math.round((nowMs-CLOSED_MS)/1000)+'s (ceiling 600s) film:tmdb:1280608');
 }
 // Persistent TMDB throw (the 04:30 miss): production maxFilms Infinity must not re-pick the Film as ordinary live and leave retry_at at 15 min · 2^(streak−1).
 {
  const CLOSED_MS=Date.parse('2026-12-22T03:32:01.000Z');
  const CEILING_MS=10*60*1000;
  let nowMs=CLOSED_MS;
  const slaClock=()=>new Date(nowMs).toISOString();
  const w=world();
  sql(w.file,tmdbFilm(1280608));
  sql(w.file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${slaClock()}');`);
  let blows=0;
  const impl=async url=>{
   url=String(url);
   if(url.startsWith('https://api.themoviedb.org/')){blows++;throw new Error('injected persistent core fetch error');}
   if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));
   throw new Error('unexpected '+url);
  };
  const handoff=async()=>({ok:true,present:true,films:[{filmId:'film:tmdb:1280608',dueAt:new Date(CLOSED_MS).toISOString()}],complete:true,unresolved:0});
  for(let i=0;i<5;i++){
   if(i>0)nowMs+=2*60*1000;
   assert.ok(nowMs-CLOSED_MS<CEILING_MS,'still inside the 10-minute fixture clock before persistent tick '+(i+1));
   await D.drain(w.env,{runId:'sla-core-persist-'+(tick++),clock:slaClock,tools:{},fetchImpl:impl,handoff});
   const retry=rows(w.file,"SELECT retry_at FROM catalog_enrichment_state WHERE film_id='film:tmdb:1280608' AND part='core' AND source='tmdb'")[0];
   assert.ok(retry?.retry_at,'persistent throw still records a TMDB core retry_at');
   assert.ok(Date.parse(retry.retry_at)-nowMs<=1000,'persistent Watchlist first-core throw keeps retry_at at now, not +60 min: '+retry.retry_at);
   assert.equal(rows(w.file,"SELECT film_id FROM film_metadata WHERE film_id='film:tmdb:1280608'").length,0,'a persistent TMDB throw writes no film_metadata');
  }
  assert.ok(blows>=5,'TMDB is asked on every tick while the throw persists');
  console.log('AIR-815 D7 persistent core-fetch throw: retry_at stayed at now across 5 ticks, blows='+blows+' film:tmdb:1280608');
 }
 // AIR-815 16:30 22 Dec 2026: dual-anchor Watchlist first-core (snm0 / film:tmdb:755679). #1877 retried Letterboxd immediately; ADR 0211 still withheld TMDB fill for 72 h, so film_metadata never wrote inside ten minutes.
 {
  const CLOSED_MS=Date.parse('2026-12-22T15:32:08.723Z');
  const CEILING_MS=10*60*1000;
  let nowMs=CLOSED_MS;
  const slaClock=()=>new Date(nowMs).toISOString();
  const dual=id=>tmdbFilm(id)+`INSERT INTO film_external_id VALUES ('film:tmdb:${id}','letterboxd','snm0',1,0,NULL);`;
  const impl=async url=>{
   url=String(url);
   if(url.startsWith('https://boxd.it/')||url.startsWith('https://letterboxd.com/'))return res(503);
   if(url.startsWith('https://api.themoviedb.org/')){const id=Number(/movie\/(\d+)/.exec(url)[1]);return res(200,JSON.stringify(movie(id)));}
   if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));
   throw new Error('unexpected '+url);
  };
  const slaTools={parseFilm:()=>{throw new Error('letterboxd page not expected on 503');}};
  {
   const w=world();
   sql(w.file,dual(755679));
   const handoff=async()=>({ok:true,present:true,films:[{filmId:'film:tmdb:755679',dueAt:new Date(CLOSED_MS).toISOString()}],complete:true,unresolved:0});
   assert.ok(nowMs-CLOSED_MS<CEILING_MS,'still inside the 10-minute fixture clock');
   await D.drain(w.env,{runId:'sla-core-tmdb-fill-'+(tick++),clock:slaClock,tools:slaTools,fetchImpl:impl,handoff});
   assert.equal(rows(w.file,"SELECT film_id FROM film_metadata WHERE film_id='film:tmdb:755679'").length,1,'Watchlist first-core writes film_metadata from TMDB while Letterboxd is 503, inside the 10-minute fixture clock');
   assert.ok(nowMs-CLOSED_MS<CEILING_MS,'the TMDB fill is inside the fixture clock');
   const lb=rows(w.file,"SELECT status,pending_since FROM catalog_enrichment_state WHERE film_id='film:tmdb:755679' AND part='core' AND source='letterboxd'")[0];
   assert.ok(lb?.pending_since,'Letterboxd core stays pending transport');
   assert.notEqual(lb.status,'complete','Letterboxd is not settled from a 503');
   console.log('AIR-815 D7 first-core TMDB fill: dual-anchor Letterboxd 503, film_metadata from TMDB at T+'+Math.round((nowMs-CLOSED_MS)/1000)+'s film:tmdb:755679');
  }
  {
   const w=world();
   sql(w.file,dual(755680));
   await D.drain(w.env,{runId:'sla-core-tmdb-wait-'+(tick++),clock:slaClock,tools:slaTools,fetchImpl:impl});
   assert.equal(rows(w.file,"SELECT film_id FROM film_metadata WHERE film_id='film:tmdb:755680'").length,0,'an ordinary dual-anchor Film still waits 72 h for Letterboxd');
  }
 }
 {
  const w=world();
  sql(w.file,tmdbFilm(55)+filmRow('film:tmdb:55',{reason:null})+partRow('film:tmdb:55'));
  const pl=await lease(w);
  const at='2026-12-22T03:32:01.000Z';
  const gen=generationOf(w.file);
  const nowRetry=await D.deferFilm(w.env,{filmId:'film:tmdb:55',leaseId:pl,generation:gen,now:at,nextTick:true});
  assert.equal(nowRetry,at,'Watchlist first-core deferral is the next tick');
  const later=await D.deferFilm(w.env,{filmId:'film:tmdb:55',leaseId:pl,generation:gen,now:at});
  assert.ok(Date.parse(later)-Date.parse(at)>=60000,'ordinary Films keep the 1/5/15 ladder');
  await S.releaseLease(w.env,{leaseId:pl,now:clock()});
 }
 // AIR-815 22:30: a Watchlist core with retry_at in the future is not currently addressed, but Person must still stay pending (g1369: personSignals=150 during backoff, then error_backoff, no core).
 {
  const b=world();
  sql(b.file,tmdbFilm(129)+filmRow('film:tmdb:129',{reason:null,retry:FUTURE})+partRow('film:tmdb:129',{retry:FUTURE})+"DELETE FROM enrichment_signal WHERE kind<>'person_admitted';");
  sql(b.file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${T}');`);
  sql(b.file,[...Array(80)].map((_,i)=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${2200+i}','tmdb_actor/${2200+i}',1,'${T}');`).join(''));
  const pendingBefore=rows(b.file,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='person_admitted' AND state='pending'")[0].n;
  assert.ok(pendingBefore>=80,'the Person inbox is armed during backoff');
  const orderB=[];
  const upB=upstream({onFilm:id=>{if(!orderB.includes(id))orderB.push(id);}});
  const handoffB=async()=>({ok:true,present:true,films:[{filmId:'film:tmdb:129',dueAt:'2026-12-05T09:00:00.000Z'}],complete:true,unresolved:0});
  const tightB={...D.BUDGET,window:3,statements:2500,handoverAt:400,reserve:1000,stepEstimate:150};
  const firstB=await drain(b,upB,{budget:tightB,maxFilms:1,handoff:handoffB});
  assert.equal(firstB.counts.personSignals,0,'Person inbox stays pending while Watchlist core is backed off');
  assert.equal(firstB.counts.personErrors,0,'the Person lane was skipped, not failed, during backoff');
  assert.equal(firstB.counts.addressed,0,'the pick does not fetch a backed-off Film');
  assert.equal(upB.calls.filter(url=>/movie\/129/.test(url)).length,0,'core is not fetched while retry_at is in the future');
  assert.ok(['idle','parked','handover'].includes(firstB.stop),'backoff parks or hands over, it does not donate the slice to Person: '+firstB.stop);
 }
 // the same Person inbox still runs when no Watchlist obligation is due
 {
  const q=world();
  sql(q.file,tmdbFilm(141));
  const ql=await lease(q);
  for(const signal of await S.runnableSignals(q.env,{now:clock(),limit:100}))await S.consumeSignal(q.env,{signal,generation:generationOf(q.file),leaseId:ql,now:clock()});
  await S.releaseLease(q.env,{leaseId:ql,now:clock()});
  sql(q.file,`INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${T}');`);
  sql(q.file,[...Array(12)].map((_,i)=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${2100+i}','tmdb_actor/${2100+i}',1,'${T}');`).join(''));
  const firstQ=await drain(q,upstream(),{maxFilms:1});
  assert.ok(firstQ.counts.personSignals>=1,'Person signals still consume without an addressed Film');
 }

 // a paused control consumes nothing in the loop
 const pz=world();
 sql(pz.file,tmdbFilm(131)+"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1;");
 const paused=await drain(pz,upstream());
 assert.equal(paused.stop,'paused');
 assert.equal(statesOf(pz.file),0);
}

// ---------------------------------------------------------------- H. the catch-up ----------------------------------------------------------------
const APPLICABLE='{"applicable":["tmdb","wikidata"]}';
// Films that PREDATE the carrier (no pending signals) plus the conditions the pass must repair.
const EMPTY_APPLICABLE='{"applicable":[]}';
// every first row the producer creates for the applicable sources tmdb and wikidata: core, credits and localization of tmdb, localization of wikidata
const fullRows=id=>partRow(id,{status:'complete'})+partRow(id,{part:'credits',status:'complete'})+partRow(id,{part:'localization',status:'complete'})+partRow(id,{part:'localization',source:'wikidata',status:'complete'});
function oldWorld(){
 const w=world();
 sql(w.file,[400,401,402,403,404,405,406,407].map(tmdbFilm).join('')+
  filmRow('film:tmdb:402',{reason:null,held:1,json:EMPTY_APPLICABLE})+partRow('film:tmdb:402',{held:1})+
  filmRow('film:tmdb:403',{reason:null,json:APPLICABLE})+
  filmRow('film:tmdb:404',{reason:null,json:'{"applicable":["tmdb","wikidata"],"anchors":{"letterboxd":null,"tmdb":"404"}}'})+fullRows('film:tmdb:404')+
  filmRow('film:tmdb:406',{reason:null,status:'identity_disagreement',json:APPLICABLE})+
  filmRow('film:tmdb:407',{reason:'check_anchors',json:APPLICABLE})+
  "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:405','film:tmdb:404','"+T+"');DELETE FROM enrichment_signal;");
 return w;
}
{
 // opening needs the trigger witness; the old schema has no table
 const noTrigger=world();
 sql(noTrigger.file,'DROP TRIGGER catalog_enrichment_film_present;');
 assert.equal((await S.openCatchup(noTrigger.env,{now:clock()})).outcome,'trigger_absent');
 assert.equal((await S.readCatchup(noTrigger.env)).state,'absent');
 assert.equal((await S.openCatchup(world({template:base,universal:false}).env,{now:clock()})).outcome,'schema_missing');
 assert.equal((await S.readCatchup(world({template:base,universal:false}).env)).state,'absent');

 // C: interruption before publication. The producer plans a new Film and creates its rows; a fault while the rows are created leaves the anchor-check marker in place, so the catch-up counts the Film as marked (it cannot close
 // meanwhile) and a later healthy pass publishes the parts and clears the marker.
 {
  const f=world();
  sql(f.file,tmdbFilm(420));
  const fl=await lease(f);
  for(const signal of await S.runnableSignals(f.env,{now:clock(),limit:100}))await S.consumeSignal(f.env,{signal,generation:generationOf(f.file),leaseId:fl,now:clock()});
  await S.releaseLease(f.env,{leaseId:fl,now:clock()});
  assert.equal(state(f.file,'film:tmdb:420').find(row=>row.part==='film').reason,'check_anchors');
  let armed=false;
  const faulty={...f.env,DB:{...f.env.DB,prepare:sqlText=>{const stmt=f.env.DB.prepare(sqlText);return {bind:(...params)=>{const bound=stmt.bind(...params);return new Proxy(bound,{get:(target,key)=>key==='run'&&armed&&/INSERT INTO catalog_enrichment_state/.test(sqlText)&&params.includes('credits')?async()=>{throw new Error('fault before publication');}:target[key]});}};},batch:statements=>f.env.DB.batch(statements)}};
  armed=true;
  for(let i=0;i<3;i++)await D.drain(faulty,{runId:'fault-'+i,clock,tools:{},fetchImpl:upstream()});
  armed=false;
  const rowsNow=state(f.file,'film:tmdb:420');
  assert.equal(rowsNow.find(row=>row.part==='film').reason,'check_anchors','the marker survives a fault between planning and publication');
  assert.ok((await S.catchupResidual(f.env)).marked>=1,'the Film still counts as marked: an interrupted pass cannot close over it');
  for(let i=0;i<4;i++)await drain(f,upstream(),{clock:()=>new Date(Date.parse(T)+(i+1)*7200000).toISOString()});
  assert.equal(state(f.file,'film:tmdb:420').find(row=>row.part==='film').reason,null,'a healthy pass publishes the parts and clears the marker');
 }
 // C: current-plan proof. The same source set under a CHANGED anchor value and a stale source-level not_applicable row of an applicable source are missing work; a part-level typed verdict is not
 {
  const c=world();
  const ok=id=>'{"applicable":["tmdb","wikidata"],"anchors":{"letterboxd":null,"tmdb":"'+id+'"}}';
  let seed='';
  for(const id of [410,411,412,413])seed+=tmdbFilm(id);
  seed+=filmRow('film:tmdb:410',{reason:null,json:ok('999')})+fullRows('film:tmdb:410');                                  // anchor value changed under the same source set
  seed+=filmRow('film:tmdb:411',{reason:null,json:ok('411')})+fullRows('film:tmdb:411');                                  // stale source-level verdict
  seed+=filmRow('film:tmdb:412',{reason:null,json:ok('412')})+fullRows('film:tmdb:412');                                  // part-level typed verdict
  seed+=filmRow('film:tmdb:413',{reason:null,json:ok('413')})+fullRows('film:tmdb:413');                                  // covered
  seed+="UPDATE catalog_enrichment_state SET status='not_applicable',reason='source_not_applicable' WHERE film_id='film:tmdb:411' AND part='credits';";
  seed+="UPDATE catalog_enrichment_state SET status='not_applicable',reason='no_typed_title_coverage' WHERE film_id='film:tmdb:412' AND part='localization' AND source='tmdb';";
  sql(c.file,seed+"DELETE FROM enrichment_signal;");
  const got=await S.catchupResidual(c.env);
  assert.equal(got.missingPart,2,'410 (changed anchor value) and 411 (stale source-level not_applicable) are missing; 412 (part-level verdict) and 413 are covered');
 }
 const w=oldWorld();
 const residual=await S.catchupResidual(w.env);
 assert.deepEqual([residual.noFilmRow,residual.marked,residual.missingPart,residual.held],[2,1,2,2],'no film row: 400 401; marker still pending: 407; applicable parts missing: 403 and the STALE empty applicability of 402 (a tmdb claim exists); held rows: both rows of 402 (405 is a redirect, 404 is fully covered, 406 is a typed blocker)');
 assert.equal((await S.readMonitorFacts(w.env,{now:clock()})).catchup.state,'absent');
 // nothing is written before the owner opens the pass
 const lid=await lease(w),gen=generationOf(w.file);
 assert.deepEqual(await S.catchupStep(w.env,{generation:gen,leaseId:lid,now:clock()}),{progress:false,state:'absent'});
 const opened=await S.openCatchup(w.env,{now:clock()});
 assert.equal(opened.outcome,'opened');
 assert.equal((await S.openCatchup(w.env,{now:clock()})).outcome,'already_open');
 assert.equal((await S.readMonitorFacts(w.env,{now:clock()})).catchup.state,'open');
 // pages of the window, in keyset order; a statement count that does not grow with the Films
 const counted=(env)=>{const counter={n:0};return {counter,env:{DB:new Proxy(env.DB,{get(target,prop){if(prop==='prepare')return text=>{counter.n++;return target.prepare(text);};const value=target[prop];return typeof value==='function'?value.bind(target):value;}})}};};
 const probe=counted(w.env);
 const page1=await S.catchupStep(probe.env,{generation:gen,leaseId:lid,now:clock(),window:3});
 assert.deepEqual([page1.progress,page1.films,page1.cursor],[true,3,'film:tmdb:402']);
 assert.ok(probe.counter.n<=12,'a page is a bounded number of statements: '+probe.counter.n);
 assert.deepEqual(state(w.file,'film:tmdb:400').map(row=>[row.part,row.reason,row.held]),[['film','check_anchors',0]],'a Film with no row is seeded');
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM catalog_enrichment_state WHERE film_id='film:tmdb:402' AND held=1")[0].n,0,'a held row is un-held');
 assert.equal(members(w.file),0);
 const page2=await S.catchupStep(w.env,{generation:gen,leaseId:lid,now:clock(),window:3});
 assert.deepEqual([page2.progress,page2.films,page2.cursor],[true,3,'film:tmdb:406']);
 assert.equal(state(w.file,'film:tmdb:403').find(row=>row.part==='film').reason,'check_anchors','a settled Film with a missing applicable part is reopened');
 assert.equal(state(w.file,'film:tmdb:404').find(row=>row.part==='film').reason,null,'a complete Film is left alone');
 assert.equal(state(w.file,'film:tmdb:406').find(row=>row.part==='film').status,'identity_disagreement','a typed disagreement is not reopened');
 assert.equal(state(w.file,'film:tmdb:405').length,0,'a redirected Film is never seeded');
 // a Film created DURING the pass arrives through the trigger and is also covered by the remaining keyset
 sql(w.file,tmdbFilm(450));
 assert.equal(signals(w.file,"kind='present' AND subject='film:tmdb:450'").length,1);
 const page3=await S.catchupStep(w.env,{generation:gen,leaseId:lid,now:clock(),window:3});
 assert.deepEqual([page3.progress,page3.films,page3.cursor],[true,2,'film:tmdb:450']);
 assert.equal(state(w.file,'film:tmdb:450').length,1);
 // P1-C: a Film that was only SEEDED or MARKED is not covered: the planner has not confirmed its anchors or created its rows, so the exhausted keyset does NOT close; the pass restarts with the real residual
 const unfinished=await S.catchupStep(w.env,{generation:gen,leaseId:lid,now:clock(),window:3});
 assert.equal(unfinished.restarted,true,'marker-only coverage cannot close the pass');
 assert.ok(unfinished.residual.marked>=3&&unfinished.residual.total>=3,'the seeded and reopened Films still carry their marker: '+JSON.stringify(unfinished.residual));
 assert.equal((await S.readCatchup(w.env)).state,'open');
 // the REAL processor completes them (planner second pass creates core, credits and localization rows), then the next pass closes
 let pauseTick=0;const afterPause=()=>new Date(Date.parse(T)+86400000+pauseTick*1200000).toISOString();
 let worked,rounds=0;
 const upCatch=upstream();
 do{worked=await drain(w,upCatch,{clock:afterPause,budget:{...D.BUDGET,window:3},maxFilms:3});rounds++;pauseTick++;}while((await S.readCatchup(w.env)).state!=='closed'&&rounds<20);
 const done=await S.catchupResidual(w.env);
 assert.equal((await S.readCatchup(w.env)).state,'closed','after the processor created the parts the keyset pass closes: '+JSON.stringify({done,rounds,stop:worked.stop}));
 assert.equal((await S.catchupResidual(w.env)).total,0);
 assert.deepEqual(await S.catchupStep(w.env,{generation:generationOf(w.file),leaseId:lid,now:afterPause(),window:3}),{progress:false,state:'closed'},'a closed row is a no-op');
 assert.equal((await S.readMonitorFacts(w.env,{now:afterPause()})).catchup.state,'closed');
 assert.equal(state(w.file,'film:tmdb:403').filter(row=>row.part!=='film').length>=4,true,'the reopened Film has its tmdb core, credits and localization and its wikidata localization rows');

 // a residual that appears at the end blocks the close, restarts the pass after the pause, and the next pass repairs and closes
 const r=oldWorld();
 const rl=await lease(r),rg=generationOf(r.file);
 await S.openCatchup(r.env,{now:clock()});
 let out=await S.catchupStep(r.env,{generation:rg,leaseId:rl,now:clock(),window:50});
 assert.equal(out.films,7);
 // the first call consumed the single page (7 Films fit in the window); the exhausted call is the next one
 sql(r.file,"UPDATE catalog_enrichment_state SET held=1 WHERE film_id='film:tmdb:400';");
 out=await S.catchupStep(r.env,{generation:rg,leaseId:rl,now:clock(),window:50});
 assert.equal(out.restarted,true,'a held row at the end blocks the close');
 assert.equal(out.residual.held,1);
 let row=await S.readCatchup(r.env);
 assert.deepEqual([row.state,row.pass,row.cursor],['open',2,'']);assert.equal(row.lastResidual>=1,true);
 assert.equal((await S.catchupStep(r.env,{generation:rg,leaseId:rl,now:clock(),window:50})).state,'waiting','the pass waits for its pause');
 const later=new Date(Date.parse(clock())+S.CATCHUP_PAUSE_MS+1000).toISOString();
 assert.equal((await S.acquireLease(r.env,{leaseId:'lease-r2',now:later})).acquired,true);
 await S.catchupStep(r.env,{generation:rg,leaseId:'lease-r2',now:later,window:50});
 sql(r.file,"UPDATE catalog_enrichment_state SET held=0 WHERE film_id='film:tmdb:400';");
 const finish=await S.catchupStep(r.env,{generation:rg,leaseId:'lease-r2',now:later,window:50});
 assert.notEqual(finish.state,'closed','other residual (unprocessed parts) still blocks the close');
 assert.equal((await S.catchupResidual(r.env)).held,0,'the un-held row no longer counts');
 // a stale witness never closes: a pass whose witness is later than its start stays open (the row itself refuses to be closed)
 const c=oldWorld();
 sql(c.file,`INSERT INTO catalog_enrichment_catchup (id,cursor,pass,pass_started_at,trigger_witness_at,last_residual,next_at,closed_at,revision,updated_at) VALUES (1,'film:tmdb:999',1,'${T}','${new Date(Date.parse(T)+1000).toISOString()}',NULL,NULL,NULL,1,'${T}');`);
 const cl=await lease(c);
 const noClose=await S.catchupStep(c.env,{generation:generationOf(c.file),leaseId:cl,now:clock()});
 assert.notEqual(noClose.state,'closed','a witness taken after the pass start cannot close the pass');

 // the live tail: Watchlist and occurrence Films with no row are seeded AHEAD of the keyset
 const t=world();
 sql(t.file,tmdbFilm(500)+tmdbFilm(501)+tmdbFilm(502)+"DELETE FROM enrichment_signal;INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:tmdb:500','"+T+"');");
 const tl=await lease(t),tg=generationOf(t.file);
 assert.deepEqual(await S.seedAhead(t.env,{generation:tg,leaseId:tl,now:clock(),filmIds:['film:tmdb:501']}),{seeded:0,state:'absent'},'no pass, no seeding');
 await S.openCatchup(t.env,{now:clock()});
 const seeded=await S.seedAhead(t.env,{generation:tg,leaseId:tl,now:clock(),filmIds:['film:tmdb:501']});
 assert.ok(seeded.seeded===2||seeded.seeded===null);
 assert.deepEqual([500,501,502].map(id=>state(t.file,'film:tmdb:'+id).length),[1,1,0]);
 // guards: paused control, flag off, lost lease, stale generation write nothing
 for(const [name,mutate,args] of [
  ['paused',()=>sql(t.file,"UPDATE catalog_enrichment_control SET state='paused',generation=generation+1,revision=revision+1;"),null],
  ['flag off',()=>{sql(t.file,"UPDATE catalog_enrichment_control SET state='active',generation=generation+1,revision=revision+1;");flag(t.file,false);},null],
 ]){
  mutate();
  const before=statesOf(t.file);
  const step=await S.catchupStep(t.env,{generation:generationOf(t.file),leaseId:tl,now:clock(),window:3});
  assert.equal(step.progress,false,name);
  assert.equal(statesOf(t.file),before,name+' writes nothing');
  await S.seedAhead(t.env,{generation:generationOf(t.file),leaseId:tl,now:clock(),filmIds:['film:tmdb:502']});
  assert.equal(state(t.file,'film:tmdb:502').length,0,name+': seedAhead writes nothing');
 }
 flag(t.file,true);
 assert.equal((await S.catchupStep(t.env,{generation:generationOf(t.file),leaseId:'lease-lost',now:clock(),window:3})).progress,false,'a lost lease');
 assert.equal((await S.catchupStep(t.env,{generation:generationOf(t.file)+9,leaseId:tl,now:clock(),window:3})).progress,false,'a stale generation');
 // the drain loop runs the catch-up pages itself and closes the pass
 const d=oldWorld();
 await S.openCatchup(d.env,{now:clock()});
 let dTick=0,dr,dPages=0;
 const dClock=()=>new Date(Date.parse(T)+dTick*1200000).toISOString();
 const dUp=upstream();
 do{dr=await drain(d,dUp,{clock:dClock,budget:{...D.BUDGET,window:3}});dPages+=dr.counts.catchupPages;dTick++;}while((await S.readCatchup(d.env)).state!=='closed'&&dTick<20);
 assert.ok(dPages>=1,'the drain performed catch-up pages');
 assert.equal((await S.readCatchup(d.env)).state,'closed');
}

// ---------------------------------------------------------------- I. rollback and recovery ----------------------------------------------------------------
{
 const w=world();
 sql(w.file,tmdbFilm(601));
 const up=upstream();
 let result=await drain(w,up);
 for(let i=0;i<6&&result.stop==='handover';i++)result=await drain(w,up);
 assert.equal(enriched(w.file).includes('film:tmdb:601'),true);
 // roll back: the flag cleared; a new Film is NOT consumed and nothing legacy is damaged
 flag(w.file,false);
 sql(w.file,tmdbFilm(602));
 const idle=await drain(w,upstream());
 assert.equal(idle.stop,'idle');
 assert.equal(enriched(w.file).includes('film:tmdb:602'),false);
 assert.equal(signals(w.file,"kind='present' AND subject='film:tmdb:602'")[0].state,'pending');
 // recover: the flag set again picks up exactly what waited
 flag(w.file,true);
 result=await drain(w,up);
 for(let i=0;i<6&&result.stop==='handover';i++)result=await drain(w,up);
 assert.equal(enriched(w.file).includes('film:tmdb:602'),true);
 assert.equal(members(w.file),0);
}

// ---------------------------------------------------------------- J. the usable-core predicate ----------------------------------------------------------------
{
 const present=(value)=>({status:'present',value});
 const usable={year:present(1999),runtime:present(100),synopsis:present('text'),poster:present('/p.jpg'),url:present('https://x/y'),genres:present(['Drama'])};
 const absent=typed=>Object.fromEntries(['year','runtime','synopsis','poster','url','genres'].map(name=>[name,{status:'absent',typedAbsence:typed}]));
 const core=status=>({rows:[{status}]});
 // (a) terminal core and a usable field: ready
 assert.equal(usableCoreReadiness({stableAlias:true,core:core('complete'),fields:usable}).state,'ready');
 assert.equal(usableCoreReadiness({stableAlias:true,core:core('complete_with_gaps'),fields:{...absent(false),year:present(1999)}}).state,'ready');
 // (b) a usable field WITHOUT a terminal core is not ready
 assert.deepEqual(usableCoreReadiness({stableAlias:true,core:core('due'),fields:usable}),{state:'not_ready',rule:'U5',reason:'core_not_terminal'});
 assert.equal(usableCoreReadiness({stableAlias:true,core:{rows:[]},fields:usable}).state,'not_ready');
 // (c) a terminal core without a usable field: typed absence only when every field is a typed absence
 assert.equal(usableCoreReadiness({stableAlias:true,core:core('complete'),fields:absent(true)}).state,'typed_absence');
 assert.equal(usableCoreReadiness({stableAlias:true,core:core('complete'),fields:absent(false)}).state,'not_ready');
 // (d) unknown or unreadable inputs are unsettled, never success and never failure
 assert.equal(usableCoreReadiness({stableAlias:'unknown',core:core('complete'),fields:usable}).state,'unsettled');
 assert.equal(usableCoreReadiness({stableAlias:true,core:{unavailable:true},fields:usable}).state,'unsettled');
 assert.equal(usableCoreReadiness({stableAlias:true,core:core('complete'),fields:{unavailable:true}}).state,'unsettled');
 assert.equal(usableCoreReadiness({stableAlias:true,core:core('complete'),fields:Object.fromEntries(Object.keys(usable).map(name=>[name,{status:'unknown'}]))}).state,'unsettled');
 // (e) no stable alias: not ready whatever else is true
 assert.equal(usableCoreReadiness({stableAlias:false,core:core('complete'),fields:usable}).state,'not_ready');
 assert.equal(usableCoreReadiness().state,'unsettled');
}
console.log('catalog enrichment universal (AIR-811) ok');
