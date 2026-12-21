// AIR-961 (ADR 0244 node D8a-pre): offline parity and regression fixtures for the dormant canonical poster verdict (src/canonical-poster-verdict.js).
// Local only: no Worker, D1, R2, TMDB or Cloudflare access, no production read. The legacy code is the REAL code loaded in a vm (src/discovery.js and src/worker.js, as tests/catalog-posters.mjs does), so a parity row
// compares the shipped parser and verdict, not a copy. The canonical facts are SYNTHETIC rows in the real column shapes: this proves the contract of the verdict, it is not a proof on the real schema or on live data,
// and it claims no live parity and switches no reader (AIR-816 owns that after D6).
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {bundledModules} from '../scripts/film-writer-inventory.mjs';
import {canonicalPosterVerdict,negativeDisposition,protectionOf,displayablePosterUrl,NO_POSTER_TTL_MS,POSTER_VERDICT_CONTRACT} from '../src/canonical-poster-verdict.js';
import {valueDigest} from '../src/film-metadata-provenance.js';

const context=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{},INITIAL_PERSONAL_RATINGS:{},fetch:async()=>{throw new Error('no network in this test');}});
vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),context);
for(const file of ['src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),context);
const legacy={present:context.catalogPosterPresent,verdict:context.catalogPosterVerdict,parse:context.catalogPosterNegativesParse,posterFor:context.catalogPosters};
for(const [name,fn] of Object.entries(legacy))assert.equal(typeof fn,'function','the legacy '+name+' is reachable in the vm (the parity anchor)');

const NOW=Date.parse('2026-12-16T12:00:00.000Z'),DAY=24*60*60*1000,iso=ms=>new Date(ms).toISOString();
const URL1='https://image.tmdb.org/t/p/w342/abc.jpg';
const none={record:null};
const base=(poster,extra={})=>({identity:{verdict:'found'},metadata:{row:{poster}},field:{row:null},dimension:{row:null},state:{filmPart:null},absence:{typed:false},negative:none,nowMs:NOW,...extra});
const bound=(poster=URL1,tier='automatic')=>({row:{tier,value_digest:valueDigest(poster)}});

// ---- 1. Verdict table -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const rows=[
 ['no field row: displayable, proof unproven',base(URL1),'present','stored',{proof:'unproven'}],
 ['digest equals the stored value: bound',base(URL1,{field:bound()}),'present','stored',{proof:'bound'}],
 ['digest of another value: mismatch, display presence kept',base(URL1,{field:bound('https://x/other.jpg')}),'present','stored',{proof:'mismatch'}],
 ['field read failed: proof unknown, still displayable',base(URL1,{field:{unavailable:true}}),'present','stored',{proof:'unknown'}],
 ['a redirected identity answers for the survivor',base(URL1,{identity:{verdict:'redirected',survivor:'film:tmdb:9'}}),'present','stored'],
 ['raw NULL with no typed absence is unknown',base(null),'unknown','null_unproved'],
 ['blank is a stored value, unknown, not absence',base(''),'unknown','blank_value'],
 ['whitespace is a stored value, unknown, not absence',base('   '),'unknown','blank_value'],
 ['blank with typed absence true is still not absence',base('',{absence:{typed:true}}),'unknown','blank_value'],
 ['whitespace with typed absence true is still not absence',base('   ',{absence:{typed:true}}),'unknown','blank_value'],
 ['an omitted poster column with typed absence true is a malformed read',base(null,{metadata:{row:{}},absence:{typed:true}}),'unknown','metadata_unavailable'],
 ['an undefined poster column is a malformed read, not a NULL',base(null,{metadata:{row:{poster:undefined}},absence:{typed:true}}),'unknown','value_wrong_type'],
 ['no metadata row is unknown',base(null,{metadata:{row:null}}),'unknown','no_metadata_row'],
 ['typed source absence is missing',base(null,{absence:{typed:true}}),'missing','typed_absence',{proof:'typed'}],
 ['absence read failed is unknown',base(null,{absence:{unavailable:true}}),'unknown','null_unproved'],
 ['absence omitted is unknown',base(null,{absence:undefined}),'unknown','null_unproved'],
 ['a field row next to a NULL value proves nothing (provenance_mismatch)',base(null,{field:bound(),absence:{typed:true}}),'unknown','provenance_mismatch'],
 ['a field row next to a blank value proves nothing',base('',{field:bound()}),'unknown','blank_value'],
 ['NULL with the field read failed is unknown',base(null,{field:{unavailable:true},absence:{typed:true}}),'unknown','provenance_unavailable'],
 ['NULL with the field read omitted is unknown',base(null,{field:undefined,absence:{typed:true}}),'unknown','provenance_unavailable'],
 ['a stored non-https value is unknown, not missing and not a fallback',base('/abc.jpg'),'unknown','value_not_displayable'],
 ['a wrong-typed value is unknown',base(42),'unknown','value_wrong_type'],
 ['metadata read failure is unknown',base(null,{metadata:{unavailable:true}}),'unknown','metadata_unavailable'],
 ['metadata read omitted is unknown',base(null,{metadata:undefined}),'unknown','metadata_unavailable'],
 ['malformed metadata shape is unknown',base(null,{metadata:{row:'x'}}),'unknown','metadata_unavailable'],
 ['identity unavailable is unknown',base(URL1,{identity:{verdict:'unavailable'}}),'unknown','identity_unavailable'],
 ['identity not resolved is unknown',base(URL1,{identity:undefined}),'unknown','identity_not_resolved'],
 ['identity conflict withholds the value',base(URL1,{identity:{verdict:'conflict'}}),'conflict','identity_conflict'],
 ['unverified identity withholds the value',base(URL1,{identity:{verdict:'unverified'}}),'conflict','identity_unverified'],
 ['absent identity has no Film',base(URL1,{identity:{verdict:'absent'}}),'not_applicable','identity_absent'],
 ['retired identity has no Film',base(URL1,{identity:{verdict:'retired'}}),'not_applicable','identity_retired'],
 ['a redirect cycle has no Film',base(URL1,{identity:{verdict:'cycle'}}),'not_applicable','identity_cycle'],
];
for(const [name,input,state,reason,extra] of rows){
 const got=canonicalPosterVerdict(input);
 assert.equal(got.state,state,name+': state');
 assert.equal(got.reason,reason,name+': reason');
 for(const [key,value] of Object.entries(extra||{}))assert.equal(got[key],value,name+': '+key);
 if(state!=='present')assert.equal(got.value,null,name+': no value unless present');
 if(state==='conflict'||state==='not_applicable')assert.equal(got.protection.state,'unknown',name+': no protection claim without an identity');
}
assert.equal(canonicalPosterVerdict(base(URL1)).value,URL1);
assert.equal(canonicalPosterVerdict().state,'unknown','an empty input is unknown, not a throw and not missing');
assert.equal(POSTER_VERDICT_CONTRACT,'canonical-poster-verdict/v2');

// ---- 2. Protection: known unlocked, protected, unknown ---------------------------------------------------------------------------------------------------------------------------------------------------
const P=(field,dimension)=>protectionOf(field,dimension);
assert.deepEqual(P({row:null},{row:null}),{state:'unlocked',reasons:[]});
assert.deepEqual(P(bound(URL1,'automatic'),{row:{status:'fresh',authority:null}}),{state:'unlocked',reasons:[]});
assert.deepEqual(P(bound(URL1,'released'),{row:{status:'fresh',authority:null}}),{state:'unlocked',reasons:[]},'a released pin is not a lock');
assert.deepEqual(P(bound(URL1,'automatic'),{row:{status:'fresh',authority:'dictionary'}}),{state:'unlocked',reasons:[]},'a known non-owner authority text is no lock');
assert.deepEqual(P(bound(URL1,'owner'),{row:null}),{state:'protected',reasons:['owner_pin']});
assert.deepEqual(P({row:null},{row:{status:'reviewed'}}),{state:'protected',reasons:['dimension_reviewed']});
assert.deepEqual(P({row:null},{row:{status:'fresh',authority:'owner'}}),{state:'protected',reasons:['dimension_owner']});
assert.deepEqual(P(bound(URL1,'owner'),{row:{status:'reviewed',authority:'owner'}}).reasons,['owner_pin','dimension_reviewed','dimension_owner']);
assert.equal(P({unavailable:true},{row:null}).state,'unknown');
assert.equal(P({row:null},{unavailable:true}).state,'unknown','a failed dimension read is unknown protection');
assert.equal(P(undefined,{row:null}).state,'unknown');
assert.equal(P({row:null},undefined).state,'unknown');
assert.equal(P({row:null},{}).state,'unknown','an omitted row key is a malformed read, not an empty one');
assert.equal(P({row:{tier:'weird'}},{row:null}).state,'unknown','an unknown tier is not a proof of no lock');
assert.equal(P({unavailable:true},{row:{status:'reviewed'}}).state,'protected','a known lock wins over a failed sibling read');
assert.equal(P({row:null},{row:{status:'fresh'}}).state,'unknown','an omitted authority column is unknown, not "no lock"');
assert.equal(P({row:null},{row:{status:'fresh',authority:42}}).state,'unknown','a non-text authority is unknown');
assert.equal(P({row:null},{row:{status:'fresh',authority:undefined}}).state,'unknown');
assert.equal(P({row:null},{row:{authority:null}}).state,'unknown','a missing status is malformed');
assert.deepEqual(P({row:null},{row:{status:'reviewed'}}),{state:'protected',reasons:['dimension_reviewed']},'a known reviewed lock wins over an omitted authority');
assert.deepEqual(P({row:null},{row:{status:'fresh',authority:'owner'}}).reasons,['dimension_owner']);
assert.equal(P({unavailable:true},{row:{status:'fresh',authority:'owner'}}).state,'protected','a known owner authority wins over a failed field read');
assert.equal(P(bound(URL1,'owner'),{unavailable:true}).state,'protected','a known owner pin wins over a failed dimension read');
assert.equal(P({row:{tier:'automatic'}},{row:null}).state,'unknown','a field row without its digest is malformed');
assert.equal(P({row:{tier:'owner'}},{row:null}).state,'protected','a known owner pin does not need the digest');
// The real writer's lock is the same two rules (src/film-metadata-provenance.js `dimLocked`, tier owner): kept in step by this assertion on its source text.
assert.match(fs.readFileSync('src/film-metadata-provenance.js','utf8'),/dimLocked=!!snapshot\.dimensions\.metadata&&\(snapshot\.dimensions\.metadata\.status==='reviewed'\|\|snapshot\.dimensions\.metadata\.authority==='owner'\)/);

// ---- 3. Negatives: valid and malformed shapes against the REAL legacy parser, then its verdict -----------------------------------------------------------------------------------------------------
const film={tmdbId:'603'};
const held={status:'no_poster_on_tmdb',checkedAt:iso(NOW-DAY),nextCheckAt:iso(NOW+DAY)};
const expired={status:'no_poster_on_tmdb',checkedAt:iso(NOW-91*DAY),nextCheckAt:iso(NOW-DAY)};
const boundary={status:'no_poster_on_tmdb',checkedAt:iso(NOW-90*DAY),nextCheckAt:iso(NOW)};
const mismatch={status:'tmdb_id_mismatch',checkedAt:iso(NOW-DAY)};
const parsed=entry=>legacy.parse({schemaVersion:1,entries:{'603':entry}});
for(const [name,entry] of [['held',held],['expired',expired],['exact boundary',boundary],['mismatch',mismatch],['mismatch with a junk nextCheckAt',{...mismatch,nextCheckAt:'junk'}]]){
 const entries=parsed(entry);
 assert.ok(entries,name+': the legacy parser accepts it');
 assert.equal(negativeDisposition({record:entry},NOW).kind,legacy.verdict(film,entries,NOW),name+': same verdict as the legacy parser plus queue verdict');
}
assert.equal(negativeDisposition(none,NOW).kind,legacy.verdict(film,{},NOW),'a known no-record equals the legacy empty index');
for(const [name,entry] of [
 ['numeric checkedAt',{status:'tmdb_id_mismatch',checkedAt:NOW}],
 ['numeric nextCheckAt',{...held,nextCheckAt:NOW+DAY}],
 ['numeric both',{status:'no_poster_on_tmdb',checkedAt:NOW,nextCheckAt:NOW+DAY}],
 ['invalid checkedAt text',{...held,checkedAt:'not a date'}],
 ['invalid nextCheckAt text',{...held,nextCheckAt:'not a date'}],
 ['missing nextCheckAt on a TTL negative',{status:'no_poster_on_tmdb',checkedAt:iso(NOW)}],
 ['missing checkedAt',{status:'tmdb_id_mismatch'}],
 ['null checkedAt',{status:'tmdb_id_mismatch',checkedAt:null}],
 ['unknown status',{status:'other',checkedAt:iso(NOW)}],
 ['no status',{checkedAt:iso(NOW)}],
 ['array entry',[]],['string entry','x'],['number entry',7],
]){
 assert.equal(parsed(entry),null,name+': the legacy parser rejects it');
 assert.equal(negativeDisposition({record:entry},NOW).kind,'unreadable',name+': unreadable, never actionable');
}
assert.equal(negativeDisposition({record:undefined},NOW).kind,'unreadable','a record key holding undefined is not a successful empty read');
// Missing, failed or malformed evidence is not "no record".
for(const [name,evidence] of [['undefined',undefined],['null',null],['empty object',{}],['unavailable',{unavailable:true}],['a bare entry',held],['string',''],['array',[]]])assert.equal(negativeDisposition(evidence,NOW).kind,'unreadable',name);
assert.equal(negativeDisposition(none,undefined).kind,'actionable','a known no record needs no clock');
for(const clock of [undefined,NaN,'now',null])assert.equal(negativeDisposition({record:held},clock).kind,'unreadable','a TTL negative needs a numeric clock: '+String(clock));
assert.equal(negativeDisposition({record:held},NOW).nextCheckAt,held.nextCheckAt);
assert.equal(negativeDisposition({record:mismatch},NOW+10*365*DAY).kind,'identity_review','a mismatch never expires');
assert.equal(negativeDisposition({record:held},NOW+365*DAY).kind,'actionable','a TTL negative expires');
assert.equal(NO_POSTER_TTL_MS,90*DAY,'the legacy 90 days, unchanged; whether it is a product constraint is an owner decision on AIR-816');

// ---- 4. Work classification: protected, unknown or unreadable facts never become actionable ---------------------------------------------------------------------------------------------------------
const work=input=>canonicalPosterVerdict(input).negative?.kind;
assert.equal(work(base(null)),'actionable','everything known, unlocked, no negative record');
assert.equal(work(base(null,{negative:{record:expired}})),'actionable');
assert.equal(work(base(null,{negative:{record:held}})),'no_poster_held');
assert.equal(work(base(null,{negative:{record:mismatch}})),'identity_review');
assert.equal(canonicalPosterVerdict(base(URL1,{negative:{record:held}})).negative,undefined,'a displayable poster carries no negative');
assert.equal(work(base(null,{field:bound(URL1,'owner')})),'protected','an owner pin: protected, not actionable');
assert.equal(work(base(null,{field:bound(URL1,'released')})),'actionable','a released row is not a lock (the NULL next to it is reported as a provenance mismatch, a separate fact)');
assert.equal(work(base(null,{dimension:{row:{status:'reviewed'}}})),'protected','a reviewed metadata dimension: protected');
assert.equal(work(base(null,{dimension:{row:{status:'fresh'}}})),'unreadable','an omitted authority column grants no work');
assert.equal(work(base(null,{dimension:{row:{status:'fresh',authority:7}}})),'unreadable','an invalid authority grants no work');
assert.equal(work(base(null,{dimension:{row:{status:'fresh',authority:null}}})),'actionable','a known NULL authority is no lock');
assert.equal(work(base(null,{dimension:{row:{status:'fresh',authority:'owner'}}})),'protected','an owner-authority dimension: protected');
assert.equal(work(base(null,{dimension:{unavailable:true}})),'unreadable','a failed protection read: not actionable');
assert.equal(work(base(null,{dimension:undefined})),'unreadable','an omitted protection read: not actionable');
assert.equal(work(base(null,{field:{unavailable:true}})),'unreadable');
assert.equal(work(base(null,{negative:undefined})),'unreadable','omitted negative evidence is not "no record"');
assert.equal(work(base(null,{negative:{unavailable:true}})),'unreadable');
assert.equal(work(base(null,{negative:{record:{...held,checkedAt:NOW}}})),'unreadable','a numeric timestamp is not an entry');
assert.equal(work(base(null,{state:{unavailable:true}})),'unreadable','a failed state read hides a possible identity review');
assert.equal(work(base(null,{state:{}})),'unreadable','an empty state object is a malformed read, not a successful no-row read');
assert.equal(work(base(null,{state:undefined})),'unreadable');
assert.equal(work(base(null,{state:{filmPart:{}}})),'unreadable','a part row without a status is malformed');
assert.equal(work(base(null,{state:{filmPart:{status:'active'}}})),'actionable','an active Film part is no block');
for(const status of ['complete','complete_with_gaps','due','not_applicable','needs_attention','deferred_repair','unknown_status','',undefined,null,42])assert.equal(work(base(null,{state:{filmPart:{status}}})),'unreadable','a status the Film part cannot hold is unreadable, never work: '+String(status));
assert.equal(work(base(null,{state:{filmPart:{status:'identity_disagreement'}},negative:{record:held}})),'identity_review','the typed film-part block wins over a TTL negative');
assert.equal(work(base(null,{state:{filmPart:{status:'identity_disagreement'}},field:bound(URL1,'owner')})),'identity_review');
assert.equal(work(base('/abc.jpg')),'actionable','a stored non-displayable value with everything known: the same queue rules apply');
assert.equal(work(base('/abc.jpg',{dimension:{unavailable:true}})),'unreadable');
assert.equal(work(base(42)),'actionable');
assert.equal(work(base(null,{absence:{typed:true}})),'actionable','typed absence is `missing` and still follows the queue rules (the TTL negative decides repeats)');
assert.equal(canonicalPosterVerdict(base(null,{absence:{typed:true}})).state,'missing');
const keeps=canonicalPosterVerdict(base(URL1,{state:{filmPart:{status:'identity_disagreement'}}}));
assert.deepEqual([keeps.state,keeps.value,keeps.identityReview],['present',URL1,true],'like the legacy index, a mismatch does not remove a stored poster; it only blocks the queue');
// Protection is reported beside presence and never changes it.
const pinned=canonicalPosterVerdict(base(URL1,{field:bound(URL1,'owner')}));
assert.deepEqual([pinned.state,pinned.proof,pinned.protection.state],['present','bound','protected']);
assert.equal(canonicalPosterVerdict(base(URL1,{dimension:{unavailable:true}})).protection.state,'unknown');
assert.equal(canonicalPosterVerdict(base(URL1)).protection.state,'unlocked');

// ---- 5. Presence parity with the legacy rule -------------------------------------------------------------------------------------------------------------------------------------------------------------
for(const value of [URL1,'http://x/y.jpg','/abc.jpg','','  ',null,undefined,42,{},'https://'])assert.equal(displayablePosterUrl(value),legacy.present(value),'displayablePosterUrl agrees with catalogPosterPresent for '+JSON.stringify(value));
for(const value of [URL1,'http://x/y.jpg','/abc.jpg',null,42])assert.equal(canonicalPosterVerdict(base(value)).state==='present',legacy.present(value),'a stored value is present exactly when the legacy rule says so: '+JSON.stringify(value));

// ---- 6. Intentional divergence from the legacy Finds fallback (no fallback authority) --------------------------------------------------------------------------------------------------------------
const cache={tt:{id:'tt',tmdbId:'603',poster:'https://cache.example/p.jpg'}};
const borrowed=legacy.posterFor(cache)({id:'tt',tmdbId:'603',poster:null});
assert.deepEqual([borrowed.poster,borrowed.source],['https://cache.example/p.jpg','metadata_cache'],'the legacy reader does fall back to the cache (recorded, unchanged)');
assert.equal(canonicalPosterVerdict(base(null)).value,null,'the canonical verdict has no fallback input and returns no borrowed value');
assert.equal(legacy.posterFor({a:{id:'tt',tmdbId:'603',poster:'https://x/1.jpg'},b:{id:'uu',tmdbId:'603',poster:'https://x/2.jpg'}})({id:'zz',tmdbId:'603',poster:null}).poster,null,'legacy conflicting cache yields no poster (kept)');

// ---- 7. Dormancy: unreachable from every runtime path, and no old path changed -----------------------------------------------------------------------------------------------------------------------
const MODULE='canonical-poster-verdict';
assert.equal(bundledModules().includes('src/'+MODULE+'.js'),false,'the module is not in the Worker script (build.mjs and scripts/bundle-scope.mjs name no path to it)');
const walk=dir=>fs.readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?walk(path.join(dir,entry.name)):[path.join(dir,entry.name)]);
const allowed=new Set([path.join('src',MODULE+'.js'),path.join('src','canonical-poster-read.js')]);
const referencing=[...walk('src'),...walk('public'),'build.mjs','wrangler.toml','wrangler.jsonc','package.json',...walk('scripts')].filter(file=>!allowed.has(file)&&fs.existsSync(file)&&fs.statSync(file).isFile()&&/canonical-poster-verdict(\.js)?['"`]/.test(fs.readFileSync(file,'utf8')));
assert.deepEqual(referencing,[],'no live source, bundle script, route, Workflow or scheduled path mentions the module; the unbundled AIR-816 reader may import it');
const code=fs.readFileSync('src/'+MODULE+'.js','utf8').split('\n').filter(line=>!line.trim().startsWith('//')).join('\n');
assert.deepEqual([...code.matchAll(/^import .* from '([^']+)';$/gm)].map(match=>match[1]),['./film-metadata-provenance.js'],'the only import is the shared value derivation');
for(const token of [/\benv\b/,/\bfetch\s*\(/,/Date\.now/,/new Date\(\)/,/\bBUCKET\b/,/\.prepare\(/,/\.put\(/,/\bdatabase\b/,/\bsetTimeout\b/,/\bawait\b/])assert.doesNotMatch(code,token,'pure module: no '+token);

console.log('canonical-poster-verdict: ok');
