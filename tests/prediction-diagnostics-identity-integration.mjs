// AIR-657: the prediction_film_diagnostics MCP handler over the REAL scoped resolver, G1 coverage (src/film-aggregate*.js), queue builder and Worker code, on the sqlite D1 stand-in of the prediction flow
// world. The only substituted inputs are the recovery-intent overlay storage (covered by tests/prediction-recovery-intent.mjs) and fault injections that move a source during a read. Nothing calls Cloudflare, TMDB or production.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import * as FilmAggregateResolver from '../src/film-aggregate-resolver.js';
import * as FilmAggregate from '../src/film-aggregate.js';
import * as FilmPersonAuthority from '../src/film-person-authority.js';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';

const AT='2026-11-25T10:00:00.000Z',HOUR=3600000;
globalThis.fetch=()=>{throw new Error('network must not be touched');};
const w=await flowWorld({films:6,extra:()=>({shows:[{start:Date.now()-10*86400000}]})});
const {records,env,ctx,hooks,stats,file}=w;
vm.runInContext(fs.readFileSync('src/prediction-diagnostics.js','utf8'),ctx);
vm.runInContext(fs.readFileSync('src/mcp.js','utf8').replace(/^export /gm,''),ctx);
Object.assign(ctx,{FilmAggregateResolver,FilmAggregate,FilmPersonAuthority});
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1");

// ---- fixtures (test-only SQL, as tests/film-aggregate.mjs) ----
const film=(id,claims)=>sql(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`+claims.map(([scheme,value])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},1,0);`).join(''));
const canonical=(tmdb,lids)=>film('film:tmdb:'+tmdb,[['tmdb',String(tmdb)],...lids.map(l=>['letterboxd',l])]);
// AIR-1039: coverage exists only once the Stage A flip is recorded; before it there is no ratings evidence.
const stage=authority=>{ctx.PersonalStageA={stageAMarker:async()=>({authority})};};
const flipped=()=>stage('d1'),unflipped=()=>stage('legacy');
const clone=value=>structuredClone(value);
const filmKey=id=>'enrichment/films/'+encodeURIComponent(id)+'/';
const PredictionD1=await import('../src/prediction-d1.js');
const FINGERPRINT={...w.fingerprint,fingerprintHash:'fp-hash-1',fingerprintPromptVersion:1};
const put=async(id,value=FINGERPRINT)=>{records.set(PredictionD1.fingerprintKey(id,value.fingerprintHash),value);await PredictionD1.saveMutable(env,filmKey(id)+'fingerprint.json',value);};
const drop=id=>sql(file,`DELETE FROM prediction_fingerprint WHERE film_id=${q(id)}`);

// Every statement of every read below is observed: a write statement, an R2 put or a network call fails the test.
let writes=[],puts=0;hooks.query=text=>{if(!/^\s*(SELECT|WITH|PRAGMA)/i.test(text))writes.push(text.slice(0,80));};
const bucketPut=env.BUCKET.put;env.BUCKET.put=async(...args)=>{puts++;return bucketPut(...args);};
const plain=value=>JSON.parse(JSON.stringify(value));
const invoke=async(args,{membership=false,writer=false}={})=>{
 const snapshotBefore=JSON.stringify([...records.entries()]),q0=stats.queries+stats.batches,putsBefore=puts;writes=[];
 // The registered handler itself: argument validation, the snapshot loader and the film diagnostic exactly as the MCP route calls them.
 const reply=await ctx.mcpCallTool({name:'prediction_film_diagnostics',arguments:{filmId:args,...(membership?{queueMembership:true}:{})}},'2025-11-25',env,{});
 assert.ok(!reply.result.isError,JSON.stringify(reply.result).slice(0,300));
 const out=JSON.parse(reply.result.content[0].text);
 if(writer)assert.ok(writes.every(text=>/prediction_(queue|domain_authority|domain_cas|migration_control|change_commit|change_journal)/.test(text)),'only the injected concurrent queue writer writes');
 else{
  assert.deepEqual(writes,[],'a diagnostic read issues no write statement');
  assert.equal(puts,putsBefore,'and no R2 put');
  assert.equal(JSON.stringify([...records.entries()]),snapshotBefore,'and leaves every stored object byte-identical');
 }
 out.reads=stats.queries+stats.batches-q0;
 return out;
};

// 1. The defect: tmdb_<n> asked while the Prediction sits under the Letterboxd id. Real resolver, complete coverage.
flipped();
canonical(1,['lid1']);
await put('lid1');
let out=await invoke('tmdb_1');
assert.equal(out.identity.status,'present',JSON.stringify(out.identity));
assert.equal(out.identity.attribution,'canonical');
assert.equal(out.identity.coverage.status,'complete');
assert.equal(out.storageId,'lid1');
assert.equal(out.fingerprint.presence,'recorded');
assert.deepEqual(out.identity.storageIds,['lid1','tmdb_1']);
const defaultReads=out.reads;
assert.ok(defaultReads<=60,'bounded default cost: '+defaultReads);
// The same Film asked by its lid answers the same pointer.
out=await invoke('lid1');
assert.equal(out.identity.status,'present');assert.equal(out.fingerprint.presence,'recorded');
drop('lid1');

// 2. A Film nobody stored anything for, complete coverage: absence is a canonical `not_recorded`.
out=await invoke('tmdb_1');
assert.equal(out.identity.status,'present');assert.equal(out.fingerprint.presence,'not_recorded');

