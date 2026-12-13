// AIR-825 inert SEARCH DIAGNOSTIC (src/letterboxd-reverse-transport.js `captureSearch`, src/letterboxd-reverse-verification.js `observeSearchStructure`, `observeSearchCapture`, `evaluateDiagnosticAuthorization`,
// `runSearchDiagnostic`), offline: a fake fetch that records every request, a fake coordinator with the real contract, the REAL transport. No request leaves this process. Proved: delivery authorizes nothing (the diagnostic
// grant is null and separate from Phase 1); the decision is scoped to exactly one id and the same live pins; the capture sends AT MOST ONE physical GET of the exact search URL, never follows a redirect, never reads a known
// landing, never preflights (no TMDB request) and never touches `/tmdb/`; a second send is refused at the physical boundary; stops are typed and final and a signal is recorded once; the retained observation is bounded
// structural counts only (a canary text, title, slug and URL never appear in it) with labelled size semantics.
import assert from 'node:assert/strict';
import * as V from '../src/letterboxd-reverse-verification.js';
import {createReverseTransport} from '../src/letterboxd-reverse-transport.js';

const headersOf=map=>({get:key=>map[String(key).toLowerCase()]??null});
const response=(status,html='',headers={})=>({status,headers:headersOf(headers),body:null,text:async()=>html});
const NOW=Date.parse('2026-12-13T10:00:00.000Z');
const SEARCH='https://letterboxd.com/search/tmdb%3A27205/';
const CANARY='CANARY-Inception-secret-title';
const page=inner=>`<html><head><title>${CANARY}</title></head><body>${inner}</body></html>`;

// ===== 1. delivery authorizes nothing, and the two grants are separate =====
assert.deepEqual(V.REVERSE_SEARCH_DIAGNOSTIC_GRANT,{phase:'search_diagnostic',ids:['27205'],pinDigest:'P0.515d4c82e7d6d35e9f95961b56b5647b',expiresAt:'2026-12-13T13:00:00.000Z'},'the temporary owner-approved envelope, exactly (owner GO 2026-12-13)');
assert.equal(Object.isFrozen(V.REVERSE_SEARCH_DIAGNOSTIC_GRANT)&&Object.isFrozen(V.REVERSE_SEARCH_DIAGNOSTIC_GRANT.ids),true);
assert.equal(V.REVERSE_VERIFICATION_GRANT,null);
assert.equal(V.REVERSE_DIAGNOSTIC_PHASE,'search_diagnostic');
assert.deepEqual(V.evaluateDiagnosticAuthorization({grant:null,request:{phase:'search_diagnostic',ids:['27205']},now:NOW}),{ok:false,reason:'no_grant'});
assert.equal(V.evaluateDiagnosticAuthorization({request:{phase:'search_diagnostic',ids:['27205'],pinDigest:V.REVERSE_SEARCH_DIAGNOSTIC_GRANT.pinDigest},pinsRead:null,now:Date.parse('2026-12-13T13:00:00.001Z')}).reason,'grant_expired','the delivered envelope expires at its stated instant');

