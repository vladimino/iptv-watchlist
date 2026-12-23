// AIR-951 (ADR 0260, option B, DORMANT) through the REAL slot: the bundled Worker runs whole Letterboxd Sync slots (real Diary entry point, real Watchlist phase and repository, real shared `UpstreamCooldown`
// in `enforce`) on the migrated D1 including the resource-class carrier (migration 0083), with the owner switch `on`. A Diary page-1 challenge writes only the `letterboxd:diary` class row; the same slot's Watchlist phase is
// then SENT (and is a genuine snapshot), the Diary and every general URL stay blocked, a later actual Watchlist 429 escalates (general row, switch revoked), and the next slot is gated by the general row.
// It proves nothing about the real Letterboxd (the fake answers) and is not evidence that the resources are independent. Offline: no network, no Cloudflare, no production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';
import {webcrypto} from 'node:crypto';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {makeBucket,diaryPage,diaryRow} from './ratings-harness.mjs';
import {feedOfPage,seedDiaryFilms} from './letterboxd-feed-fixture.mjs';
import {POST_G1_CAPTURE_SQL} from './personal-g1-numbered.mjs';
import {workerBundle} from './worker-bundle.mjs';

const T=s=>Date.parse(s);
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-lbbundle-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
// Build into a private copy of the worker bundle: the same build script, its own output directory is not configurable, so build in place (atomic) and read the result.
const WB=workerBundle();
const source=fs.readFileSync(WB.index,'utf8');

const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')+'\n'+POST_G1_CAPTURE_SQL; // the real chain includes the carrier, migration 0083
// AIR-558: the facts reader's view-index version token (viewIndexD1Version) reads both domain markers, so the stand-in runs the prediction domain in d1 as production does.
const file=path.join(root,'db.sqlite');
{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain+"\nUPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;\nUPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;\nUPDATE metadata_cache_authority SET mode='d1' WHERE id=1;UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;"});assert.equal(r.status,0,r.stderr);}
const db=d1Standin(file,{batchMeta:true});
seedDiaryFilms(db,['f0','f3']);

// A fake Letterboxd: a watchlist of `list` ids in pages of 3.
let list=['f0','f1','f2','f3'];
const poster=id=>`<div data-component-class="LazyPoster" data-item-name="Film ${id} (2001)" data-item-link="/film/${id}/" data-postered-identifier='{"lid":"${id}"}'></div>`;
const page=n=>{const per=3,items=list.slice((n-1)*per,n*per),last=n*per>=list.length;return `<span class="js-watchlist-count">${list.length}</span>${items.map(poster).join('')}${last?'':`<a class="next" href="/demo-user/watchlist/page/${n+1}/">Next</a>`}`;};
const fetched=[];
const fakeFetch=async url=>{fetched.push(String(url));if(/\/demo-user\/rss\//.test(String(url)))return new Response(feedOfPage(diaryPage([diaryRow('f0',8,'2026-11-20','100001'),diaryRow('f3',8,'2026-11-19','100002')],false),'demo-user'),{status:200});const m=/\/demo-user\/watchlist\/(?:page\/(\d+)\/)?$/.exec(String(url));if(!m)return new Response('not found',{status:404});return new Response(page(Number(m[1]||1)),{status:200});};

const bucket=makeBucket();
const env={DB:db,BUCKET:bucket,LETTERBOXD_USERNAME:'demo-user',EPG_XML_URL:'https://epg.test/x.xml',METADATA_CACHE_DB_OPTIONAL:'standin'};
const wf={instances:new Map(),created:[],async create({id,params}){if(this.instances.has(id))throw new Error('already exists');this.instances.set(id,{status:'running',params});this.created.push(id);},async get(id){if(!this.instances.has(id))throw new Error('not found');return {status:async()=>({status:this.instances.get(id).status})};}};
env.LETTERBOXD_WORKFLOW=wf;
// The Worker's own clock reads (`Date.now()`, `new Date()`) are frozen before every fixed time of this test, so the result does not depend on the day it runs (it once failed the moment the wall clock passed the fixed 2026-11-21 slot times).
let FROZEN=Date.parse('2026-11-21T00:00:00Z');
const FrozenDate=class extends Date{constructor(...args){super(...(args.length?args:[FROZEN]));}static now(){return FROZEN;}};
const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date:FrozenDate,Intl,Map,Set,JSON,Math,TextEncoder,TextDecoder,Uint8Array,atob,btoa,encodeURIComponent,decodeURIComponent,structuredClone,crypto:webcrypto,setTimeout,clearTimeout,console:{log(){},error:(...a)=>process.stderr.write(a.join(' ')+'\n'),warn(){}},ASSETS:{},fetch:fakeFetch});
vm.runInContext(source.replace(/export \{[^}]+\};/g,'').replace('export default','globalThis.worker=').replace('export const DiscoveryContinuation','const DiscoveryContinuation'),context);
const run=code=>vm.runInContext(code,context);
const G=name=>run(name);

