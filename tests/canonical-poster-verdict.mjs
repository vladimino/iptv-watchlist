// AIR-961 (ADR 0244 node D8a-pre): offline parity and regression fixtures for the dormant canonical poster verdict (src/canonical-poster-verdict.js).
// Local only: no Worker, D1, R2, TMDB or Cloudflare access, no production read. The legacy code is the REAL code loaded in a vm (src/discovery.js and src/worker.js, as tests/catalog-posters.mjs does),
// so a parity row compares the shipped behaviour, not a copy of it. Nothing here claims live parity or switches a reader (AIR-816 owns that after D6).
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {bundledModules} from '../scripts/film-writer-inventory.mjs';
import {canonicalPosterVerdict,negativeDisposition,usablePosterUrl,NO_POSTER_TTL_MS,POSTER_VERDICT_CONTRACT} from '../src/canonical-poster-verdict.js';

const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},INITIAL_PERSONAL_RATINGS:{},fetch:async()=>{throw new Error('no network in this test');}});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),context);
const legacy={present:context.catalogPosterPresent,verdict:context.catalogPosterVerdict,posterFor:context.catalogPosters};
for(const [name,fn] of Object.entries(legacy))assert.equal(typeof fn,'function','the legacy '+name+' is reachable in the vm (the parity anchor)');

const NOW=Date.parse('2026-12-16T12:00:00.000Z'),DAY=24*60*60*1000,iso=ms=>new Date(ms).toISOString();
const URL1='https://image.tmdb.org/t/p/w342/abc.jpg';
const found={verdict:'found'};
const ok=(poster,extra={})=>({identity:found,metadata:{row:{poster}},provenance:{row:null},state:{filmPart:null},nowMs:NOW,...extra});

// ---- 1. Verdict table: present / missing / unknown / conflict / not_applicable --------------------------------------------------------------------------------------------------------------
const rows=[
 ['usable https poster is present',ok(URL1),'present','stored'],
 ['owner tier marks present as locked',ok(URL1,{provenance:{row:{tier:'owner'}}}),'present','stored',{locked:true}],
 ['automatic and released tiers are not locks',ok(URL1,{provenance:{row:{tier:'released'}}}),'present','stored',{locked:false}],
 ['a redirected identity answers for the survivor',ok(URL1,{identity:{verdict:'redirected',survivor:'film:tmdb:9'}}),'present','stored'],
 ['raw NULL is unknown, never missing',ok(null),'unknown','null_unproved'],
 ['no metadata row is unknown',{...ok(null),metadata:{row:null}},'unknown','no_metadata_row'],
 ['explicit-null provenance proves missing',ok(null,{provenance:{row:{tier:'automatic',explicitNull:true}}}),'missing','explicit_null'],
 ['owner explicit null is missing and locked',ok(null,{provenance:{row:{tier:'owner',explicitNull:true}}}),'missing','explicit_null',{locked:true}],
 ['empty string is not proof',ok(''),'unknown','null_unproved'],
 ['a stored non-https value is unknown, not missing and not a fallback',ok('/abc.jpg'),'unknown','value_not_usable_url'],
 ['a wrong-typed value is unknown',ok(42),'unknown','value_wrong_type'],
 ['metadata read failure is unknown',ok(null,{metadata:{unavailable:true}}),'unknown','metadata_unavailable'],
 ['malformed metadata shape is unknown',ok(null,{metadata:{row:'x'}}),'unknown','metadata_unavailable'],
 ['provenance read failure is unknown even with explicit-null elsewhere',ok(null,{provenance:{unavailable:true}}),'unknown','provenance_unavailable'],
 ['identity unavailable is unknown',ok(URL1,{identity:{verdict:'unavailable'}}),'unknown','identity_unavailable'],
 ['identity not resolved is unknown',ok(URL1,{identity:undefined}),'unknown','identity_not_resolved'],
 ['identity conflict withholds the value',ok(URL1,{identity:{verdict:'conflict'}}),'conflict','identity_conflict'],
 ['unverified identity withholds the value',ok(URL1,{identity:{verdict:'unverified'}}),'conflict','identity_unverified'],
 ['absent identity has no Film',ok(URL1,{identity:{verdict:'absent'}}),'not_applicable','identity_absent'],
 ['retired identity has no Film',ok(URL1,{identity:{verdict:'retired'}}),'not_applicable','identity_retired'],
 ['a redirect cycle has no Film',ok(URL1,{identity:{verdict:'cycle'}}),'not_applicable','identity_cycle'],
];
for(const [name,input,state,reason,extra] of rows){
 const got=canonicalPosterVerdict(input);
 assert.equal(got.state,state,name+': state');
 assert.equal(got.reason,reason,name+': reason');
 for(const [key,value] of Object.entries(extra||{}))assert.equal(got[key],value,name+': '+key);
 if(state!=='present')assert.equal(got.value,null,name+': no value unless present');
}
assert.equal(canonicalPosterVerdict(ok(URL1)).value,URL1);
assert.equal(canonicalPosterVerdict().state,'unknown','an empty input is unknown, not a throw and not missing');
assert.equal(POSTER_VERDICT_CONTRACT,'canonical-poster-verdict/v1');