// ===== 2. the pure decision: its own scope (exactly one id), then the same live pins =====
const PINS={schemaVersion:73,upstreamMode:'enforce',cooldownUntil:null,watchlistDue:false,syncSlotLive:false,syncMode:'cloudflare',syncEpoch:1,syncQuarantine:null,watchlistAuthority:{mode:'d1',generation:3,writes:'open'},ratingsPipeline:'idle',admission:{state:'d1',generation:2}};
const DIGEST='P0.'+'a'.repeat(32);
const pinsRead=(over={},digest=DIGEST)=>({ok:true,pins:{...PINS,...over},digest,unreadable:[]});
const GRANT={phase:'search_diagnostic',ids:['27205'],pinDigest:DIGEST,expiresAt:'2026-12-13T12:00:00.000Z'};
const REQUEST={phase:'search_diagnostic',ids:['27205'],pinDigest:DIGEST};
const decide=(over={})=>V.evaluateDiagnosticAuthorization({grant:GRANT,request:REQUEST,pinsRead:pinsRead(),now:NOW,...over});
assert.deepEqual(decide(),{ok:true});
for(const [grant,reason] of [
 [{...GRANT,phase:'phase1'},'grant_invalid'],[{...GRANT,ids:[]},'grant_invalid'],[{...GRANT,ids:['27205','603']},'grant_invalid'],[{...GRANT,ids:['x']},'grant_invalid'],
 [{...GRANT,pinDigest:7},'grant_invalid'],[{...GRANT,expiresAt:'nope'},'grant_invalid'],[[GRANT],'grant_invalid'],[{...GRANT,expiresAt:'2026-12-13T10:00:00.000Z'},'grant_expired'],
])assert.deepEqual(decide({grant}),{ok:false,reason},reason+JSON.stringify(grant));
// a Phase 1 grant never authorizes the diagnostic, and the diagnostic grant never authorizes Phase 1
assert.deepEqual(decide({grant:{phase:'phase1',ids:[...V.REVERSE_PHASE1_IDS],pinDigest:DIGEST,expiresAt:GRANT.expiresAt}}),{ok:false,reason:'grant_invalid'});
assert.equal(V.evaluateAuthorization({grant:GRANT,request:{phase:'phase1',ids:[...V.REVERSE_PHASE1_IDS],pinDigest:DIGEST},pinsRead:pinsRead(),now:NOW}).reason,'grant_invalid');
assert.equal(decide({request:{...REQUEST,phase:'phase1'}}).reason,'phase_not_authorized');
assert.equal(decide({request:{...REQUEST,ids:['603']}}).reason,'ids_not_authorized');
assert.equal(decide({request:{...REQUEST,ids:['27205','603']}}).reason,'ids_not_authorized');
assert.equal(decide({request:{...REQUEST,pinDigest:'P0.'+'b'.repeat(32)}}).reason,'pin_mismatch');
assert.equal(decide({pinsRead:null}).reason,'pins_unreadable');
for(const [over,reason] of [[{upstreamMode:'observe'},'cooldown_not_enforced'],[{cooldownUntil:NOW+1000},'upstream_cooldown'],[{watchlistDue:true},'yield_to_watchlist'],[{watchlistDue:null},'yield_to_watchlist'],[{syncSlotLive:true},'sync_busy'],
 [{syncQuarantine:'x'},'sync_quarantined'],[{syncMode:'external'},'sync_not_cloudflare'],[{watchlistAuthority:{mode:'d1',generation:3,writes:'held'}},'watchlist_writes_held'],[{watchlistAuthority:{mode:'epg',generation:3,writes:'open'}},'watchlist_owner_mismatch'],
 [{ratingsPipeline:'running'},'ratings_not_idle']])assert.equal(decide({pinsRead:pinsRead(over)}).reason,reason,reason);

