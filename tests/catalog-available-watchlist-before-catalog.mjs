import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-903. GET /api/catalog/available must not start the Discovery catalog snapshot (identity
// SEARCH of the page TMDB ids, or an unprojected whole-catalog SELECT) until the
// Watchlist pin settles. A refused pin skips that scan. Offline sqlite D1 stand-in; no Cloudflare,
// TMDB or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {installViewIndexFixture} from './view-index-fixture.mjs';
import {webcrypto} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {scoped,scopedEpgPriority,loadDiscoveryAuthority} from '../scripts/bundle-scope.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-finds-seq-'));
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const lit=value=>"'"+String(value).replace(/'/g,"''")+"'";
const file=path.join(root,'seq.sqlite');
const migrated=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'),encoding:'utf8'});
if(migrated.status!==0)throw new Error(migrated.stderr||'migration failed');

const G1='11111111-1111-4111-8111-111111111111',ORIGIN='https://iptv.vladimino.workers.dev',hour=3600000,now=Date.now();
const records=new Map();
const bucket={
 async get(key){return records.has(key)?{etag:'e',json:async()=>structuredClone(records.get(key))}:null;},
 async put(key,value){records.set(key,JSON.parse(value));return {etag:'e'};},
 async list({prefix=''}={}){return {objects:[...records.keys()].filter(k=>k.startsWith(prefix)).sort().map(key=>({key,customMetadata:{}})),truncated:false};}
};
const world=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},INITIAL_PERSONAL_RATINGS:{},
 fetch:async()=>{throw new Error('unexpected outbound request');}});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),world);
vm.runInContext(fs.readFileSync('src/letterboxd-facts.js','utf8'),world);
vm.runInContext(scopedEpgPriority(),world);loadDiscoveryAuthority(script=>vm.runInContext(script,world));
vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),world);
vm.runInContext(scoped('src/watchlist-d1.js','WatchlistD1'),world);
for(const fileName of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/filter-presets.js','src/worker.js'])vm.runInContext(fs.readFileSync(fileName,'utf8').replace('export default','globalThis.worker='),world);
installViewIndexFixture(world);
world.RatingsD1=new Proxy({projectView:async(env,records)=>({owned:true,changed:records.length})},{get:(t,n)=>n in t?t[n]:async()=>({owned:false,handled:false,changed:0})});
const worker=world.worker,constant=name=>vm.runInContext(name,world);

const film=(n)=>({id:'tmdb_'+n,tmdbId:String(n),canonicalIdentity:'tmdb:'+n,title:'Film '+n,original:'Film '+n,year:2000,runtime:100,genres:[],poster:null,url:null,directors:[],actors:[],shows:[{channelId:'c1',channel:'One',start:now-hour,end:now+hour}],showsProgrammeRunId:G1});
const current={prediction:{predictedRating:4.5,probability4Plus:.9,confidence:'high',matchSignals:[],mainRisk:null,tasteProfileVersion:1,tasteProfileHash:'p1',fingerprintHash:'f',fingerprintSchemaVersion:1,predictionPromptVersion:1},fingerprintHash:'f',impactFeatures:{fingerprintHash:'f',fingerprintSchemaVersion:1,fingerprintPromptVersion:1},fingerprint:{fingerprintHash:'f',plotMechanics:[],execution:{}}};

records.set('epg/published-generation.json',{phase:'published',programmeRunId:G1});
for(const key of ['programme.json','epg/generations/'+G1+'/programme.json'])records.set(key,{runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[],stats:{}});
records.set('watchlist.json',{films:[]});
records.set(constant('profileKey'),{version:1,profileHash:'p1'});
records.set(constant('ENRICHMENT_KEY')+'view-index.json',{tmdb_10:current,tmdb_11:current});

const inner=d1Standin(file);
inner.sql(`UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id=${lit(G1)}, published_programme_run_id=${lit(G1)} WHERE id=1`);
inner.sql("UPDATE watchlist_authority SET mode='d1', generation=1, writes='open' WHERE id=1");
for(const n of [10,11]){
 const item=film(n);
 inner.sql(`INSERT INTO discovery_admission (film_id, tmdb_id, media_kind, canonical_identity, generation, state, payload_json) VALUES (${lit(item.id)},${lit(item.tmdbId)},'movie',${lit(item.canonicalIdentity)},1,'current',${lit(JSON.stringify(item))})`);
}

// MARKER_SQL sibling probe, unique to WatchlistD1.readAuthority. Catalog snapshot is the current-admission SELECT.
const WATCHLIST_PIN=/FROM watchlist_member LIMIT 1/;
const CATALOG=/FROM discovery_admission WHERE state='current'/;
let catalogReads=0;
const db=d1Standin(file,{onQuery:async text=>{
 if(WATCHLIST_PIN.test(text))throw new Error('D1_ERROR: overloaded');
 if(CATALOG.test(text))catalogReads++;
}});

const response=await worker.fetch(new Request(ORIGIN+'/api/catalog/available'),{DB:db,BUCKET:bucket},{waitUntil(){}});
const body=await response.json();
assert.equal(response.status,503,JSON.stringify(body));
assert.equal(body.error,'storage_unavailable');
assert.equal(body.reason,'watchlist_unavailable');
assert.equal(catalogReads,0,'a refused Watchlist pin must not start the Discovery catalog snapshot');

const workerSrc=fs.readFileSync('src/worker.js','utf8');
const start=workerSrc.indexOf('async function catalogAvailableRoute');
const end=workerSrc.indexOf('\nasync function personReaderMark');
assert.ok(start>0&&end>start);
const route=workerSrc.slice(start,end);
assert.match(route,/pinWatchlistForFinds/);
assert.doesNotMatch(route,/d1Page\?PublishedEpg\.readSealedDocumentAt/);
assert.doesNotMatch(route,/d1Page[\s\S]{0,80}composeWatchlistRead/);
console.log('catalog-available watchlist-before-catalog ok');
