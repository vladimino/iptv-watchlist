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
import {POST_G1_CAPTURE_SQL} from './personal-g1-numbered.mjs';

const T=s=>Date.parse(s);
const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-lbbundle-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
// Build into a private copy of the worker bundle: the same build script, its own output directory is not configurable, so build in place (atomic) and read the result.
const built=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8',maxBuffer:1<<26});
assert.equal(built.status,0,built.stderr);
const source=fs.readFileSync('dist/server/index.js','utf8');

const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')+'\n'+POST_G1_CAPTURE_SQL;
// AIR-558: the facts reader's view-index version token (viewIndexD1Version) reads both domain markers, so the stand-in runs the prediction domain in d1 as production does.
const file=path.join(root,'db.sqlite');
{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+chain+"\nUPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;\nUPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;\nUPDATE metadata_cache_authority SET mode='d1' WHERE id=1;UPDATE prediction_domain_authority SET mode='d1' WHERE id=1;"});assert.equal(r.status,0,r.stderr);}
const db=d1Standin(file);

// A fake Letterboxd: a watchlist of `list` ids in pages of 3.
let list=['f0','f1','f2','f3'];
const poster=id=>`<div data-component-class="LazyPoster" data-item-name="Film ${id} (2001)" data-item-link="/film/${id}/" data-postered-identifier='{"lid":"${id}"}'></div>`;
const page=n=>{const per=3,items=list.slice((n-1)*per,n*per),last=n*per>=list.length;return `<span class="js-watchlist-count">${list.length}</span>${items.map(poster).join('')}${last?'':`<a class="next" href="/demo-user/watchlist/page/${n+1}/">Next</a>`}`;};
const fetched=[];
const fakeFetch=async url=>{fetched.push(String(url));if(/\/demo-user\/diary\//.test(String(url)))return new Response(diaryPage([diaryRow('f0',8,'2026-11-20','100001'),diaryRow('f3',8,'2026-11-19','100002')],false),{status:200});const m=/\/demo-user\/watchlist\/(?:page\/(\d+)\/)?$/.exec(String(url));if(!m)return new Response('not found',{status:404});return new Response(page(Number(m[1]||1)),{status:200});};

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
 if(/\/demo-user\/diary\//.test(text)&&diaryAnswer){fetched.push(text);return diaryAnswer();}
 if(/\/demo-user\/watchlist\//.test(text)&&watchlistAnswer){fetched.push(text);return watchlistAnswer();}
 return baseFetch(url,init);
};
async function slot(now){
 const started=await LetterboxdSync.ensure(env,{now});
 const result=await LetterboxdSync.run(env,{slotKey:started.slot,series:0,epoch:1},step,{now:()=>now+60000,ports});
 return {started,result};
}
const slotRow=key=>db.sql("SELECT status, ratings_outcome AS r, watchlist_outcome AS w, failure_code AS f, watchlist_summary AS summary FROM letterboxd_slot WHERE slot_key='"+key+"'")[0];
const cooldown=()=>db.sql('SELECT scope, until_at, reason, set_by FROM upstream_cooldown');
const current=()=>db.sql('SELECT version, film_count FROM watchlist_current')[0];
const wlRequests=()=>fetched.filter(u=>/\/demo-user\/watchlist\//.test(u)).length;
const diaryRequests=()=>fetched.filter(u=>/\/demo-user\/diary\//.test(u)).length;
run('CanonicalRatedAdmission.ratedAdmissionWriterOpen=async()=>false');

// 1. a healthy slot: the last GENUINE Watchlist success (version 1, 4 films) and no cooldown
{
 const r=await slot(T('2026-11-21T09:40:00Z'));
 assert.equal(r.result.reason,'complete'); assert.equal(slotRow('2026-11-21T1030').w,'committed');
 assert.deepEqual([current().version,current().film_count],[1,4]); assert.deepEqual(cooldown(),[]);
}
const GENUINE='id, version, snapshot_id, list_sha256, film_count, last_success_at, last_success_run, last_success_slot';
const snapshotBefore=JSON.stringify(db.sql('SELECT '+GENUINE+' FROM watchlist_current'));


// 2. the Diary page 1 is challenged (the real Diary entry point, the real URL): the shared row is written by the Diary and the same slot's Watchlist phase is skipped
{
 fetched.length=0; diaryAnswer=challengeAnswer; list=['f0','f1','f2','f9'];
 const r=await slot(T('2026-11-21T15:40:00Z'));
 assert.equal(diaryRequests(),1,'the Diary page 1 was actually requested once and answered with the challenge');
 const rows=cooldown(); assert.equal(rows.length,1);
 assert.deepEqual([rows[0].scope,rows[0].reason],['letterboxd','challenge']); assert.match(String(rows[0].set_by),/diary/i,'the Diary wrote the shared row');
 assert.ok(rows[0].until_at>0,'a durable expiry');
 assert.equal(wlRequests(),0,'TODAY the Watchlist phase sends no request of its own while the Diary cooldown is enforced');
 const row=slotRow('2026-11-21T1630');
 assert.deepEqual([row.status,row.r,row.w],['finished','blocked','rate_limited'],'the persisted slot: Diary blocked, Watchlist rate_limited');
 const model=await LetterboxdSync.readModel(env,{now:T('2026-11-21T15:50:00Z')});
 assert.deepEqual([model.sources.ratings.lastOutcome,model.sources.ratings.reason],['blocked','challenge']);
 assert.deepEqual([model.sources.watchlist.lastOutcome,model.sources.watchlist.reason],['rate_limited','upstream_cooldown'],'the reason names the cooldown, not a Watchlist 429');
 assert.equal(model.sources.watchlist.lastSuccessAt,'2026-11-21T09:41:00.000Z','last genuine Watchlist success is the slot 1 commit, not advanced by the skip'); assert.equal(model.sources.ratings.lastSuccessAt,'2026-11-21T09:41:00.000Z');
 assert.equal(model.health,'degraded');
 assert.equal(JSON.stringify(db.sql('SELECT '+GENUINE+' FROM watchlist_current')),snapshotBefore,'the last genuine Watchlist snapshot is unchanged: a skip is not a scan and not a failure of the Watchlist');
 assert.deepEqual([current().version,current().film_count],[1,4]); void r;
}
const cooldownRow=cooldown()[0];

// 3. the Diary alone writes again nothing new while it stays cooled: a later slot inside the window sends no Diary and no Watchlist request, and the cooldown is only extended, never shortened
{
 fetched.length=0;
 await slot(T('2026-11-21T21:40:00Z'));
 assert.equal(diaryRequests()+wlRequests(),0,'no request of either resource while the shared row is active');
 assert.ok(cooldown()[0].until_at>=cooldownRow.until_at,'monotonic expiry');
 assert.deepEqual([current().version,current().film_count],[1,4]);
}

// 4. a REAL Watchlist 429 (no cooldown, Diary healthy) is a different fact: one Watchlist request was sent, the outcome reason is the HTTP 429 and the row is the Watchlist's own
{
 FROZEN=T('2026-11-22T03:00:00Z'); /* the Worker clock moves past the Diary cooldown: rows are never deleted or shortened, an expired row is inert */ diaryAnswer=null; fetched.length=0;
 watchlistAnswer=()=>new Response('',{status:429,headers:{'Retry-After':'90'}});
 await slot(T('2026-11-22T03:40:00Z'));
 assert.ok(wlRequests()>=1,'the Watchlist request WAS sent'); assert.ok(diaryRequests()>=0);
 const row=slotRow('2026-11-22T0430');
 assert.equal(row.w,'rate_limited');
 const model=await LetterboxdSync.readModel(env,{now:T('2026-11-22T03:50:00Z')});
 assert.equal(model.sources.watchlist.reason,'http_429','an actual 429 is a different reason from a cooldown skip'); assert.equal(model.sources.watchlist.lastSuccessAt,'2026-11-21T09:41:00.000Z');
 const rows=cooldown(); assert.deepEqual([rows[0].scope,rows[0].reason],['letterboxd','rate_limited'],'the Watchlist 429 extends the same row with its own reason'); assert.match(String(rows[0].set_by),/watchlist/i);
 assert.deepEqual([current().version,current().film_count],[1,4],'still the last genuine snapshot');
}

// 5. limits of this fixture: it proves nothing about TMDB, Wikidata or the Catalog fetch boundary (see tests/upstream-cooldown-callers.mjs, tests/catalog-enrichment-sources.mjs and tests/upstream-cooldown-cascade.mjs for those) and a page that
// the fake serves with HTTP 200 is not a validated Watchlist snapshot.
console.log('letterboxd-sync-cooldown-cascade: ok');