// ===== 3. the structural observation: counts and classes only, labelled sizes, nothing from the page =====
{
 const markup=page(`<script>var x=1;</script><ul class="results"><li class="search-result -production"><div class="react-component poster" data-component-class="LazyPoster" data-item-link="/film/${CANARY}/" data-item-name="${CANARY}"></div><a href="/film/inception/">${CANARY}</a></li><li class="search-result"><div data-component-class="FilmPoster" data-target-link='/film/other-secret/'></div></li></ul><div data-component-class="weird name!"></div>`);
 const o=V.observeSearchStructure(markup);
 assert.equal(o.textLengthUtf16,markup.length);
 assert.equal(o.utf8BytesOfDecodedText,Buffer.byteLength(markup,'utf8'));
 assert.equal(o.completeMarkup,true);
 assert.equal(o.lazyPosterTags,1);
 assert.deepEqual(o.componentClasses,[{name:'LazyPoster',count:1},{name:'FilmPoster',count:1}],'only the fixed vocabulary is named, in a fixed order');
 assert.deepEqual([o.unknownComponentTags,o.unknownComponentDistinct],[1,1],'any other value is only counted');
 assert.equal(o.attributes['data-item-link'],1);assert.equal(o.attributes['data-target-link'],1);assert.equal(o.attributes['data-item-name'],1);assert.equal(o.attributes['data-film-slug'],0);
 assert.equal(o.filmHrefs,1);assert.equal(o.distinctFilmHrefs,1);assert.equal(o.searchResultItems,2);assert.equal(o.reactComponentTags,1);assert.equal(o.scriptTags,1);
 assert.equal(o.candidateCount,0,'the canary link is not a valid film path, so the transport grammar finds none');
 assert.equal(o.noResultsClass,false);assert.equal(o.noResultsPhrase,false);
 const text=JSON.stringify(o);
 for(const secret of [CANARY,'other-secret','inception','weird name'])assert.ok(!text.includes(secret),'no page text, slug or title is retained: '+secret);
 assert.equal(V.observeSearchStructure(page('<p class="no-results">There were no matches</p>')).noResultsClass,true);
 assert.equal(V.observeSearchStructure(page('<p>There were no matches for your search</p>')).noResultsPhrase,true);
 assert.deepEqual(V.observeSearchStructure(undefined).componentClasses,[]);
 // counts are capped, and the component list is bounded
 const many=V.observeSearchStructure('<div data-component-class="LazyPoster"></div>'.repeat(5)+Array.from({length:30},(_,i)=>`<div data-component-class="C${i}"></div>`).join(''));
 assert.deepEqual(many.componentClasses,[{name:'LazyPoster',count:5}]);assert.deepEqual([many.unknownComponentTags,many.unknownComponentDistinct],[30,30]);
 // a value shaped like a valid identifier, a slug or a token is upstream text: it is counted and NEVER retained, in any output shape
 const shaped=V.observeSearchStructure(`<div data-component-class="${CANARY}"></div><div data-component-class="film-slug-inception"></div><div data-component-class="tok_9f8e7d6c5b4a"></div>`);
 assert.deepEqual([shaped.unknownComponentTags,shaped.unknownComponentDistinct,shaped.componentClasses],[3,3,[]]);
 for(const secret of [CANARY,'film-slug-inception','tok_9f8e7d6c5b4a','Inception'])assert.ok(!JSON.stringify(shaped).includes(secret),'no raw attribute value survives: '+secret);
 // a client-rendered shell stays unknown: no result markers at all
 const shell=V.observeSearchStructure(page('<div id="app"></div><script src="/x.js"></script>'));
 assert.equal(shell.lazyPosterTags,0);assert.equal(shell.filmHrefs,0);assert.equal(shell.scriptTags,1);assert.equal(shell.candidateCount,0);
}
{
 const answer=(status,html,headers={},finalUrl=SEARCH)=>({kind:'response',status,html,headers:headersOf(headers),finalUrl});
 const ok=V.observeSearchCapture(answer(200,page('<div></div>'),{'content-type':'text/html; charset=utf-8'}),'27205');
 assert.equal(ok.capture,'complete');assert.equal(ok.urlClass,'exact_search');assert.equal(ok.contentType,'html');assert.equal(ok.redirect,'none');assert.equal(ok.challenge,false);
 assert.ok(!('bodyBytes' in ok),'the ambiguous UTF-16 length is not exposed under a byte name');
 assert.equal(ok.structure.textLengthUtf16,page('<div></div>').length);
 const redirect=V.observeSearchCapture(answer(302,'',{location:'/film/inception/'}),'27205');
 assert.equal(redirect.redirect,'film');assert.equal(redirect.capture,'incomplete');assert.equal(redirect.why,'status_302');
 assert.equal(V.observeSearchCapture(answer(302,'',{location:'https://letterboxd.com/tmdb/27205'}),'27205').redirect,'tmdb_import');
 assert.equal(V.observeSearchCapture(answer(302,'',{location:'https://evil.example/x'}),'27205').redirect,'other');
 assert.equal(V.observeSearchCapture(answer(429,''),'27205').capture,'unavailable');
 assert.equal(V.observeSearchCapture({kind:'failure',cause:'network',stop:true,reason:'yield_to_watchlist'},'27205').answerKind,'failure');
 const text=JSON.stringify(redirect);
 assert.ok(!text.includes('inception'),'the redirect target is a class, never a URL');
}

