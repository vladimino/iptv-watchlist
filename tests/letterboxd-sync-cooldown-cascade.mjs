// AIR-951 stage 1 (cascade regression through the REAL slot): the bundled Worker runs whole Letterboxd Sync slots (real `letterboxdPorts`, real Diary entry point `LetterboxdRatings`/`LetterboxdDiary`, real Watchlist phase and
// `WatchlistD1` repository, real shared `UpstreamCooldown` in `enforce` on the same migrated D1) against a fake Letterboxd. It characterizes TODAY's contract (ADR 0211 decision 5, ADR 0207 decision 7: one `letterboxd` scope):
// a Diary page-1 challenge writes the shared row and the same slot's Watchlist phase is then skipped with no Watchlist request, an unchanged last genuine snapshot, and a persisted `rate_limited` outcome that is told apart from a
// real Watchlist 429. It does not claim the cascade is right and proves nothing about the real Letterboxd or the Watchlist's own availability. Offline: no network, no Cloudflare, no production.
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

const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')+'\n'+POST_G1_CAPTURE_SQL;
// AIR-558: the facts reader's view-index version token (viewIndexD1Version) reads both domain markers, so the stand-in runs the prediction domain in d1 as production does.
const file=path.join(root,'db.sqlite');
{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain+"\nUPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;\nUPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;\nUPDATE metadata_cache_authority SET mode='d1' WHERE id=1;UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;"});assert.equal(r.status,0,r.stderr);}
const db=d1Standin(file);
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

