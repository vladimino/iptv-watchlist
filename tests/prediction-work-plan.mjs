// AIR-712 S4, first slice. The canonical work-key planner over the delivered S1, S2b and S2c, on the real migration chain. Synthetic fixtures only; nothing calls Cloudflare or production.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {coverageCodeOf,planPredictionWork} from '../src/prediction-work-plan.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-work-plan-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
// The marker is the production-shaped one: prediction d1 with writes held (ADR 0162 decision 1), Film/Person and ratings d1/open.
sqlite(schema,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE prediction_domain_authority SET mode='d1', generation=3, writes='held' WHERE id=1;UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=4 WHERE id=1");
let n=0;
const blank=()=>{const file=path.join(root,'f-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;};
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const AT='2026-11-30T00:00:00.000Z';
const sha256=text=>crypto.createHash('sha256').update(text).digest('hex');
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const bodyHash=value=>sha256(JSON.stringify(canonical(value)));
const CONFIRM=q(JSON.stringify({by:'owner',at:AT,source:'synthetic'}));
function putDocument(file,key,value){
 const text=JSON.stringify(value),etag=sha256(text);
 sqlite(file,`DELETE FROM ratings_document WHERE key=${q(key)};INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},0,${q(text)},${q(etag)},${q(AT)});`);
}
const record=(factKey,links,extra={})=>({schemaVersion:1,factKey,links:{letterboxd:links.letterboxd??null,tmdb:links.tmdb??null},redirectTo:null,migrating:null,...extra});
const putRecord=(file,factKey,links,extra)=>putDocument(file,'letterboxd/facts/films/'+factKey+'.json',record(factKey,links,extra));
function film(file,id,claims){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
  +claims.map(([scheme,value,trusted=1])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},0);`).join(''));
}
const retire=(file,filmId,movie,tv,lid,request)=>sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES (${q(request)},${q(filmId)},'retire',${q(lid)},${q(movie)},${q(tv)},'{}',${CONFIRM},'owner_request','{}',${q(AT)})`);
// A verified pointer: its body is in R2 and hashes to the stored content hash.
const pointer=(file,spelling,bodies,content={ok:spelling})=>{
 const r2Key='enrichment/films/'+spelling+'/predictions.json';
 bodies.set(r2Key,JSON.stringify(content));
 sqlite(file,`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES (${q(spelling)},${q(r2Key)},${q(bodyHash(content))},${q(AT)},'{}')`);
};
const fingerprintRow=spelling=>`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,r2_key,content_sha256,features_json) VALUES (${q(spelling)},'h',1,1,${q(AT)},'k','s','{}')`;
const lineageRow=spelling=>`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES (${q(spelling)},${q(AT)},'k','s','{}')`;
const envOf=(file,bodies=new Map(),onQuery=null)=>({DB:d1Standin(file,{onQuery}),BUCKET:{async get(key){const text=bodies.get(key);return text==null?null:{text:async()=>text};}}});
const plan=(file,ids,{bodies=new Map(),retries=null,now=Date.now(),onQuery=null}={})=>planPredictionWork(envOf(file,bodies,onQuery),ids,{retries,now});
const one=(answer,id)=>answer.results.find(entry=>entry.queueId===id);

// The Outbreak-type lead: LID 21io and tmdb_6950 are one Film. D6-A (an empty link index) unless a scenario says otherwise.
const outbreak=(file)=>{film(file,'film:outbreak',[['letterboxd','21io'],['tmdb','6950']]);putDocument(file,'letterboxd/facts/links.json',{});};

// 1. A unique holder under EITHER spelling is the work key, whichever spelling the queue presents; the other spelling is never the work key.
{
 const bodies=new Map(),file=blank();outbreak(file);pointer(file,'tmdb_6950',bodies);
 const answer=await plan(file,['21io'],{bodies});
 assert.deepEqual(answer.results.map(r=>[r.queueId,r.action,r.workKey,r.reason,r.layer]),[['21io','work','tmdb_6950','unique_holder','work_key']],'the queue presents the lid, the holder is tmdb_6950');
 assert.equal(answer.plans.length,1);assert.equal(answer.plans[0].workKey,'tmdb_6950');assert.equal(answer.plans[0].filmId,'film:outbreak');
 assert.equal(answer.plans[0].basis,'d6a','the read stays incomplete, never relabelled complete');
 const opposite=blank(),oppositeBodies=new Map();outbreak(opposite);pointer(opposite,'21io',oppositeBodies);
 const other=await plan(opposite,['tmdb_6950'],{bodies:oppositeBodies});
 assert.deepEqual(other.results.map(r=>[r.queueId,r.action,r.workKey,r.reason]),[['tmdb_6950','work','21io','unique_holder']],'the opposite direction');
 // Both spellings in one list: one work item, carried by the holder's key; the other collapses.
 const both=await plan(file,['21io','tmdb_6950'],{bodies});
 assert.deepEqual(both.results.map(r=>[r.queueId,r.action,r.workKey,r.collapsedInto??null]),[['21io','collapsed',null,'tmdb_6950'],['tmdb_6950','work','tmdb_6950',null]]);
 assert.equal(both.plans.length,1,'one Film is one work item');
}

// 2. No holder: one deterministic representative, the first spelling in the order given, and the rest collapse. D6-A and verified complete coverage are both eligible.
{
 const file=blank();outbreak(file);
 for(const [ids,expected] of [[['21io','tmdb_6950'],'21io'],[['tmdb_6950','21io'],'tmdb_6950']]){
  const answer=await plan(file,ids);
  assert.equal(answer.plans.length,1);assert.equal(answer.plans[0].workKey,expected,'the representative follows the order given');
  assert.deepEqual(answer.results.map(r=>r.action),ids[0]===expected?['work','collapsed']:['collapsed','work']);
  assert.equal(answer.plans[0].reason,'d6a_first');assert.equal(answer.plans[0].basis,'d6a');
 }
 const complete=blank();film(complete,'film:outbreak',[['letterboxd','21io'],['tmdb','6950']]);
 putDocument(complete,'letterboxd/facts/links.json',{'letterboxd:21io':'fact-a','tmdb:6950':'fact-a'});putRecord(complete,'fact-a',{letterboxd:'21io',tmdb:'6950'});
 const done=await plan(complete,['21io']);
 assert.deepEqual(done.results.map(r=>[r.action,r.workKey,r.reason,r.basis]),[['work','21io','no_holder','coverage_complete']]);
}

// 3. Holders of every class are work on their own key: a fingerprint-only and a lineage-only holder.
for(const [label,insert] of [['fingerprint-only',fingerprintRow('tmdb_6950')],['lineage-only',lineageRow('tmdb_6950')]]){
 const file=blank();outbreak(file);sqlite(file,insert);
 const answer=await plan(file,['21io']);
 assert.deepEqual(answer.results.map(r=>[r.action,r.workKey,r.reason]),[['work','tmdb_6950','unique_holder']],label);
}

// 4. Every multi-holder or unproven state is a visible typed deferral. Equivalent and divergent holders are told apart and nothing is chosen between them.
{
 const equivalent=blank(),eqBodies=new Map();outbreak(equivalent);pointer(equivalent,'21io',eqBodies,{same:1});pointer(equivalent,'tmdb_6950',eqBodies,{same:1});
 const a=await plan(equivalent,['21io'],{bodies:eqBodies});
 assert.deepEqual(a.results.map(r=>[r.action,r.workKey,r.reason,r.layer,r.diagnostics.comparison]),[['defer',null,'multi_holder','identity','equivalent']]);
 assert.deepEqual(a.results[0].diagnostics.holders.map(h=>h.spelling).sort(),['21io','tmdb_6950']);
 assert.equal(a.plans.length,0,'a deferred Film is no work item');
 const divergent=blank(),divBodies=new Map();outbreak(divergent);pointer(divergent,'21io',divBodies,{a:1});pointer(divergent,'tmdb_6950',divBodies,{b:2});
 assert.equal((await plan(divergent,['21io'],{bodies:divBodies})).results[0].diagnostics.comparison,'divergent');
 const unknown=blank(),unkBodies=new Map();outbreak(unknown);pointer(unknown,'21io',unkBodies);sqlite(unknown,fingerprintRow('tmdb_6950'));
 assert.equal((await plan(unknown,['21io'],{bodies:unkBodies})).results[0].diagnostics.comparison,'unknown');
 // A pointer whose body is not in R2 is unproven, never a holder and never absence.
 const unproven=blank();outbreak(unproven);sqlite(unproven,`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES ('21io','enrichment/films/21io/predictions.json','x',${q(AT)},'{}')`);
 assert.deepEqual((await plan(unproven,['21io'])).results.map(r=>[r.action,r.reason,r.layer]),[['defer','unproven_body','identity']]);
}

// 5. Coverage refusals are typed deferrals in S1's vocabulary, and no ratings fact is read as absence.
{
 const partial=blank();film(partial,'film:outbreak',[['letterboxd','21io'],['tmdb','6950']]);
 putDocument(partial,'letterboxd/facts/links.json',{'letterboxd:21io':'fact-a'});putRecord(partial,'fact-a',{letterboxd:'21io'});
 assert.deepEqual((await plan(partial,['21io'])).results.map(r=>[r.action,r.reason,r.layer]),[['defer','coverage_partial','coverage']]);
 const unresolved=blank();film(unresolved,'film:a',[['letterboxd','lid-a']]);film(unresolved,'film:other',[['letterboxd','lid-b']]);film(unresolved,'film:third',[['letterboxd','lid-b',0]]);
 putDocument(unresolved,'letterboxd/facts/links.json',{'letterboxd:lid-a':'fact-a','letterboxd:lid-b':'fact-a'});putRecord(unresolved,'fact-a',{letterboxd:'lid-a'});
 assert.equal((await plan(unresolved,['lid-a'])).results[0].reason,'coverage_unresolved');
 const held=blank();outbreak(held);sqlite(held,"UPDATE ratings_domain_authority SET cutover='held',generation=generation+1 WHERE id=1");
 assert.equal((await plan(held,['21io'])).results[0].reason,'coverage_held');
 const missing=blank();film(missing,'film:outbreak',[['letterboxd','21io']]);
 assert.equal((await plan(missing,['21io'])).results[0].reason,'coverage_unreadable','no link document is unavailable evidence, not absence');
 let seen=0;
 const moving=blank();outbreak(moving);
 const answer=await plan(moving,['21io'],{onQuery:async text=>{if(text.includes('ratings_domain_authority')&&++seen===2)sqlite(moving,'UPDATE ratings_domain_authority SET generation=9 WHERE id=1');}});
 assert.equal(answer.results[0].reason,'coverage_moved','a ratings marker that moved during the read');
 assert.equal(answer.plans.length,0);
}

// 6. Retries of the OTHER spellings stay on their original keys: an active backoff, exhaustion or a hold on another spelling defers the Film; the work key's own record is not decided here.
{
 const bodies=new Map(),file=blank();outbreak(file);pointer(file,'21io',bodies);
 const now=1_000_000;
 const ask=retries=>plan(file,['21io'],{bodies,retries,now});
 assert.deepEqual((await ask({tmdb_6950:{attempts:10}})).results.map(r=>r.reason),['retry_exhausted_other_spelling']);
 assert.deepEqual((await ask({tmdb_6950:{attempts:1,retryAt:now+5000}})).results.map(r=>r.reason),['retry_pending_other_spelling']);
 assert.deepEqual((await ask({tmdb_6950:{held:true}})).results.map(r=>r.reason),['retry_held_other_spelling']);
 assert.deepEqual((await ask({tmdb_6950:{attempts:1,retryAt:now-1}})).results.map(r=>[r.action,r.workKey]),[['work','21io']],'an elapsed backoff on the other spelling does not defer');
 assert.deepEqual((await ask({'21io':{attempts:10,held:true}})).results.map(r=>[r.action,r.workKey]),[['work','21io']],'the work key own record is decided elsewhere');
 assert.deepEqual((await ask(null)).results.map(r=>r.action),['work']);
 assert.equal((await ask({tmdb_6950:{attempts:10}})).plans.length,0,'a deferral is no work item and consumes no retry');
}

// 7. Identity states: retired and TV survivors, multi-lid Films, unknown ids.
{
 const file=blank();
 film(file,'film:multi',[['letterboxd','lid-a'],['letterboxd','lid-a2'],['tmdb','7']]);
 putDocument(file,'letterboxd/facts/links.json',{});
 const answer=await plan(file,['lid-a','lid-a2','tmdb_7']);
 assert.equal(answer.plans.length,1,'three spellings of one Film are one work item');
 assert.deepEqual(answer.results.map(r=>r.action),['work','collapsed','collapsed']);
 assert.equal(answer.plans[0].workKey,'lid-a');
 const retired=blank();film(retired,'film:r',[['letterboxd','lid-r'],['tmdb','9'],['tmdb_tv','5']]);retire(retired,'film:r','9','1','lidr','r0');putDocument(retired,'letterboxd/facts/links.json',{});
 const gone=await plan(retired,['tmdb_9','lid-r']);
 assert.deepEqual(gone.results.map(r=>[r.queueId,r.action,r.reason]),[['tmdb_9','defer','retired'],['lid-r','work','d6a_first']],'a retired movie spelling is out; the survivor is work under its lid');
 const tv=await plan(retired,['tmdb_tv:5']);
 assert.deepEqual(tv.results.map(r=>[r.action,r.reason]),[['defer','tv_key']],'a TV number is never a work key');
 const unknown=await plan(file,['zzzz']);
 assert.equal(unknown.results[0].action,'defer');assert.equal(unknown.plans.length,0,'a spelling with no claim is no work');
 assert.deepEqual((await plan(file,[])).results,[]);
 assert.deepEqual((await plan(file,[null,'',7])).results,[],'only non-empty strings are queue ids');
}

// 8. A bounded batch: independent Films, one Film presented under two spellings, one multi-holder, one unproven; one call. The reads are set-based inside the delivered readers: the cost grows with a
// small constant per Film (two identity captures, the opening and the closing one of the coverage, about one statement per Film each, plus the coverage reads), never with a per-Film aggregate or the
// ratings index per Film. The measurement is reported, and the bound asserted is linear with that constant, so a per-Film N+1 would fail it.
{
 const measured=[];
 for(const size of [10,40,65]){
  const file=blank(),bodies=new Map();
  const ids=[];
  for(let i=0;i<size;i++){film(file,'film:m'+i,[['letterboxd','m'+i]]);ids.push('m'+i);}
  film(file,'film:two',[['letterboxd','two-lid'],['tmdb','4242']]);ids.push('two-lid','tmdb_4242');
  film(file,'film:dual',[['letterboxd','dual-a'],['tmdb','5151']]);pointer(file,'dual-a',bodies,{a:1});pointer(file,'tmdb_5151',bodies,{b:2});ids.push('dual-a');
  putDocument(file,'letterboxd/facts/links.json',{});
  pointer(file,'m3',bodies);
  const answer=await plan(file,ids,{bodies});
  assert.equal(answer.results.length,ids.length);
  assert.equal(answer.plans.length,size+1,'the independent Films and the two-spelling Film');
  assert.equal(one(answer,'m3').reason,'unique_holder');assert.equal(one(answer,'m4').reason,'d6a_first');
  assert.equal(one(answer,'tmdb_4242').action,'collapsed');
  assert.equal(one(answer,'dual-a').reason,'multi_holder');
  const statements=answer.evidence.identity.statements+answer.evidence.coverage.statements;
  assert.ok(statements<=2*ids.length+10,'linear with a small constant: '+statements+' statements for '+ids.length+' queue ids');
  measured.push({queueIds:ids.length,films:answer.evidence.films,statements,identityMs:answer.evidence.identity.ms,coverageMs:answer.evidence.coverage.ms});
 }
 // Growth between sizes: the marginal cost per extra queue id stays at the constant, it does not rise.
 const slope=(a,b)=>(b.statements-a.statements)/(b.queueIds-a.queueIds);
 assert.ok(slope(measured[1],measured[2])<=slope(measured[0],measured[1])+0.25,'the marginal statements per queue id do not rise with the batch');
 console.log('work plan statements per batch:',JSON.stringify(measured));
}

// 9. The coverage vocabulary: every S2c reason maps to a refusal and nothing unknown maps to complete.
{
 assert.equal(coverageCodeOf({read:'complete',basis:'coverage_complete',write:'first_write'}),'complete');
 assert.equal(coverageCodeOf({read:'incomplete',basis:'d6a',readReason:'seeds_absent',write:'first_write'}),'absent_seeds');
 for(const [reason,code] of [['partial_seeds','partial'],['unresolved_candidate','unresolved'],['ratings_held','held'],['ratings_moved','moved'],['identity_moved','moved'],['ratings_unreadable','unreadable'],['ratings_unavailable','unreadable'],['discovery_cap','unreadable'],['something_new','unavailable']])assert.equal(coverageCodeOf({read:'defer',readReason:reason,write:'none'}),code,reason);
 assert.equal(coverageCodeOf(null),'unavailable');
 assert.equal(coverageCodeOf({read:'complete',basis:'coverage_complete',write:'none'}),'unavailable','a complete read that is not a qualified write is not complete');
}

console.log('prediction-work-plan: ok');
