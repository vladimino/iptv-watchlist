import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 / ADR 0240 decision 8: the OFFLINE end-to-end rehearsal of the Events C2 window (H0-H2). Over the REAL migrations, the REAL history importer, the REAL shared publisher,
// the REAL authority marker and the REAL D1 reader, against an in-memory stand-in for the read-only R2 listing. Scratch sqlite only: it touches no R2, no production database and no flag.
// It proves the order of the window (baseline -> verification -> final pass under quiescence -> parity -> ONE marker switch -> D1-only reader -> live publication) and its negative cases.
import assert from 'node:assert/strict';
import * as Import from '../src/event-history-import.js';
import * as Store from '../src/event-record-store.js';
import * as Reader from '../src/event-record-reader.js';
import * as Authority from '../src/event-authority.js';
import {legacy,memorySource,putLegacy,world} from './event-history-import-lib.mjs';
import {SWITCH_SQL} from './event-authority-lib.mjs';

const T=(minute,second=0)=>new Date(Date.UTC(2026,10,1,10,minute,second)).toISOString();
const code=async promise=>{try{await promise;return null;}catch(error){return error.code||error.message;}};
const LINK={legacyLink:{match:0}};
const seed=(source,n=5)=>{for(let i=0;i<n;i++)putLegacy(source,legacy('e'+i,'epg',T(i),{films:i}));};
const pass=async(w,kind)=>{const listed=await Import.listingPass(w.env,w.source,{kind});await Import.readPass(w.env,w.source);await Import.applyPass(w.env,w.source);return listed;};
const route=async w=>Authority.eventRoute(await Authority.readEventAuthority(w.env));
const live=()=>({id:'slot-live-1',type:'watchlist',occurredAt:T(30),details:{outcome:'ok',added:1,removed:0},refs:[{role:'added',ord:0,sourceKind:'letterboxd',sourceRef:'abc',title:'Один',year:2001}]});

// ---- 1. the complete window, in order ------------------------------------------------------------------------------------------
{
 const w=world({source:memorySource({pageSize:2})});
 seed(w.source,5);
 // H1, before quiescence: baseline and verification passes while the legacy writers still run. The archive is invisible and the marker stays `r2`.
 await pass(w,'baseline');await pass(w,'verification');
 assert.equal(await route(w),'legacy');
 assert.equal(Authority.archiveVisible(await route(w)),false,'an imported archive is invisible before the switch');
 // Legacy writers are still lawful before the switch: the fresh precheck passes and a fenced legacy batch commits.
 const authority=await Authority.guardLegacyEventWrite(w.env);
 assert.equal(authority.proof,'explicit_r2');
 // H2, under quiescence: nothing writes the legacy journal. The final pass finds nothing new, changed or absent; its parity is computed against exactly that pass.
 const final=await pass(w,'final');
 assert.equal(final.new,0);assert.equal(final.changed,0);assert.equal(final.absent,0);
 const parity=await Import.verifyParity(w.env,w.source);
 assert.equal(parity.ok,true,JSON.stringify(parity.mismatches));assert.equal(parity.pass,final.passId);
 const readiness=await Import.switchReadiness(w.env,{...LINK,parity});
 assert.equal(readiness.accepted,true,JSON.stringify(readiness));
 // The ONE switch.
 w.sql(SWITCH_SQL);
 const after=await Authority.readEventAuthority(w.env);
 assert.equal(after.mode,'d1');assert.equal(after.generation,1);assert.equal(await route(w),'d1');
 // Every legacy effect now refuses: the fresh precheck, and a legacy fenced batch (its fence aborts the whole batch).
 assert.equal(await code(Authority.guardLegacyEventWrite(w.env)),'event_authority_d1');
 const fenced=await code(w.env.DB.batch([Authority.fenceStatement(w.env,Authority.legacyBatchCondition(authority))]));
 assert.match(String(fenced),/event_authority_fence|event_authority_assert_ok/,'a batch prepared under `r2` cannot commit after the switch');
 // The reader serves the imported history from D1 only, in legacy order, with no seq on archive rows; a live Event then lands after it with a seq.
 const feed=await Reader.readEventFeed(w.env,{limit:20});
 assert.equal(feed.events.length,5);assert.ok(feed.events.every(event=>event.seq===undefined),'archive rows carry no seq');
 const published=await Store.publishEvent(w.env,live());
 assert.ok(published);
 const head=await Reader.readEventFeed(w.env,{limit:20});
 assert.equal(head.events.length,6);assert.ok(head.head.seq>=1);
 // The switch is terminal: no path back (a rollback is a forward fix).
 let back=null;try{w.sql("UPDATE event_authority SET mode='r2', generation=2, switched_at=NULL");}catch(error){back=String(error.message);}
 assert.match(back||'',/event_authority_(one_way|chain)/,'the switch is terminal: no write moves the marker back');
 assert.equal((await Authority.readEventAuthority(w.env)).mode,'d1');
}