// 1. The bundle has the ports and the control plane; the Watchlist phase and the three effect writers are the real ones.
assert.equal(typeof G('letterboxdPorts'),'function');
const ports=G('letterboxdPorts')(env);
assert.deepEqual(Object.keys(ports).sort(),['effects','handover','handoverGuards','mirror','ratings','reconcile','watchlist'],'every phase has a real adapter, the handover proof is read from live state and pinned at the commit, and the causal effects are read');
assert.equal(typeof ports.watchlist.run,'function');
const LetterboxdSync=G('LetterboxdSync');
// Supported ratings storage (version 2 queue and a merge-form Diary cursor), seeded into the D1-owned ratings documents exactly as a migrated production store holds them.
context.__env=env;
await run("LetterboxdRatings.writeDocument(__env,'enrichment/removal-rating-lookups.json',null,{schemaVersion:2,films:{},droppedRefs:0,migratedAt:'2026-10-31T00:00:00.000Z'})");
await run("LetterboxdRatings.writeDocument(__env,'letterboxd/diary/state.json',null,{schemaVersion:2,coverage:{newestWatchedDate:null,oldestWatchedDate:null,reachedEnd:false},resumePage:null,writer:{runId:'ratings-storage-migrate',step:'migrate'}})");
const step={async do(name,fn){return fn();},async sleepUntil(){}};

