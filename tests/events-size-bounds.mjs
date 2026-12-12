// AIR-720 (review P1.4): measured size envelope of the Event shapes the real writers build against the inline bounds of the shared
// D1 publisher (src/event-record-store.js). Offline arithmetic over the exported validator and constants only: no provider limit is
// measured here. It pins the exact point at which an admitted Event leaves the inline path, so a larger legitimate Event is an
// explicit, typed, delivery-gated condition (ADR 0240 decision 7 staging, not yet deliverable: it needs a new numbered migration).
import assert from 'node:assert/strict';
import * as Store from '../src/event-record-store.js';

const AT='2026-12-05T10:00:00.000Z';
const refs=(n,role='added')=>Array.from({length:n},(_,i)=>({role,ord:i,sourceKind:'letterboxd',sourceRef:'slug-'+i,title:'Фильм '+i,year:2000+(i%25),tmdb:String(100000+i)}));
const event=(n,extra={})=>({id:'slot-2026-12-05T1800-watchlist',type:'watchlist',occurredAt:AT,details:{outcome:'ok',added:n,removed:0},refs:refs(n),...extra});
const code=fn=>{try{fn();return null;}catch(error){return error.code||error.message;}};
const statementsFor=n=>Math.ceil(n/Store.REFS_PER_STATEMENT);

// Representative live shapes: a Watchlist slot diff of a few films, a Ratings batch, a Discovery run: all far inside every bound.
for(const n of [0,1,3,25,250,1000]){assert.equal(code(()=>Store.validateEvent(event(n))),null,`${n} refs are inline`);}
// The inline ceiling is exactly INLINE_MAX_REFS rows; one more is the typed gate, never a truncation.
assert.equal(Store.INLINE_MAX_REFS,1000);
assert.equal(code(()=>Store.validateEvent(event(1001))),'event_inline_bound_exceeded');
// Adversarial shapes: oversized details, source fan-out and a single over-long field.
assert.equal(code(()=>Store.validateEvent(event(1,{details:{blob:'x'.repeat(Store.INLINE_MAX_DETAILS_BYTES)}}))),'event_inline_bound_exceeded');
assert.equal(code(()=>Store.validateEvent(event(1,{sources:Array.from({length:Store.INLINE_MAX_SOURCES+1},(_,i)=>({kind:'letterboxd',ref:'s'+i}))}))),'event_inline_bound_exceeded');
const long=event(1);long.refs[0].title='я'.repeat(Store.FIELD_BYTES);
assert.equal(code(()=>Store.validateEvent(long)),'event_inline_bound_exceeded');
// Statement accounting at the ceiling: child rows per statement are fixed, so the worst inline Event is ceil(1000/7)=143 child statements
// plus parent, fence, assertion and acknowledgement statements in ONE batch (one query for the per-invocation subrequest budget).
assert.equal(statementsFor(1000),143);
assert.ok(Store.REFS_PER_STATEMENT*Store.REF_COLUMNS<=100,'bound parameters per statement stay within the D1 limit of 100');
console.log('events-size-bounds: ok (inline ceiling 1000 refs / 143 child statements; 1001 refs is the typed gate)');