// ===== 4. the transport capture: exactly one physical GET of the exact search URL =====
function coordinatorStub({mode='enforce',cooling=false}={}){
 const calls={after:[],peek:0};
 return {calls,peek:async()=>{calls.peek++;return {mode,skip:cooling};},after:async(scope,answer)=>{calls.after.push([scope,answer.status]);return null;},fetch:async()=>{throw new Error('unused');},guard:send=>send};
}
const rawDb={prepare:sql=>{const first=async()=>/upstream_coordination/.test(sql)?{mode:'enforce'}:null;return {first,bind:()=>({first})};}};
function world(handler){
 const calls=[];
 return {calls,fetchImpl:async(url,init={})=>{calls.push({url:String(url),init});return handler(String(url),calls.length);}};
}
const transportOf=(w,over={})=>createReverseTransport({authorized:true,allowImport:false,fetchImpl:w.fetchImpl,coordinator:coordinatorStub(),env:{DB:rawDb},yieldToWatchlist:async()=>false,...over});
{
 const w=world(()=>response(200,page('<div data-component-class="LazyPoster" data-item-link="/film/inception/"></div>')));
 const answer=await transportOf(w).captureSearch({tmdb:'27205'});
 assert.equal(w.calls.length,1,'one physical GET: the candidate is NOT followed');
 assert.equal(w.calls[0].url,SEARCH);assert.equal(w.calls[0].init.redirect,'manual');assert.deepEqual(Object.keys(w.calls[0].init.headers),['Accept']);
 assert.equal(answer.kind,'response');assert.equal(answer.status,200);assert.equal(answer.finalUrl,SEARCH);
}
{
 // a redirect is returned as received and never followed (not even to a film landing), and a redirect into /tmdb/ is never requested
 for(const location of ['/film/inception/','https://letterboxd.com/tmdb/27205','https://boxd.it/abc','https://evil.example/x']){
  const w=world(()=>response(302,'',{location}));
  const answer=await transportOf(w).captureSearch({tmdb:'27205'});
  assert.equal(w.calls.length,1,location);assert.equal(answer.kind,'response');assert.equal(answer.status,302);
 }
}
{
 // no known-landing lookup is ever made, even when one is injected
 let looked=0;
 const w=world(()=>response(200,page('')));
 await transportOf(w,{knownLanding:async()=>{looked++;return {path:'/film/x/'};}}).captureSearch({tmdb:'27205'});
 assert.equal(looked,0);assert.equal(w.calls.length,1);
 // disabled, invalid ids and non-numeric input never send
 const quiet=world(()=>response(200,''));
 assert.equal((await createReverseTransport({authorized:false,fetchImpl:quiet.fetchImpl}).captureSearch({tmdb:'27205'})).kind,'failure');
 for(const bad of ['0','abc','27205/../x',27205.5,null,undefined,'1234567890123'])assert.equal((await transportOf(quiet).captureSearch({tmdb:bad})).kind,'failure',String(bad));
 assert.equal(quiet.calls.length,0);
 assert.equal((await transportOf(quiet).captureSearch({tmdb:27205})).kind,'response','a numeric id is the same id');
}
{
 // gates are unchanged: priority, cooldown mode and an active cooldown stop before the send
 const w=world(()=>response(200,page('')));
 assert.equal((await transportOf(w,{yieldToWatchlist:async()=>true}).captureSearch({tmdb:'27205'})).reason,'yield_to_watchlist');
 assert.equal((await transportOf(w,{yieldToWatchlist:async()=>{throw new Error('x');}}).captureSearch({tmdb:'27205'})).reason,'yield_to_watchlist');
 assert.equal((await transportOf(w,{env:{DB:{prepare:sql=>{const first=async()=>/upstream_coordination/.test(sql)?{mode:'observe'}:null;return {first,bind:()=>({first})};}}}}).captureSearch({tmdb:'27205'})).reason,'cooldown_not_enforced');
 assert.equal(w.calls.length,0,'a refused gate sends nothing');
}
{
 // a signal is recorded once and never followed
 const coordinator=coordinatorStub();
 const w=world(()=>response(429,'',{'retry-after':'60'}));
 const answer=await transportOf(w,{coordinator}).captureSearch({tmdb:'27205'});
 assert.equal(answer.status,429);assert.equal(w.calls.length,1);assert.deepEqual(coordinator.calls.after,[['letterboxd',429]]);
}

{
 // a body cut at the byte cap or unreadable is a typed nonterminal failure, never a captured page: no structure is retained from a partial body
 const big=page('<div data-component-class="LazyPoster" data-item-link="/film/inception/"></div>'+'x'.repeat(5000));
 const truncated=await transportOf(world(()=>response(200,big)),{maxBytes:1000}).captureSearch({tmdb:'27205'});
 assert.deepEqual([truncated.kind,truncated.reason],['failure','body_truncated']);
 const unreadable=await transportOf(world(()=>({status:200,headers:headersOf({}),body:null,text:async()=>{throw new Error('read');}}))).captureSearch({tmdb:'27205'});
 assert.deepEqual([unreadable.kind,unreadable.reason],['failure','body_unreadable']);
 for(const answer of [truncated,unreadable]){
  const seen=V.observeSearchCapture(answer,'27205');
  assert.equal(seen.capture,'unavailable');assert.ok(!('structure' in seen),'a failed read keeps no structure');
 }
}