// ---- 2. Negative parity: TTL no_poster_on_tmdb versus tmdb_id_mismatch, against the REAL catalogPosterVerdict ------------------------------------------------------------------------------------
const film={tmdbId:'603'};
const held={status:'no_poster_on_tmdb',checkedAt:iso(NOW-DAY),nextCheckAt:iso(NOW+DAY)};
const expired={status:'no_poster_on_tmdb',checkedAt:iso(NOW-91*DAY),nextCheckAt:iso(NOW-DAY)};
const boundary={status:'no_poster_on_tmdb',checkedAt:iso(NOW-90*DAY),nextCheckAt:iso(NOW)};
const mismatch={status:'tmdb_id_mismatch',checkedAt:iso(NOW-DAY)};
const LEGACY_TO_KIND={actionable:'actionable',no_poster_held:'no_poster_held',identity_review:'identity_review'};
for(const [name,entry] of [['no record',undefined],['held',held],['expired',expired],['exact boundary',boundary],['mismatch',mismatch]]){
 const want=legacy.verdict(film,entry?{'603':entry}:{},NOW);
 const got=negativeDisposition(entry,NOW);
 assert.equal(got.kind,LEGACY_TO_KIND[want],name+': canonical disposition equals the legacy queue verdict ('+want+')');
}
assert.equal(negativeDisposition(held,NOW).nextCheckAt,held.nextCheckAt);
assert.equal(negativeDisposition(mismatch,NOW+10*365*DAY).kind,'identity_review','a mismatch never expires');
assert.equal(negativeDisposition(held,NOW+365*DAY).kind,'actionable','a TTL negative expires');
assert.equal(NO_POSTER_TTL_MS,90*DAY,'the TTL is the legacy 90 days; a change is an owner decision on AIR-816, not here');
// Unreadable never becomes actionable (the legacy queue refuses to proceed on an unreadable index).
for(const bad of [{unreadable:true},[],'x',{status:'no_poster_on_tmdb',checkedAt:'x',nextCheckAt:iso(NOW)},{status:'no_poster_on_tmdb',checkedAt:iso(NOW)},{status:'other',checkedAt:iso(NOW)},{status:'tmdb_id_mismatch',checkedAt:'nope'}])assert.equal(negativeDisposition(bad,NOW).kind,'unreadable',JSON.stringify(bad));
assert.equal(negativeDisposition(held,undefined).kind,'unreadable','no clock is unreadable, never a guess');
assert.equal(negativeDisposition(held,NaN).kind,'unreadable');