// 3. No recorded flip: no ratings evidence. The identity is partial and absence is NOT established.
unflipped();
for(const asked of ['tmdb_1','lid1']){
 out=await invoke(asked);
 assert.equal(out.identity.status,'partial',asked+JSON.stringify(out.identity));
 assert.equal(out.identity.reason,'ratings_evidence_unavailable');
 assert.equal(out.identity.attribution,'canonical_partial');
 assert.equal(out.fingerprint.presence,'unknown','no holder under incomplete coverage is unknown, never not_recorded');
 assert.equal(out.prediction.presence,'unknown');
}
// a single known pointer stays visible, labelled partial.
await put('lid1');
out=await invoke('tmdb_1');
assert.equal(out.identity.status,'partial');assert.equal(out.fingerprint.presence,'recorded');assert.equal(out.storageId,'lid1');
drop('lid1');
delete ctx.PersonalStageA;
assert.equal((await invoke('tmdb_1')).identity.status,'partial','an absent Stage A reader is no flip');

// 4. With the flip recorded, also while the stage is held or unreadable, the ratings authority and the frozen documents are not consulted.
sql(file,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");
for(const authority of ['d1','unavailable']){
 stage(authority);
 const before=hooks.query,frozen=[];hooks.query=text=>{if(/ratings_view|ratings_document/.test(text))frozen.push(text);return before(text);};
 out=await invoke('tmdb_1');
 hooks.query=before;
 assert.deepEqual([out.identity.status,out.identity.attribution,out.identity.coverage.status,out.fingerprint.presence],['present','canonical','complete','not_recorded'],authority);
 assert.deepEqual(frozen,[],authority+': no frozen ratings read');
}
sql(file,"UPDATE ratings_domain_authority SET cutover='open' WHERE id=1");
flipped();

// 5. The alias cap (15 historical bridge keys, 8 read): partial, and a requested spelling beyond the cap is never canonical evidence.
const many=Array.from({length:15},(_,i)=>'hb'+String(i).padStart(2,'0'));
film('film:tmdb:2',[['tmdb','2'],...many.map(l=>['letterboxd',l])]);
out=await invoke('tmdb_2');
assert.equal(out.identity.status,'partial');assert.equal(out.identity.reason,'alias_set_capped');
assert.ok(out.identity.storageIds.length<=FilmAggregateResolver.AUTHORIZED_ALIASES_PER_SCHEME*2);
const beyond=many.find(l=>!out.identity.storageIds.includes(l));
out=await invoke(beyond);
assert.equal(out.identity.status,'partial');assert.equal(out.identity.reason,'requested_outside_read_alias_set');assert.equal(out.identity.attribution,'raw_spelling');
assert.deepEqual(out.identity.storageIds,[beyond],'only the raw spelling is observed');

// 6. Resolver verdicts that are not a Film: raw observations of the requested key, labelled so.
out=await invoke('tmdb_999');
assert.equal(out.identity.status,'none');assert.equal(out.identity.attribution,'raw_spelling');assert.equal(out.identity.reason,'absent');
out=await invoke('tmdb_1');
assert.equal(out.identity.attribution,'canonical');

film('film:c1',[['tmdb','3']]);film('film:c2',[]);sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:c2','tmdb','3',0,1)");
out=await invoke('tmdb_3');
assert.equal(out.identity.status,'conflict');assert.equal(out.identity.attribution,'raw_spelling');assert.deepEqual(out.identity.storageIds,['tmdb_3']);assert.equal(out.identity.survivor,null);

// 7. Two storage ids holding records are never merged by picking one.
await put('lid1');await put('tmdb_1',{...FINGERPRINT,fingerprintHash:'fp-other'});
out=await invoke('tmdb_1');
assert.equal(out.identity.status,'conflict');assert.equal(out.identity.reason,'multiple_pointers');assert.equal(out.fingerprint.presence,'unknown');
drop('lid1');drop('tmdb_1');

// 8. Fault: the identity read-set moves during the read (a claim of the Film changes after the first reads): the whole answer drops to a raw observation.
{
 let armed=true;
 const old=hooks.query;
 hooks.query=text=>{old(text);if(armed&&/FROM film_external_id/i.test(text)&&/film_redirect|SELECT/i.test(text)&&stats.queries>0&&globalThis.__moveAt===true){armed=false;sql(file,"UPDATE canonical_revision SET revision=revision+1 WHERE id='film:tmdb:1'");}};
 globalThis.__moveAt=false;
 ctx.PersonalStageA={stageAMarker:async()=>{sql(file,"UPDATE canonical_revision SET revision=revision+1 WHERE id='film:tmdb:1'");return {authority:'d1'};}};
 out=await invoke('tmdb_1');
 assert.equal(out.identity.status,'unavailable');assert.equal(out.identity.reason,'identity_moved');assert.equal(out.identity.attribution,'raw_spelling');
 assert.deepEqual(out.identity.storageIds,['tmdb_1']);assert.equal(out.identity.survivor,null);assert.equal(out.storageId,undefined);
 flipped();hooks.query=old;
 sql(file,"UPDATE canonical_revision SET revision=1 WHERE id='film:tmdb:1'");
}

// 16. The handler rejects a non-boolean flag and an unknown field before any read.
{
 const q0=stats.queries+stats.batches;
 for(const bad of [{filmId:'tmdb_1',queueMembership:'yes'},{filmId:'tmdb_1',path:'x'},{filmId:'../x'}]){
  const reply=await ctx.mcpCallTool({name:'prediction_film_diagnostics',arguments:bad},'2025-11-25',env,{});
  assert.equal(reply.result.isError,true);
 }
 assert.equal(stats.queries+stats.batches,q0,'rejected arguments read nothing');
}
console.log('prediction-diagnostics-identity-integration ok');