// ===== 5a. a failed capture is a typed `failed` outcome through the REAL composition (the production byte cap, a throwing body read, a rejected fetch, a timeout), never `captured` =====
{
 const composeReal=w=>({env:{DB:rawDb},ids:['27205'],fetchImpl:w.fetchImpl,coordinator:coordinatorStub(),yieldToWatchlist:async()=>false,recheckPins:async()=>({ok:true})});
 const failed=async(label,w,cause,reason)=>{
  const out=await V.runSearchDiagnostic(composeReal(w));
  assert.equal(out.ok,true,label);assert.equal(out.outcome,'failed',label);assert.equal(out.stopped,null,label);
  assert.deepEqual(out.failure,{cause,reason},label);
  assert.equal(w.calls.length,1,label+': one physical request, no retry');
  assert.deepEqual(out.requests,{preflight:{total:0},transport:{total:1,search:1,shortlink:0,film:0,tmdb_import:0,other:0}},label);
  assert.ok(!('structure' in out.observation),label+': no structural result from a failed capture');
  assert.equal(out.observation.capture,'unavailable',label);
 };
 // over the production cap (2 MiB): a body cut at the cap
 await failed('over-cap',world(()=>response(200,page('<div data-component-class="LazyPoster" data-item-link="/film/inception/"></div>')+'x'.repeat(2*1024*1024+10))),'network','body_truncated');
 await failed('unreadable',world(()=>({status:200,headers:headersOf({}),body:null,text:async()=>{throw new Error('read');}})),'network','body_unreadable');
 await failed('rejected fetch',world(()=>{throw new Error('connection reset');}),'network',null);
 await failed('timeout',world(()=>{throw Object.assign(new Error('timed out'),{name:'TimeoutError'});}),'timeout',null);
 // a legitimate 3xx is still a capture, and received-but-incomplete markup is a capture whose `capture` says so
 let w=world(()=>response(302,'',{location:'/film/inception/'}));
 let out=await V.runSearchDiagnostic(composeReal(w));
 assert.deepEqual([out.outcome,out.failure,w.calls.length],['captured',null,1]);
 w=world(()=>response(200,'<html><body><div data-component-class="LazyPoster" data-item-link="/film/inception/"></div>'));
 out=await V.runSearchDiagnostic(composeReal(w));
 assert.deepEqual([out.outcome,out.observation.capture,out.observation.why],['captured','incomplete','incomplete_markup']);
 // a shape-valid component-class value is never retained, through the composition result
 w=world(()=>response(200,page(`<div data-component-class="${CANARY}"></div><div data-component-class="LazyPoster" data-item-link="/film/inception/"></div>`)));
 out=await V.runSearchDiagnostic(composeReal(w));
 assert.equal(out.outcome,'captured');assert.deepEqual(out.observation.structure.componentClasses,[{name:'LazyPoster',count:1}]);assert.equal(out.observation.structure.unknownComponentTags,1);
 assert.ok(!JSON.stringify(out).includes(CANARY),'the canary copied into a component-class value does not survive the composition result');
}