// Negatives only matter for a Film without a usable poster, and a failed state read is never "actionable".
assert.equal(canonicalPosterVerdict(ok(URL1,{negative:held})).negative,undefined,'a present poster carries no negative');
assert.equal(canonicalPosterVerdict(ok(null,{negative:held})).negative.kind,'no_poster_held');
assert.equal(canonicalPosterVerdict(ok(null,{negative:expired})).negative.kind,'actionable');
assert.equal(canonicalPosterVerdict(ok(null,{negative:mismatch})).negative.kind,'identity_review');
assert.equal(canonicalPosterVerdict(ok(null,{state:{unavailable:true}})).negative.kind,'unreadable','a failed state read hides a possible identity review');
assert.equal(canonicalPosterVerdict(ok(null,{state:undefined})).negative.kind,'unreadable');
const disagreement={state:{filmPart:{status:'identity_disagreement'}}};
assert.equal(canonicalPosterVerdict(ok(null,{...disagreement,negative:held})).negative.kind,'identity_review','the typed film-part block wins over a TTL negative');
const keepsPoster=canonicalPosterVerdict(ok(URL1,disagreement));
assert.deepEqual([keepsPoster.state,keepsPoster.value,keepsPoster.identityReview],['present',URL1,true],'like the legacy index, a mismatch does not remove a stored poster; it only blocks the queue');
const proven=canonicalPosterVerdict(ok(null,{provenance:{row:{tier:'automatic',explicitNull:true}},negative:held}));
assert.deepEqual([proven.state,proven.negative.kind],['missing','no_poster_held']);

// ---- 3. Presence parity with the legacy rule ----------------------------------------------------------------------------------------------------------------------------------------------------------
for(const value of [URL1,'http://x/y.jpg','/abc.jpg','','  ',null,undefined,42,{},'https://'])assert.equal(usablePosterUrl(value),legacy.present(value),'usablePosterUrl agrees with catalogPosterPresent for '+JSON.stringify(value));
for(const value of [URL1,'http://x/y.jpg','/abc.jpg','',null,42])assert.equal(canonicalPosterVerdict(ok(value)).state==='present',legacy.present(value),'a stored value is present exactly when the legacy rule says so: '+JSON.stringify(value));

// ---- 4. Intentional divergence from the legacy Finds fallback (no fallback authority) -----------------------------------------------------------------------------------------------------------------
// `posterFor` fills a missing catalog poster from the stored Letterboxd metadata cache. The canonical verdict never does: the same facts yield unknown, never a borrowed value.
const cache={tt:{id:'tt',tmdbId:'603',poster:'https://cache.example/p.jpg'}};
const borrowed=legacy.posterFor(cache)({id:'tt',tmdbId:'603',poster:null});
assert.deepEqual([borrowed.poster,borrowed.source],['https://cache.example/p.jpg','metadata_cache'],'the legacy reader does fall back to the cache (recorded, unchanged)');
assert.equal(canonicalPosterVerdict(ok(null)).value,null,'the canonical verdict has no fallback input and returns no borrowed value');
assert.equal(legacy.posterFor({a:{id:'tt',tmdbId:'603',poster:'https://x/1.jpg'},b:{id:'uu',tmdbId:'603',poster:'https://x/2.jpg'}})({id:'zz',tmdbId:'603',poster:null}).poster,null,'legacy conflicting cache yields no poster (kept)');

// ---- 5. Dormancy: unreachable from every runtime path, and no old path changed ----------------------------------------------------------------------------------------------------------------------
const MODULE='canonical-poster-verdict';
assert.equal(bundledModules().includes('src/'+MODULE+'.js'),false,'the module is not in the Worker script (build.mjs and scripts/bundle-scope.mjs name no path to it)');
const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?walk(path.join(dir,entry.name)):[path.join(dir,entry.name)]);
const referencing=[...walk('src'),...walk('public'),'build.mjs','wrangler.toml','wrangler.jsonc','package.json',...walk('scripts')].filter(file=>file!==path.join('src',MODULE+'.js')&&fs.existsSync(file)&&fs.statSync(file).isFile()&&/canonical-poster-verdict(\.js)?['"`]/.test(fs.readFileSync(file,'utf8')));
assert.deepEqual(referencing,[],'no source, bundle script, route, Workflow or scheduled path mentions the module');
const code=fs.readFileSync('src/'+MODULE+'.js','utf8').split('\n').filter(line=>!line.trim().startsWith('//')).join('\n');
for(const token of [/\bimport\b/,/\benv\b/,/\bfetch\s*\(/,/Date\.now/,/new Date\(\)/,/\bBUCKET\b/,/\.prepare\(/,/\.put\(/,/\bdatabase\b/,/\bsetTimeout\b/])assert.doesNotMatch(code,token,'pure module: no '+token);

console.log('canonical-poster-verdict: ok');
