// ADR 0232: the wake decision. Capture off stays dormant. A live owner is reused. A terminal owner is re-armed, including a due retry after the source is drained.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

const context=vm.createContext({});
vm.runInContext(fs.readFileSync('src/watchlist-discovery-intent.js','utf8'),context);
const {classifyWatchlistWake}=context;
const now=Date.parse('2026-11-30T02:00:00.000Z');
const due=new Date(now-1000).toISOString();
const later=new Date(now+60000).toISOString();
const stopped={phase:'stopped',series:4,programmeRunId:'prog-1',instanceId:'discovery_prog-1_4'};
const continuation={stage:'complete',reason:'idle',remainingChunks:0};
assert.equal(classifyWatchlistWake({capture:'off',watermark:1,current:2,sourceAhead:true,pendingHandoff:false,nextDue:null,workflow:stopped,continuation,now}).action,'dormant');
assert.equal(classifyWatchlistWake({capture:'capture',watermark:2,current:2,sourceAhead:false,pendingHandoff:false,nextDue:later,workflow:stopped,continuation,now}).action,'idle');
const ahead=classifyWatchlistWake({capture:'capture',watermark:1,current:2,sourceAhead:true,pendingHandoff:true,nextDue:null,workflow:stopped,continuation,now});
assert.equal(ahead.action,'rearm');
assert.equal(ahead.series,5);
assert.equal(ahead.instanceId,'discovery_prog-1_5');
assert.equal(classifyWatchlistWake({capture:'capture',watermark:1,current:2,sourceAhead:true,pendingHandoff:true,nextDue:null,workflow:{phase:'running',series:4,instanceId:'discovery_prog-1_4',programmeRunId:'prog-1'},continuation,now}).action,'reuse');
assert.equal(classifyWatchlistWake({capture:'capture',watermark:2,current:2,sourceAhead:false,pendingHandoff:false,nextDue:due,workflow:stopped,continuation,now}).reason,'due_retry');
assert.equal(classifyWatchlistWake({capture:'capture',watermark:2,current:2,sourceAhead:false,pendingHandoff:false,nextDue:due,workflow:{phase:'uncertain',series:4,instanceId:'discovery_prog-1_4',programmeRunId:'prog-1'},continuation,now}).reason,'lost_create');
assert.equal(classifyWatchlistWake({capture:'capture',watermark:null,current:2,sourceAhead:false,pendingHandoff:false,nextDue:null,workflow:stopped,continuation,now}).action,'fail_closed');