// ===== 5. the composition: one send at most, no preflight, typed final stops =====
const compose=(w,over={})=>({env:{DB:rawDb},ids:['27205'],fetchImpl:w.fetchImpl,coordinator:coordinatorStub(),yieldToWatchlist:async()=>false,recheckPins:async()=>({ok:true}),...over});
{
 const w=world(()=>response(200,page('<div data-component-class="LazyPoster" data-item-link="/film/inception/"></div>'),{'content-type':'text/html'}));
 const out=await V.runSearchDiagnostic(compose(w));
 assert.equal(out.ok,true);assert.equal(out.outcome,'captured');assert.equal(out.stopped,null);assert.equal(out.tmdb,'27205');
 assert.deepEqual(out.requests,{preflight:{total:0},transport:{total:1,search:1,shortlink:0,film:0,tmdb_import:0,other:0}});
 assert.deepEqual(w.calls.map(call=>call.url),[SEARCH],'exactly the exact search URL: no TMDB host, no /tmdb/, no film landing');
 assert.equal(out.observation.candidateCount,1);assert.equal(out.observation.structure.lazyPosterTags,1);
 assert.ok(!JSON.stringify(out).includes(CANARY)&&!JSON.stringify(out).includes('inception'),'the composition result retains no page text or slug');
}
{
 // an incomplete composition refuses before any effect; an id set other than exactly one id refuses before any effect
 const w=world(()=>response(200,page('')));
 for(const missing of ['env','fetchImpl','coordinator','yieldToWatchlist','recheckPins']){
  const out=await V.runSearchDiagnostic({...compose(w),[missing]:undefined});
  assert.equal(out.ok,false);assert.equal(out.reason,'composition_incomplete',missing);
 }
 for(const ids of [[],['27205','603'],['x'],'27205',null])assert.equal((await V.runSearchDiagnostic(compose(w,{ids}))).reason,'ids_not_authorized',JSON.stringify(ids));
 assert.equal(w.calls.length,0);
}
{
 // a changed or unreadable pin stops before the send
 for(const recheckPins of [async()=>({ok:false,reason:'pin_mismatch'}),async()=>{throw new Error('x');},async()=>null]){
  const w=world(()=>response(200,page('')));
  const out=await V.runSearchDiagnostic(compose(w,{recheckPins}));
  assert.equal(out.outcome,'stopped');assert.match(out.stopped.reason,/^pins_changed:/);assert.equal(w.calls.length,0);assert.equal(out.requests.transport.total,0);
 }
}
{
 // typed stops are final: priority, a signal, a body-only challenge; a redirect is a capture, never followed
 let w=world(()=>response(200,page('')));
 let out=await V.runSearchDiagnostic(compose(w,{yieldToWatchlist:async()=>true}));
 assert.equal(out.outcome,'stopped');assert.equal(out.stopped.reason,'yield_to_watchlist');assert.equal(w.calls.length,0);
 w=world(()=>response(429,''));
 const coordinator=coordinatorStub();
 out=await V.runSearchDiagnostic(compose(w,{coordinator}));
 assert.equal(out.outcome,'stopped');assert.equal(out.stopped.reason,'signal');assert.equal(w.calls.length,1);assert.deepEqual(coordinator.calls.after,[['letterboxd',429]]);
 w=world(()=>response(302,'',{location:'/film/inception/'}));
 out=await V.runSearchDiagnostic(compose(w));
 assert.equal(out.outcome,'captured');assert.equal(out.observation.redirect,'film');assert.equal(w.calls.length,1,'the redirect target is never requested');
 assert.equal(out.requests.transport.total,1);
}
{
 // the physical boundary itself refuses a second send, whatever calls it: a recorder wrapped around the injected fetch sees one request even if the transport were driven twice
 const w=world(()=>response(200,page('')));
 let sent=0;
 const fetchImpl=async(...args)=>{sent++;return w.fetchImpl(...args);};
 const out=await V.runSearchDiagnostic(compose(w,{fetchImpl}));
 assert.equal(sent,1);assert.equal(out.requests.transport.total,1);
}
{
 // one deadline: an already exhausted budget sends nothing
 const w=world(()=>response(200,page('')));
 const out=await V.runSearchDiagnostic(compose(w,{endsAt:Date.now()-1}));
 assert.equal(out.outcome,'stopped');assert.equal(out.stopped.reason,'composition_deadline_exceeded');assert.equal(w.calls.length,0);
 // a hanging send never completes past the budget
 const hang=world(()=>new Promise(()=>{}));
 const late=await V.runSearchDiagnostic(compose(hang,{totalMs:60}));
 assert.equal(late.outcome,'stopped');assert.equal(late.stopped.reason,'composition_deadline_exceeded');assert.equal(hang.calls.length,1);
}
{
 // a misbehaving guard that tries to send TWICE: the physical boundary of the composition refuses the second send, so the network sees one request
 const w=world(()=>response(200,page('')));
 const coordinator={...coordinatorStub(),guard:send=>async(url,init)=>{try{await send(url,init);}catch{/* first outcome ignored */}return send(url,init);}};
 const out=await V.runSearchDiagnostic(compose(w,{coordinator}));
 assert.equal(w.calls.length,1,'the second physical send is refused');
 assert.equal(out.requests.transport.total,1);
}
console.log('letterboxd-reverse-search-diagnostic: ok');