// ---- the cascade -----------------------------------------------------------------------------------------------------------------------------------------------------------------
db.sql("INSERT INTO letterboxd_sync_mode (id,mode,epoch,changed_at,revision,write_id) VALUES (1,'cloudflare',1,'2026-11-21T09:39:00.000Z',1,'w')");
db.sql("INSERT INTO upstream_coordination (id, mode, revision, updated_at) VALUES (1, 'enforce', 1, 0)");
const challengeAnswer=()=>new Response('<html><title>Just a moment...</title></html>',{status:403,headers:{'cf-mitigated':'challenge'}});
let diaryAnswer=null,watchlistAnswer=null;
const baseFetch=fakeFetch;
context.fetch=async(url,init)=>{
 const text=String(url);
 if(/\/demo-user\/rss\//.test(text)&&diaryAnswer){fetched.push(text);return diaryAnswer();}
 if(/\/demo-user\/watchlist\//.test(text)&&watchlistAnswer){fetched.push(text);return watchlistAnswer();}
 return baseFetch(url,init);
};
async function slot(now){
 FROZEN=now+60000; // the Worker's clock (Date.now in the coordinator) is the slot's own injected clock, so expiries are exact relative to the actual challenge time
 const started=await LetterboxdSync.ensure(env,{now});
 const result=await LetterboxdSync.run(env,{slotKey:started.slot,series:0,epoch:1},step,{now:()=>now+60000,ports});
 return {started,result};
}
const slotRow=key=>db.sql("SELECT status, ratings_outcome AS r, watchlist_outcome AS w FROM letterboxd_slot WHERE slot_key='"+key+"'")[0];
const cooldown=()=>db.sql('SELECT scope, until_at, reason, retry_after_s, set_by, updated_at FROM upstream_cooldown');
const current=()=>db.sql('SELECT version, film_count, last_success_at, last_attempt_at, last_attempt_outcome FROM watchlist_current')[0];
const watchlistEvent=key=>JSON.parse(db.sql("SELECT payload_json FROM letterboxd_slot_event WHERE slot_key='"+key+"' AND type='watchlist'")[0].payload_json);
const WL_URL='https://letterboxd.com/demo-user/watchlist/',DIARY_URL='https://letterboxd.com/demo-user/rss/';
const wlRequests=()=>fetched.filter(u=>/\/demo-user\/watchlist\//.test(u)).length;
const diaryRequests=()=>fetched.filter(u=>/\/demo-user\/rss\//.test(u));
run('CanonicalRatedAdmission.ratedAdmissionWriterOpen=async()=>false');

// 1. a healthy slot: the last GENUINE Watchlist success (version 1, 4 films) and no cooldown
const S1=T('2026-11-21T09:41:00Z'),S2=T('2026-11-21T15:41:00Z'),S3=T('2026-11-21T21:41:00Z');
{
 const r=await slot(T('2026-11-21T09:40:00Z'));
 assert.equal(r.result.reason,'complete'); assert.equal(slotRow('2026-11-21T1030').w,'committed');
 assert.deepEqual([current().version,current().film_count],[1,4]); assert.deepEqual(cooldown(),[]);
 assert.equal(current().last_success_at,new Date(S1).toISOString());
}
const GENUINE='id, version, snapshot_id, list_sha256, film_count, last_success_at, last_success_run, last_success_slot';
const snapshotBefore=JSON.stringify(db.sql('SELECT '+GENUINE+' FROM watchlist_current'));

// 2. the Diary page 1 is challenged at 15:41 (the real Diary entry point): the shared row is written by the Diary with the exact default window (900 s, no Retry-After) and the same slot's Watchlist phase is skipped
{
 fetched.length=0; diaryAnswer=challengeAnswer; list=['f0','f1','f2','f9'];
 await slot(T('2026-11-21T15:40:00Z'));
 assert.deepEqual(diaryRequests(),[DIARY_URL],'the actual first Diary URL was requested exactly once and answered with the challenge');
 const rows=cooldown(); assert.equal(rows.length,1);
 assert.deepEqual([rows[0].scope,rows[0].reason,rows[0].retry_after_s],['letterboxd','challenge',null]); assert.match(String(rows[0].set_by),/diary/i,'the Diary wrote the shared row');
 assert.equal(rows[0].until_at,S2+900000,'expiry = the challenge time + the default 15 minute window'); assert.equal(rows[0].updated_at,S2);
 assert.equal(wlRequests(),0,'TODAY the Watchlist phase sends no request of its own while the Diary cooldown is enforced');
 assert.deepEqual(slotRow('2026-11-21T1630'),{status:'finished',r:'blocked',w:'rate_limited'},'the persisted slot: Diary blocked, Watchlist rate_limited');
 const model=await LetterboxdSync.readModel(env,{now:T('2026-11-21T15:50:00Z')});
 assert.deepEqual([model.sources.ratings.lastOutcome,model.sources.ratings.reason],['blocked','challenge']);
 assert.deepEqual([model.sources.watchlist.lastOutcome,model.sources.watchlist.reason],['rate_limited','upstream_cooldown'],'the reason names the cooldown, not a Watchlist 429');
 assert.equal(model.sources.watchlist.lastSuccessAt,new Date(S1).toISOString(),'last genuine Watchlist success is the slot 1 commit, not advanced by the skip'); assert.equal(model.sources.ratings.lastSuccessAt,new Date(S1).toISOString());
 assert.equal(model.health,'degraded');
 // the durable records, read apart from the read model
 assert.deepEqual([current().last_attempt_at,current().last_attempt_outcome],[new Date(S2).toISOString(),'rate_limited'],'the durable attempt pointer records the skipped attempt');
 const event=watchlistEvent('2026-11-21T1630'); assert.equal(event.outcome,'rate_limited'); assert.equal(event.reason,'upstream_cooldown','the slot Event payload carries the cooldown reason');
 assert.equal(JSON.stringify(db.sql('SELECT '+GENUINE+' FROM watchlist_current')),snapshotBefore,'the last genuine Watchlist snapshot is unchanged: a skip is not a scan and not a failure of the Watchlist');
 assert.deepEqual([current().version,current().film_count],[1,4]);
}
const challengeRow=cooldown()[0];

// 3. INSIDE the real 15 minute window (15:50): a Watchlist request through the Watchlist coordinator is skipped with no request, and a skip neither rewrites nor extends the row
{
 FROZEN=T('2026-11-21T15:50:00Z'); fetched.length=0;
 const out=await run("getHTML('"+WL_URL+"',upstreamCoordinator(__env,'letterboxd-watchlist-scan')).then(()=>'page',e=>e.code)");
 assert.equal(out,'upstream_cooldown'); assert.equal(wlRequests(),0);
 assert.deepEqual(cooldown(),[challengeRow],'no new signal, so the row (expiry, writer, updated_at) is byte for byte the same');
}

// 4. the next GENUINE slot (21:40, after the 15:56 expiry, natural cadence): the Diary is healthy and its actual invocation is proved; an ACTUAL Watchlist 429 is a different fact with its own writer and expiry
{
 assert.ok(challengeRow.until_at<S3,'the Diary cooldown had expired before this slot'); diaryAnswer=null; fetched.length=0;
 watchlistAnswer=()=>new Response('',{status:429,headers:{'Retry-After':'90'}});
 await slot(T('2026-11-21T21:40:00Z'));
 assert.equal(diaryRequests()[0],DIARY_URL,'the Diary page 1 was actually invoked'); assert.equal(slotRow('2026-11-21T2230').r,'finished','and it succeeded (the healthy Diary, not the cooldown)');
 assert.equal(fetched.find(u=>/watchlist/.test(u)),WL_URL,'the Watchlist request WAS sent'); assert.equal(wlRequests(),1,'one request, no retry');
 assert.equal(slotRow('2026-11-21T2230').w,'rate_limited');
 const rows=cooldown(); assert.equal(rows.length,1);
 assert.deepEqual([rows[0].scope,rows[0].reason,rows[0].retry_after_s],['letterboxd','rate_limited',90],'the Watchlist 429 extends the same row with its own reason');
 assert.match(String(rows[0].set_by),/watchlist/i,'its own writer'); assert.equal(rows[0].until_at,S3+90000,'its own expiry: the 429 time + Retry-After'); assert.equal(rows[0].updated_at,S3);
 const model=await LetterboxdSync.readModel(env,{now:T('2026-11-21T21:50:00Z')});
 assert.equal(model.sources.watchlist.reason,'http_429','an actual 429 is a different reason from a cooldown skip'); assert.equal(model.sources.watchlist.lastSuccessAt,new Date(S1).toISOString());
 assert.deepEqual([current().last_attempt_at,current().last_attempt_outcome],[new Date(S3).toISOString(),'rate_limited']);
 const event=watchlistEvent('2026-11-21T2230'); assert.equal(event.reason,'http_429');
 assert.deepEqual([current().version,current().film_count],[1,4],'still the last genuine snapshot');
}

// 5. limits of this fixture: it proves nothing about TMDB, Wikidata or the Catalog fetch boundary (see tests/upstream-cooldown-callers.mjs, tests/catalog-enrichment-sources.mjs and tests/upstream-cooldown-cascade.mjs for those) and a page that
// the fake serves with HTTP 200 is not a validated Watchlist snapshot.
console.log('letterboxd-sync-cooldown-cascade: ok');