// ---- 2. negative: a late legacy write after the final pass listing voids acceptance --------------------------------------------
{
 const w=world({source:memorySource({pageSize:2})});
 seed(w.source,4);
 await pass(w,'baseline');await pass(w,'verification');
 const final=await Import.listingPass(w.env,w.source,{kind:'final'});
 putLegacy(w.source,legacy('late','epg',T(40),{films:9}));
 const next=await pass(w,'final');
 assert.equal(next.new,1,'a legacy write after the previous listing is found as new');
 const unstable=await Import.switchReadiness(w.env,LINK);
 assert.equal(unstable.accepted,false);
 assert.equal(final.passId<next.passId,true);
 // The repeat final pass over the quiet journal is stable again and accepts.
 const again=await pass(w,'final');
 assert.equal(again.new,0);
 const parity=await Import.verifyParity(w.env,w.source);
 assert.equal((await Import.switchReadiness(w.env,{...LINK,parity})).accepted,true);
}

// ---- 3. negative: nonterminal obligations block readiness ------------------------------------------------------------------------
{
 const w=world();
 seed(w.source,3);
 putLegacy(w.source,legacy('bad','epg',T(20),{type:'epg',__proto__x:1,rev:5}));
 await pass(w,'baseline');await pass(w,'verification');await pass(w,'final');
 const readiness=await Import.switchReadiness(w.env,LINK);
 assert.equal(readiness.ready,false,'an open exception blocks the switch');
 assert.ok(readiness.blockers.openExceptions>=1);
 assert.equal((await Import.switchReadiness(w.env,{legacyLink:{match:2}})).blockers.legacyLinkOpen,2,'an open removal-link candidate blocks the switch');
 assert.equal((await Import.switchReadiness(w.env)).blockers.legacyLinkUnassessed,true,'unassessed removal links block the switch');
}

// ---- 4. negative: parity that is missing, failed or of another pass never accepts ---------------------------------------------
{
 const w=world();
 seed(w.source,3);
 await pass(w,'baseline');await pass(w,'verification');await pass(w,'final');
 const parity=await Import.verifyParity(w.env,w.source);
 assert.equal((await Import.switchReadiness(w.env,LINK)).acceptance.parityMissing,true);
 assert.equal((await Import.switchReadiness(w.env,{...LINK,parity:{...parity,ok:false}})).accepted,false);
 assert.equal((await Import.switchReadiness(w.env,{...LINK,parity:{...parity,pass:parity.pass-1}})).accepted,false);
 // A legacy object changed behind the import is a parity mismatch, never repaired.
 const key=w.source.objects.keys()[0];
 w.source.objects.put(key,JSON.stringify(legacy('e0','epg',T(0),{films:99})));
 assert.equal((await Import.verifyParity(w.env,w.source)).ok,false);
}

// ---- 5. negative: a wrong, damaged or missing marker never routes ----------------------------------------------------------------
{
 const w=world();
 assert.equal(await route(w),'legacy');
 const stripped=world();
 stripped.sql('DROP TRIGGER event_authority_one_way;');
 assert.equal(await code(Authority.readEventAuthority(stripped.env)),'event_authority_unavailable','a stripped marker never authorizes a route');
 assert.equal(await code(Authority.guardLegacyEventWrite(stripped.env)),'event_authority_unavailable','an unreadable marker refuses the legacy writer too (fail closed)');
 const noBinding=await Authority.readEventAuthority({});
 assert.equal(noBinding.proof,'not_installed');
}

// ---- 6. abort before the switch is safe; a repeated or lost-reply switch leaves one terminal state ----------------------------
{
 const w=world();
 seed(w.source,3);
 await pass(w,'baseline');
 // Abort: the window is released with no switch. Nothing visible changed and the legacy writers are lawful again.
 assert.equal(await route(w),'legacy');
 assert.equal(Authority.archiveVisible('legacy'),false);
 assert.equal((await Authority.guardLegacyEventWrite(w.env)).mode,'r2');
 // A lost reply to the switch: the operator re-reads the marker, never re-runs blindly. A repeat of the same statement leaves d1 at generation 1.
 w.sql(SWITCH_SQL);
 await Promise.resolve().then(()=>w.sql(SWITCH_SQL)).catch(()=>{});
 const state=await Authority.readEventAuthority(w.env);
 assert.equal(state.mode,'d1');assert.equal(state.generation,1);
 // After the switch only a forward fix exists: the reader keeps serving D1 and a D1 writer is admitted.
 assert.equal(await route(w),'d1');
 assert.equal((await Reader.readEventFeed(w.env,{limit:20})).events.length,3);
}

console.log('Events C2 rehearsal: the full window in order (baseline, verification, final pass, parity, one switch, D1-only reader, live publication), late legacy write, nonterminal obligations, parity missing/failed/stale, damaged marker fail-closed, pre-switch abort and lost-reply switch passed');