// ---- the isolated cascade -------------------------------------------------------------------------------------------------------------------------------------------------------
db.sql("INSERT INTO letterboxd_sync_mode (id,mode,epoch,changed_at,revision,write_id) VALUES (1,'cloudflare',1,'2026-11-21T09:39:00.000Z',1,'w')");
db.sql("INSERT INTO upstream_coordination (id, mode, revision, updated_at, resource_isolation) VALUES (1, 'enforce', 1, 0, 'on')");
const challengeAnswer=()=>new Response('<html><title>Just a moment...</title></html>',{status:403,headers:{'cf-mitigated':'challenge'}});
let diaryAnswer=null,watchlistAnswer=null;
const baseFetch=fakeFetch;
context.fetch=async(url,init)=>{
 const text=String(url);
 // A real fetch answers with the FINAL url (`Response.url`); the fake sets it the same way, so the request-bound context sees the same URL as the request (ADR 0260 decision 3).
 const answered=response=>{Object.defineProperty(response,'url',{value:text});Object.defineProperty(response,'redirected',{value:false});return response;};
 if(/\/demo-user\/rss\//.test(text)&&diaryAnswer){fetched.push(text);return answered(diaryAnswer());}
 if(/\/demo-user\/watchlist\//.test(text)&&watchlistAnswer){fetched.push(text);return answered(watchlistAnswer());}
 return answered(await baseFetch(url,init));
};
async function slot(now){
 FROZEN=now+60000;
 const started=await LetterboxdSync.ensure(env,{now});
 const result=await LetterboxdSync.run(env,{slotKey:started.slot,series:0,epoch:1},step,{now:()=>now+60000,ports});
 return {started,result};
}
const slotRow=key=>db.sql("SELECT status, ratings_outcome AS r, watchlist_outcome AS w FROM letterboxd_slot WHERE slot_key='"+key+"'")[0];
const cooldown=()=>db.sql('SELECT scope, until_at, reason, retry_after_s, set_by, updated_at FROM upstream_cooldown ORDER BY scope');
const control=()=>db.sql('SELECT mode, revision, resource_isolation FROM upstream_coordination')[0];
const current=()=>db.sql('SELECT version, film_count, last_success_at, last_attempt_at, last_attempt_outcome FROM watchlist_current')[0];
const watchlistEvent=key=>JSON.parse(db.sql("SELECT payload_json FROM letterboxd_slot_event WHERE slot_key='"+key+"' AND type='watchlist'")[0].payload_json);
const plain=value=>JSON.parse(JSON.stringify(value??null)); // the model comes from the bundle's realm
const WL_URL='https://letterboxd.com/demo-user/watchlist/',DIARY_URL='https://letterboxd.com/demo-user/rss/';
const wlRequests=()=>fetched.filter(u=>/\/demo-user\/watchlist\//.test(u)).length;
const diaryRequests=()=>fetched.filter(u=>/\/demo-user\/rss\//.test(u));
run('CanonicalRatedAdmission.ratedAdmissionWriterOpen=async()=>false');

// 1. a healthy slot: version 1, 4 films, no cooldown row
const S1=T('2026-11-21T09:41:00Z'),S2=T('2026-11-21T15:41:00Z'),S3=T('2026-11-21T21:41:00Z');
{
 const r=await slot(T('2026-11-21T09:40:00Z'));
 assert.equal(r.result.reason,'complete'); assert.equal(slotRow('2026-11-21T1030').w,'committed');
 assert.deepEqual([current().version,current().film_count],[1,4]); assert.deepEqual(cooldown(),[]);
}

// 2. the Diary page 1 is challenged at 15:41: ONLY the class row is written; the same slot's Watchlist phase is SENT and commits a genuine new snapshot (the benefit of the accepted design, conditional on the switch)
{
 fetched.length=0; diaryAnswer=challengeAnswer; list=['f0','f1','f2','f9'];
 await slot(T('2026-11-21T15:40:00Z'));
 assert.deepEqual(diaryRequests(),[DIARY_URL],'the Diary page 1 was requested once and answered with the challenge');
 const rows=cooldown(); assert.equal(rows.length,1,'one row, no general row');
 assert.deepEqual([rows[0].scope,rows[0].reason,rows[0].retry_after_s],['letterboxd:diary','challenge',null]); assert.match(String(rows[0].set_by),/diary/i);
 assert.equal(rows[0].until_at,S2+900000,'the default 15 minute window');
 assert.ok(wlRequests()>=1,'the Watchlist request WAS sent: the class row does not block it (R1: a request today\'s general guard would have skipped)');
 assert.deepEqual(slotRow('2026-11-21T1630'),{status:'finished',r:'blocked',w:'committed'},'Diary blocked, Watchlist a genuine commit');
 assert.deepEqual([current().version,current().film_count],[2,4],'a new genuine snapshot'); assert.equal(current().last_success_at,new Date(S2).toISOString());
 const model=await LetterboxdSync.readModel(env,{now:T('2026-11-21T15:50:00Z')});
 assert.deepEqual([model.sources.ratings.lastOutcome,model.sources.ratings.reason],['blocked','challenge']);
 assert.equal(model.sources.watchlist.lastOutcome,'committed'); assert.notEqual(model.sources.watchlist.reason,'upstream_cooldown');
 assert.equal(watchlistEvent('2026-11-21T1630').outcome,'committed');
 assert.deepEqual(control(),{mode:'enforce',revision:1,resource_isolation:'on'},'a class write does not touch the control row');
}
const classRow=cooldown()[0];

// 3. INSIDE the window (15:50): the Diary page and a general URL are skipped with no request, the Watchlist is not; a skip rewrites nothing
{
 FROZEN=T('2026-11-21T15:50:00Z'); fetched.length=0;
 const code=url=>run("getHTML('"+url+"',upstreamCoordinator(__env,'probe')).then(()=>'page',e=>e.code+':'+e.key+':'+e.reason)");
 assert.equal(await code(DIARY_URL),'upstream_cooldown:letterboxd:diary:challenge');
 assert.equal(await code('https://letterboxd.com/film/f0/'),'upstream_cooldown:letterboxd:diary:challenge','a general URL is blocked by the class row');
 assert.equal(await code('https://boxd.it/abc'),'upstream_cooldown:letterboxd:diary:challenge');
 assert.equal(fetched.length,0,'no request was sent');
 assert.notEqual(await code(WL_URL),'upstream_cooldown:letterboxd:diary:challenge','the Watchlist URL is sent'); assert.equal(wlRequests(),1);
 assert.deepEqual(cooldown(),[classRow],'the class row is byte for byte the same');
}

// 4. ESCALATION: a Watchlist 429 (Retry-After 90) while the Diary class row is active writes the general row folded with the class deadline and revokes the switch durably
{
 FROZEN=T('2026-11-21T15:51:00Z'); fetched.length=0; watchlistAnswer=()=>new Response('',{status:429,headers:{'Retry-After':'90'}});
 const out=await run("getHTML('"+WL_URL+"',upstreamCoordinator(__env,'letterboxd-watchlist-scan')).then(()=>'page',e=>e.message)");
 assert.match(out,/429/);
 const rows=cooldown(); assert.deepEqual(rows.map(r=>r.scope),['letterboxd','letterboxd:diary']);
 assert.equal(rows[0].until_at,S2+900000,'general = MAX(429 deadline 15:52:30, class deadline 15:56:00)'); assert.equal(rows[0].reason,'challenge','the longest deadline (the class row) keeps its reason and provenance');
 assert.deepEqual(control(),{mode:'enforce',revision:2,resource_isolation:'off'},'the switch is revoked durably');
 assert.deepEqual(rows[1],classRow,'the class row is untouched');
}

// 5. after both expired (21:40): the Diary is healthy; a later challenge writes the GENERAL row only, because the switch stayed revoked
{
 watchlistAnswer=null; diaryAnswer=null; fetched.length=0;
 await slot(T('2026-11-21T21:40:00Z'));
 assert.equal(slotRow('2026-11-21T2230').r,'finished'); assert.equal(slotRow('2026-11-21T2230').w,'no_change');
 diaryAnswer=challengeAnswer; fetched.length=0;
 await slot(T('2026-11-22T03:40:00Z'));
 const rows=cooldown(); assert.deepEqual(rows.map(r=>r.scope),['letterboxd','letterboxd:diary'],'no new class row');
 assert.equal(rows[0].reason,'challenge'); assert.equal(rows[0].until_at,T('2026-11-22T03:41:00Z')+900000);
 assert.equal(wlRequests(),0,'with the switch off and a general row the Watchlist is skipped again: today\'s behaviour is the fallback');
}

// 6. block metadata {key, reason, until} on the real slot Event and the read model: the GENERAL skip of the slot above
const GENERAL_UNTIL=new Date(T('2026-11-22T03:41:00Z')+900000).toISOString();
{
 const event=watchlistEvent('2026-11-22T0430');
 assert.deepEqual([event.outcome,event.reason],['rate_limited','upstream_cooldown'],'the outcome reason stays the skip category');
 assert.deepEqual(plain(event.block),{key:'letterboxd',reason:'challenge',until:GENERAL_UNTIL},'the actual guard row: key, its own reason, its deadline');
 const model=await LetterboxdSync.readModel(env,{now:T('2026-11-22T03:50:00Z')});
 assert.equal(model.sources.watchlist.reason,'upstream_cooldown');
 assert.deepEqual(plain(model.sources.watchlist.block),{key:'letterboxd',reason:'challenge',until:GENERAL_UNTIL},'the read model pairs the block with the same attempt');
 // an Event stamped at another time than the reported attempt (a stale or foreign pairing) must NOT supply the block
 db.sql("UPDATE letterboxd_slot_event SET payload_json=json_set(payload_json,'$.at','2026-11-22T03:30:00.000Z') WHERE slot_key='2026-11-22T0430' AND type='watchlist'");
 const newer=await LetterboxdSync.readModel(env,{now:T('2026-11-22T03:50:00Z')});
 assert.equal(newer.sources.watchlist.block??null,null,'a mismatched attempt leaves the block unknown');
}

// 7. the LOCAL (class) skip: an active class row skips only the Diary page, with its own key and reason; the Watchlist is sent and the Event carries no Watchlist block
{
 const until=T('2026-11-22T09:30:00Z')+3600000;
 db.sql("INSERT INTO upstream_cooldown (scope, until_at, reason, retry_after_s, set_by, updated_at) VALUES ('letterboxd:diary', "+until+", 'challenge', NULL, 'diary-old', "+T('2026-11-22T09:00:00Z')+") ON CONFLICT(scope) DO UPDATE SET until_at=excluded.until_at, reason=excluded.reason, set_by=excluded.set_by, updated_at=excluded.updated_at");
 diaryAnswer=null; watchlistAnswer=null; fetched.length=0;
 await slot(T('2026-11-22T09:40:00Z'));
 assert.equal(diaryRequests().length,0,'the class row skipped the Diary page: no request');
 const ratings=JSON.parse(db.sql("SELECT payload_json FROM letterboxd_slot_event WHERE slot_key='2026-11-22T1030' AND type='ratings'")[0].payload_json);
 assert.deepEqual([ratings.outcome,ratings.reason],['rate_limited','upstream_cooldown']);
 assert.deepEqual(plain(ratings.block),{key:'letterboxd:diary',reason:'challenge',until:new Date(until).toISOString()},'exact key, reason and expiry of the local row');
 assert.equal(watchlistEvent('2026-11-22T1030').block??null,null,'a committed/no_change Watchlist carries no block');
 assert.ok(wlRequests()>=1,'the Watchlist was sent (the class row does not block it)');
 const model=await LetterboxdSync.readModel(env,{now:T('2026-11-22T09:50:00Z')});
 assert.deepEqual(plain(model.sources.ratings.block),{key:'letterboxd:diary',reason:'challenge',until:new Date(until).toISOString()});
 assert.equal(model.sources.watchlist.block??null,null);
}
console.log('letterboxd-sync-resource-class: ok');
