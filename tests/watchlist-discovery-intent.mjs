// ADR 0232: the wake decision. Only a same-generation complete or backlog_empty owner is re-armed. A live owner is reused. Another terminal reason is not.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

const context=vm.createContext({});
vm.runInContext(fs.readFileSync('src/watchlist-discovery-intent.js','utf8'),context);
const {classifyWatchlistWake}=context;
const now=Date.parse('2026-11-30T02:00:00.000Z');
const due=new Date(now-1000).toISOString();
const later=new Date(now+60000).toISOString();
const published='prog-1';
const stopped={phase:'stopped',series:4,programmeRunId:published,instanceId:'discovery_prog-1_4',reason:'complete',recovery:null};
const continuation={stage:'complete',reason:'complete',remainingChunks:0,programmeRunId:published};
const base={capture:'capture',watermark:1,current:2,sourceAhead:true,pendingHandoff:true,nextDue:null,workflow:stopped,continuation,now,published};
assert.equal(classifyWatchlistWake({...base,capture:'off'}).action,'dormant');
assert.equal(classifyWatchlistWake({...base,watermark:2,current:2,sourceAhead:false,pendingHandoff:false,nextDue:later}).action,'idle');
const ahead=classifyWatchlistWake(base);
assert.equal(ahead.action,'rearm');
assert.equal(ahead.series,5);
assert.equal(classifyWatchlistWake({...base,workflow:{...stopped,phase:'running'}}).action,'reuse');
assert.equal(classifyWatchlistWake({...base,watermark:2,current:2,sourceAhead:false,pendingHandoff:false,nextDue:due,workflow:{...stopped,reason:'backlog_empty'}}).reason,'due_retry');
assert.equal(classifyWatchlistWake({...base,workflow:{...stopped,phase:'uncertain',recovery:{dueAt:due,quarantined:false}}}).reason,'lost_create');
assert.equal(classifyWatchlistWake({...base,workflow:{...stopped,phase:'uncertain',recovery:{dueAt:later,quarantined:false}}}).reason,'recovery_waiting');
assert.equal(classifyWatchlistWake({...base,workflow:{...stopped,reason:'stale_generation'}}).reason,'owner_unreadable');
assert.equal(classifyWatchlistWake({...base,workflow:{...stopped,reason:'recovery_exhausted'}}).reason,'recovery_exhausted');
assert.equal(classifyWatchlistWake({...base,watermark:3,current:2}).action,'fail_closed');
assert.equal(classifyWatchlistWake({...base,nextDue:'not-a-time',sourceAhead:false,pendingHandoff:false,watermark:2,current:2}).action,'fail_closed');
