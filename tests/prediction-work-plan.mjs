// AIR-712 S4, first slice. The canonical work-key planner over the delivered S1, S2b and S2c, on the real migration chain. Synthetic fixtures only; nothing calls Cloudflare or production.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {coverageCodeOf,planPredictionWork} from '../src/prediction-work-plan.js';
import {readPredictionIdentityObservations} from '../src/prediction-identity-reader.js';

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
// A lineage row: the alias-specific storage path differs per spelling, the content hash is the comparable ancestry.
const lineage=(file,spelling,hash,at=AT)=>sqlite(file,`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES (${q(spelling)},${q(at)},${q('enrichment/films/'+spelling+'/predictions/versions/'+hash+'.json')},${q(hash)},'{}')`);
const fingerprintRow=spelling=>`INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,r2_key,content_sha256,features_json) VALUES (${q(spelling)},'h',1,1,${q(AT)},'k','s','{}')`;
const lineageRow=spelling=>`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES (${q(spelling)},${q(AT)},'k','s','{}')`;
const envOf=(file,bodies=new Map(),onQuery=null)=>({DB:d1Standin(file,{onQuery}),BUCKET:{async get(key){const text=bodies.get(key);return text==null?null:{text:async()=>text};}}});
const plan=(file,ids,{bodies=new Map(),retries=null,now=Date.now(),onQuery=null,mode='rebuild',admitted=null}={})=>planPredictionWork(envOf(file,bodies,onQuery),ids,{retries,now,mode,admitted});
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
 // ADR 0229 decision 3: equivalent needs the same immutable body hash AND the same lineage ancestry; the storage paths are alias-specific and never compared.
 const sameBody={same:1};
 const ancestry=async(label,expected,setup)=>{
  const file=blank(),bodies=new Map();outbreak(file);pointer(file,'21io',bodies,sameBody);pointer(file,'tmdb_6950',bodies,sameBody);setup(file);
  const answer=await plan(file,['21io'],{bodies});
  assert.equal(answer.results[0].reason,'multi_holder',label);
  assert.equal(answer.results[0].diagnostics.comparison,expected,label);
  assert.equal(answer.plans.length,0,label+': never a work item, never a winner');
 };
 await ancestry('the same body and the same ancestry under different paths','equivalent',file=>{lineage(file,'21io','h1','2026-11-01T00:00:00.000Z');lineage(file,'tmdb_6950','h1','2026-11-01T00:00:00.000Z');});
 await ancestry('the same body and no ancestry on either side','equivalent',()=>{});
 await ancestry('the same current body but a different lineage hash','divergent',file=>{lineage(file,'21io','h1');lineage(file,'tmdb_6950','h2');});
 await ancestry('the same current body, lineage on one side only','divergent',file=>{lineage(file,'21io','h1');});
 await ancestry('the same body and the same hashes in a different order of replacement','divergent',file=>{lineage(file,'21io','h1','2026-11-01T00:00:00.000Z');lineage(file,'21io','h2','2026-11-02T00:00:00.000Z');lineage(file,'tmdb_6950','h2','2026-11-01T00:00:00.000Z');lineage(file,'tmdb_6950','h1','2026-11-02T00:00:00.000Z');});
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

// 8. One coherent decision per Film. The readers capture the identity in parts (a batch of more than 65 queue ids is split in halves, each half with its own capture and its own digest), so the
// spellings of one Film can fall on both sides of a capture boundary. Here `lid-a` is in the first part and `lid-old`, which reaches the same survivor through a redirect, in the second; the redirect
// changes between the opening and the closing read. The moved spelling vetoes the Film although the other one is ready; an independent Film in the unaffected part stays work.
{
 const file=blank();
 film(file,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);film(file,'film:old',[['letterboxd','lid-old']]);film(file,'film:b',[['letterboxd','lid-b']]);
 sqlite(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:a','"+AT+"')");
 const fillers=[];
 for(let i=0;i<70;i++){film(file,'film:x'+i,[['letterboxd','x'+i]]);fillers.push('x'+i);}
 putDocument(file,'letterboxd/facts/links.json',{});
 const ids=['lid-a',...fillers,'lid-old'];
 let bumped=false;
 const answer=await plan(file,ids,{onQuery:async text=>{
  if(!bumped&&text.startsWith('SELECT mode, generation, queue_generation')){bumped=true;sqlite(file,"UPDATE film_redirect SET to_film_id='film:b' WHERE from_id='film:old'");}
 }});
 const byId=Object.fromEntries(answer.results.map(r=>[r.queueId,r]));
 assert.equal(byId['lid-old'].action,'defer');assert.equal(byId['lid-old'].reason,'identity_moved');
 assert.equal(byId['lid-a'].action,'defer','a ready spelling does not hide a moved spelling of the same survivor');
 assert.equal(byId['lid-a'].reason,'identity_moved');assert.equal(byId['lid-a'].layer,'identity');
 const firstPart=fillers.slice(0,10);
 for(const id of firstPart)assert.equal(byId[id].action,'work',id+' is an independent Film in the unaffected capture');
 assert.ok(!answer.plans.some(plan=>plan.filmId==='film:a'),'the contradicted Film is never work');
 // Without the movement the same list is one coherent Film: the survivor is work once and the redirect spelling collapses into it.
 const calm=blank();
 film(calm,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);film(calm,'film:old',[['letterboxd','lid-old']]);
 sqlite(calm,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old','film:a','"+AT+"')");
 for(let i=0;i<70;i++)film(calm,'film:x'+i,[['letterboxd','x'+i]]);
 putDocument(calm,'letterboxd/facts/links.json',{});
 const still=await plan(calm,ids);
 const stillById=Object.fromEntries(still.results.map(r=>[r.queueId,r]));
 assert.deepEqual([stillById['lid-a'].action,stillById['lid-old'].action],['work','collapsed'],'two spellings across a capture boundary are one work item when nothing moved');
 assert.equal(still.plans.filter(plan=>plan.filmId==='film:a').length,1);
 // An excluded retired spelling is no veto of the independently proven surviving key.
 const retired=blank();film(retired,'film:r',[['letterboxd','lid-r'],['tmdb','9']]);retire(retired,'film:r','9','1','lidr','r0');putDocument(retired,'letterboxd/facts/links.json',{});
 const survivor=await plan(retired,['tmdb_9','lid-r']);
 assert.deepEqual(survivor.results.map(r=>[r.queueId,r.action,r.reason]),[['tmdb_9','defer','retired'],['lid-r','work','d6a_first']]);
 // Two ready spellings that disagree about the Film (a different holder per read) fail the Film closed.
 const holder=blank(),holderBodies=new Map();outbreak(holder);pointer(holder,'tmdb_6950',holderBodies);
 const moved=await plan(holder,['21io','tmdb_6950'],{bodies:holderBodies});
 assert.equal(moved.plans.length,1,'consistent spellings of one Film are one work item');
}

// 8b. The defences the real readers make unreachable are proven with injected reader results: two ready spellings of one Film that tell different stories, and holder evidence that cannot be compared.
{
 const clone=value=>JSON.parse(JSON.stringify(value));
 const file=blank();film(file,'film:a',[['letterboxd','lid-a'],['tmdb','7']]);putDocument(file,'letterboxd/facts/links.json',{});
 const real=await readPredictionIdentityObservations(envOf(file),['lid-a','tmdb_7']);
 assert.deepEqual(real.results.map(r=>r.status),['ready','ready']);
 const tampered=change=>({identity:async()=>{const copy=real.results.map(r=>({...r,facts:r.facts,token:clone(r.token)}));change(copy);return {results:copy,evidence:real.evidence};}});
 const ids=['lid-a','tmdb_7'];
 for(const [label,change] of [
  ['a different authorized set',copy=>{copy[1]={...copy[1],authorized:['lid-a']};}],
  ['a different holder',copy=>{copy[1]={...copy[1],representative:'lid-a'};}],
  ['a different capture generation',copy=>{copy[1].token.generation=copy[1].token.generation+1;}],
  ['a different prediction generation',copy=>{copy[1].token.predictionGeneration=copy[1].token.predictionGeneration+1;}],
 ]){
  const answer=await planPredictionWork(envOf(file),ids,{readers:tampered(change)});
  assert.deepEqual(answer.results.map(r=>[r.action,r.reason,r.layer]),[['defer','identity_inconsistent','identity'],['defer','identity_inconsistent','identity']],label);
  assert.equal(answer.plans.length,0,label+': the Film fails closed');
 }
 const same=await planPredictionWork(envOf(file),ids,{readers:tampered(()=>{})});
 assert.equal(same.plans.length,1,'untampered results are one coherent Film');
 // Holder evidence that cannot be compared is `unknown`, never `equivalent`.
 const holder=(spelling,extra={})=>({spelling,pointer:[{r2Key:'k',contentSha256:'h',stamp:AT,bodyVerified:true}],fingerprint:[],lineage:[],...extra});
 const synthetic=bags=>({identity:async()=>({results:[{queueId:'lid-a',status:'defer',reason:'multi_holder',filmId:'film:a',authorized:['lid-a','tmdb_7'],facts:null,representative:null,observation:null,token:{survivor:'film:a',facts:bags}}],evidence:{statements:0}}),coverage:async()=>({results:[],evidence:null})});
 const comparison=async bags=>(await planPredictionWork(envOf(file),['lid-a'],{readers:synthetic(bags)})).results[0].diagnostics.comparison;
 assert.equal(await comparison([holder('lid-a'),holder('tmdb_7')]),'equivalent','verified, same body, no ancestry');
 assert.equal(await comparison([holder('lid-a'),holder('tmdb_7',{pointer:[{r2Key:'k',contentSha256:'h',stamp:AT,bodyVerified:false}]})]),'unknown','an unverified body is not comparable');
 assert.equal(await comparison([holder('lid-a'),holder('tmdb_7',{pointer:[{r2Key:'k',contentSha256:'h',stamp:AT}]})]),'unknown','a body with no verification flag is not comparable');
 assert.equal(await comparison([holder('lid-a'),holder('tmdb_7',{lineage:[{r2Key:'k',stamp:AT}]})]),'unknown','a lineage row without its hash cannot be compared');
 assert.equal(await comparison([holder('lid-a'),holder('tmdb_7',{lineage:[{r2Key:'k',contentSha256:'x'}]})]),'unknown','a lineage row without its stamp cannot be ordered');
 assert.equal(await comparison([holder('lid-a'),holder('tmdb_7',{pointer:[],fingerprint:[{r2Key:'k',contentSha256:'f'}]})]),'unknown','a fingerprint-only holder is not comparable with a pointer');
 assert.equal(await comparison([holder('lid-a'),holder('tmdb_7',{pointer:[{r2Key:'k',contentSha256:'h',stamp:AT,bodyVerified:true},{r2Key:'k2',contentSha256:'h2',stamp:AT,bodyVerified:true}]})]),'unknown','two pointer rows on one spelling cannot be compared');
 assert.equal(await comparison([holder('lid-a'),holder('tmdb_7',{pointer:[{r2Key:'k',contentSha256:'other',stamp:AT,bodyVerified:true}]})]),'divergent');
 assert.equal(await comparison([holder('lid-a')]),'unknown','one holder is not a comparison');
 assert.equal(await comparison([{spelling:'lid-a',pointer:null,fingerprint:[],lineage:[]},holder('tmdb_7')]),'unknown','a bag without its rows');
 assert.equal(await comparison(null),'unknown','no bags at all');
}

// 9. Persisted requests (mode `request`). The stored requests are NOT the admitted candidates: a stale queue, manifest or stage can name any spelling, alone, reversed or in a subset. The no-holder
// representative therefore comes from `admitted`, the candidates of the CURRENT admission, and never from the stored list; a request is accepted only if it IS the work key; and without admission
// evidence a request for a Film with no holder is refused. A Film with exactly one holder needs no representative.
{
 const accepted=answer=>answer.results.filter(r=>r.action==='work').map(r=>r.queueId);
 const reasons=answer=>Object.fromEntries(answer.results.map(r=>[r.queueId,r.reason]));
 // A unique holder: the work key is the holder, whatever the order, the subset or the admission evidence.
 const bodies=new Map(),holder=blank();outbreak(holder);pointer(holder,'tmdb_6950',bodies);
 for(const ids of [['21io'],['tmdb_6950'],['21io','tmdb_6950'],['tmdb_6950','21io']]){
  for(const admitted of [null,['21io'],['tmdb_6950'],['21io','tmdb_6950'],['tmdb_6950','21io']]){
   const answer=await plan(holder,ids,{bodies,mode:'request',admitted});
   assert.deepEqual(accepted(answer),ids.includes('tmdb_6950')?['tmdb_6950']:[],'holder, requests '+ids+' admitted '+admitted);
   if(ids.includes('21io'))assert.deepEqual([reasons(answer)['21io'],answer.results.find(r=>r.queueId==='21io').workKey],['not_work_key','tmdb_6950'],'the other spelling is refused, never rerouted');
   assert.equal(answer.plans.length,ids.includes('tmdb_6950')?1:0,'holder plans, requests '+ids);
  }
 }
 // No holder. The current admission is ['21io','tmdb_6950'], so the rebuild picks 21io.
 const none=blank();outbreak(none);
 const rebuild=await plan(none,['21io','tmdb_6950']);
 assert.equal(rebuild.plans[0].workKey,'21io');
 const admitted=['21io','tmdb_6950'];
 // the reproduction of the review: the other spelling ALONE is not made the work key by appearing alone
 const alone=await plan(none,['tmdb_6950'],{mode:'request',admitted});
 assert.deepEqual(alone.results.map(r=>[r.queueId,r.action,r.reason,r.workKey]),[['tmdb_6950','defer','not_work_key','21io']]);
 assert.equal(alone.plans.length,0,'a stale non-representative request yields no plan');
 for(const ids of [['21io'],['21io','tmdb_6950'],['tmdb_6950','21io']]){
  const answer=await plan(none,ids,{mode:'request',admitted});
  assert.deepEqual(accepted(answer),['21io'],'only the representative is accepted, requests '+ids);
  assert.equal(answer.plans.length,1);assert.equal(answer.plans[0].workKey,rebuild.plans[0].workKey,'the request path agrees with the rebuild');
  if(ids.includes('tmdb_6950'))assert.equal(reasons(answer).tmdb_6950,'not_work_key');
 }
 // the current admission decides: reversing it changes the representative, the stored order does not
 const reversed=await plan(none,['21io','tmdb_6950'],{mode:'request',admitted:['tmdb_6950','21io']});
 assert.deepEqual(accepted(reversed),['tmdb_6950']);assert.equal(reasons(reversed)['21io'],'not_work_key');
 const rebuildReversed=await plan(none,['tmdb_6950','21io']);
 assert.equal(rebuildReversed.plans[0].workKey,'tmdb_6950','the rebuild on the reversed admission agrees');
 // admitted holds a subset of the Film's spellings: only that spelling can be the representative
 assert.deepEqual(accepted(await plan(none,['21io','tmdb_6950'],{mode:'request',admitted:['tmdb_6950']})),['tmdb_6950']);
 // no admission evidence: every request for a Film with no holder is refused, even the right one
 for(const ids of [['21io'],['tmdb_6950'],['21io','tmdb_6950'],['tmdb_6950','21io']]){
  const answer=await plan(none,ids,{mode:'request'});
  assert.deepEqual(answer.results.map(r=>[r.action,r.reason,r.layer]),ids.map(()=>['defer','representative_unavailable','work_key']),'no admission evidence, requests '+ids);
  assert.equal(answer.plans.length,0);
 }
 assert.equal((await plan(none,['21io'],{mode:'request',admitted:undefined})).results[0].reason,'representative_unavailable','an undefined admission is no evidence');
 assert.equal((await plan(none,['21io'],{mode:'request',admitted:'21io'})).results[0].reason,'representative_unavailable','an admission that is not a list is no evidence');
 // a Film the current admission does not contain is not admitted, holder or not
 for(const admittedList of [[],['zzzz']]){
  assert.deepEqual((await plan(none,['21io'],{mode:'request',admitted:admittedList})).results.map(r=>[r.action,r.reason]),[['defer','not_admitted']],'no spelling in the admission '+JSON.stringify(admittedList));
  assert.deepEqual((await plan(holder,['tmdb_6950'],{bodies,mode:'request',admitted:admittedList})).results.map(r=>[r.action,r.reason]),[['defer','not_admitted']]);
 }
 // the selected no-holder key is an authorized spelling of the Film (S1 refuses anything else)
 assert.ok(rebuild.plans[0].identity.authorized.includes(rebuild.plans[0].workKey));
 // Known moved, conflicting and unproven deferrals are unchanged in request mode, and nothing is rerouted.
 const multi=blank(),multiBodies=new Map();outbreak(multi);pointer(multi,'21io',multiBodies);pointer(multi,'tmdb_6950',multiBodies);
 assert.equal((await plan(multi,['21io'],{bodies:multiBodies,mode:'request',admitted:['21io']})).results[0].reason,'multi_holder');
 const partial=blank();film(partial,'film:outbreak',[['letterboxd','21io'],['tmdb','6950']]);
 putDocument(partial,'letterboxd/facts/links.json',{'letterboxd:21io':'fact-a'});putRecord(partial,'fact-a',{letterboxd:'21io'});
 assert.equal((await plan(partial,['21io'],{mode:'request',admitted:['21io']})).results[0].reason,'coverage_partial');
}

// 10. The input contract: the candidates are those the queue already admits, in its admission order, and for a Film with no holder the work key is the first spelling the queue admits. The ACTUAL
// `allEnrichmentFilms` of `main` (its source is run as it is, not copied) produces the candidates here; the planner adds no selection rule of its own and keeps the policy exclusions.
{
 const source=fs.readFileSync('src/enrichment.js','utf8');
 const start=source.indexOf('function eligibleEnrichmentFilms(report)'),end=source.indexOf('function modelMetadata(film)');
 assert.ok(start>0&&end>start,'the main helper is found in src/enrichment.js');
 const helper=vm.runInNewContext(source.slice(start,end)+';allEnrichmentFilms',{});
 const admitted=(report,catalog)=>Array.from(helper(report,catalog),f=>String(f.id));
 const catalogOf=films=>Object.fromEntries(films.map(f=>[f.id,f]));
 const file=blank();
 film(file,'film:multi',[['letterboxd','lid-b'],['letterboxd','lid-a'],['tmdb','7']]);
 film(file,'film:w',[['letterboxd','zlid'],['tmdb','4242']]);
 film(file,'film:same',[['letterboxd','alias_one'],['tmdb','42']]);
 film(file,'film:r',[['letterboxd','lid-r'],['tmdb','9']]);retire(file,'film:r','9','1','lidr','r0');
 putDocument(file,'letterboxd/facts/links.json',{});
 // Multiple lids: the catalogue presents each lid as its own entry (no tmdbId), the helper admits both in id order.
 let ids=admitted({films:[]},catalogOf([{id:'lid-b',title:'M'},{id:'lid-a',title:'M'}]));
 assert.deepEqual(ids,['lid-a','lid-b']);
 let answer=await plan(file,ids);
 assert.equal(answer.plans.length,1);assert.equal(answer.plans[0].workKey,ids[0],'the work key is the first spelling the queue admits');
 assert.deepEqual(answer.results.map(r=>r.action),['work','collapsed']);
 // Watchlist against catalogue ordering: the Watchlist entry (no tmdbId) and the catalogue entry (tmdbId) are two identities for one Film. The order is the helper's.
 for(const watchlistId of ['zlid','alid']){
  const f=blank();film(f,'film:w',[['letterboxd',watchlistId],['tmdb','4242']]);putDocument(f,'letterboxd/facts/links.json',{});
  ids=admitted({films:[{id:watchlistId,title:'W'}]},catalogOf([{id:'tmdb_4242',tmdbId:'4242',title:'W'}]));
  assert.equal(ids.length,2,'two identities of one Film are both admitted today');
  answer=await plan(f,ids);
  assert.equal(answer.plans.length,1,watchlistId);assert.equal(answer.plans[0].workKey,ids[0],'the representative is the first the queue admits ('+watchlistId+')');
 }
 // The same tmdbId is one identity: the helper admits one id and the planner keeps it as the work key.
 ids=admitted({films:[{id:'alias_one',tmdbId:'42',title:'S'}]},catalogOf([{id:'tmdb_42',tmdbId:'42',title:'S'}]));
 assert.equal(ids.length,1);
 answer=await plan(file,ids);
 assert.deepEqual(answer.results.map(r=>[r.queueId,r.action,r.workKey]),[[ids[0],'work',ids[0]]]);
 // A retired movie spelling against its surviving key: both are admitted, the retired one is deferred, the survivor is work. A policy-excluded entry is never admitted, so it is never planned.
 ids=admitted({films:[]},catalogOf([{id:'tmdb_9',tmdbId:'9',title:'R'},{id:'lid-r',title:'R'},{id:'lid-x',title:'X',queuePolicyExcluded:true}]));
 assert.deepEqual(ids,['lid-r','tmdb_9'],'the policy-excluded entry is not admitted');
 answer=await plan(file,ids);
 assert.deepEqual(answer.results.map(r=>[r.queueId,r.action,r.reason]),[['lid-r','work','d6a_first'],['tmdb_9','defer','retired']]);
}

// 11. A mixed batch with complete record and settlement evidence, shared aliases, Films presented under two spellings, holders, and more than one chunk (the readers chunk at 80). The statements, the R2
// reads, the link document reads and an allocation proxy are measured on the actual path and reported; the asserted bound is linear, so a per-Film N+1 or a per-alias coverage would fail it.
{
 const measure=async size=>{
  const file=blank(),bodies=new Map();
  const index={};
  const ids=[];
  for(let i=0;i<size;i++){
   film(file,'film:f'+i,[['letterboxd','l'+i],['tmdb',String(1000+i)]]);
   if(i%5===0)pointer(file,i%2?'tmdb_'+(1000+i):'l'+i,bodies,{p:i});
  }
  // complete coverage with a settled candidate shared between Films: Film k lists the lid of Film k+size as a candidate, owned elsewhere
  for(let k=0;k<Math.floor(size/2);k++){
   film(file,'film:c'+k,[['letterboxd','c'+k]]);
   index['letterboxd:l'+k]='fact-'+k;index['tmdb:'+(1000+k)]='fact-'+k;index['letterboxd:c'+k]='fact-'+k;
   putRecord(file,'fact-'+k,{letterboxd:'l'+k,tmdb:String(1000+k)});
  }
  // shared aliases: three Films point their seeds at one record whose alias list also names a lid of another Film
  film(file,'film:shared',[['letterboxd','shared-owner']]);
  for(let k=Math.floor(size/2);k<Math.floor(size/2)+3;k++){index['letterboxd:l'+k]='fact-shared';index['tmdb:'+(1000+k)]='fact-shared';}
  index['letterboxd:shared-owner']='fact-shared';
  putRecord(file,'fact-shared',{letterboxd:'l'+Math.floor(size/2),tmdb:String(1000+Math.floor(size/2))});
  putDocument(file,'letterboxd/facts/links.json',index);
  for(let i=0;i<size;i++){ids.push('l'+i);if(i%4===0)ids.push('tmdb_'+(1000+i));}
  const counters={statements:0,linkBodies:0,recordReads:0,r2:0,identityRounds:0,factReads:0,ratingsRounds:0};
  const bucket=bodies;
  const env={DB:d1Standin(file,{onQuery:async text=>{counters.statements++;if(text.includes('FROM film_person_authority')&&text.includes("json_object('rows'"))counters.identityRounds++;if(text.includes('UNION ALL')&&text.includes('prediction_pointer'))counters.factReads++;if(text.includes('FROM ratings_domain_authority')&&text.includes("json_object('rows'"))counters.ratingsRounds++;if(text.includes('WITH g AS')&&text.includes('letterboxd/facts/links.json'))counters.linkBodies++;if(text.includes('WITH g AS')&&text.includes('letterboxd/facts/films/'))counters.recordReads++;}}),BUCKET:{async get(key){counters.r2++;const text=bucket.get(key);return text==null?null:{text:async()=>text};}}};
  const before=process.memoryUsage().heapUsed;
  const answer=await planPredictionWork(env,ids,{retries:null,now:Date.now()});
  const heap=Math.max(0,process.memoryUsage().heapUsed-before);
  const works=answer.results.filter(r=>r.action==='work').length,collapsed=answer.results.filter(r=>r.action==='collapsed').length,defers=answer.results.filter(r=>r.action==='defer').length;
  return {size,queueIds:ids.length,films:answer.evidence.films,carriers:answer.evidence.carriers,coverageInputs:answer.evidence.coverageInputs,works,collapsed,defers,plans:answer.plans.length,statements:counters.statements,identityRounds:counters.identityRounds,factReads:counters.factReads,ratingsRounds:counters.ratingsRounds,linkBodies:counters.linkBodies,recordReads:counters.recordReads,r2Gets:counters.r2,coverageDocuments:answer.evidence.coverage?.documents??null,recordChunkRecords:answer.evidence.coverage?.recordChunkRecords??null,recordChunkBytes:answer.evidence.coverage?.recordChunkBytes??null,heapProxyBytes:heap,identityMs:answer.evidence.identity.ms,coverageMs:answer.evidence.coverage?.ms??null};
 };
 const small=await measure(20),mid=await measure(60),large=await measure(130);
 for(const run of [small,mid,large]){
  assert.equal(run.works+run.collapsed+run.defers,run.queueIds,'every candidate is answered once');
  assert.equal(run.carriers,run.films,'coverage is read once per Film, from the carrier, never per alias');
  assert.equal(run.coverageInputs,run.films,'the coverage reader was handed one identity result per Film');
  assert.equal(run.linkBodies,1,'the link document body is read once for the whole batch, not per Film or per alias');
  assert.ok(run.plans>0&&run.collapsed>0&&run.defers===0);
 }
 assert.ok(large.size>80,'the batch crosses the readers chunk of 80');
 const perFilm=run=>run.statements/run.films;
 assert.ok(perFilm(large)<=perFilm(small)+0.5,'the statements per Film do not rise with the batch: '+perFilm(small).toFixed(2)+' -> '+perFilm(large).toFixed(2));
 // The identity rounds are bounded per CAPTURE (the resolver splits a batch at 65 claim rows), two passes (the opening read and the closing read of the coverage); the fact reads are chunks of 80; the
 // link document body is one read. The bound below is a regression guard taken from this measurement, not a product cap: a per-Film or per-alias statement would exceed it.
 assert.ok(large.statements<=3*large.films+30,'linear with a small constant: '+large.statements+' statements for '+large.films+' Films');
 // Fact reads: two spellings per Film, chunks of 80 spellings, read twice per pass (the facts and the closing facts), over two passes: exactly 4 x ceil(spellings / 80), never per Film.
 for(const run of [small,mid,large])assert.equal(run.factReads,4*Math.ceil(2*run.films/80),'fact reads are chunked at 80 spellings ('+run.films+' Films, '+run.factReads+' reads)');
 assert.ok(large.identityRounds<=2*large.films,'the identity rounds stay bounded per capture, not per Film: '+large.identityRounds);
 assert.ok(large.recordReads<=Math.ceil(large.films/4)+3,'fact records are read in chunks of four, not per Film: '+large.recordReads+' reads');
 console.log('work plan, mixed batch (measured, offline, sqlite stand-in; the heap value is a coarse allocation proxy, not a Worker memory figure):\n'+[small,mid,large].map(run=>JSON.stringify(run)).join('\n'));
}

// 12. The coverage vocabulary: every S2c reason maps to a refusal, and a qualification must be the exact write the holder state calls for. Nothing unknown maps to complete.
{
 const ready=reason=>({status:'ready',reason});
 const complete=write=>({read:'complete',basis:'coverage_complete',readReason:null,write,commit:false});
 const absent=write=>({read:'incomplete',basis:'d6a',readReason:'seeds_absent',write,commit:false});
 assert.equal(coverageCodeOf(complete('first_write'),ready('no_holder')),'complete');
 assert.equal(coverageCodeOf(complete('unique_holder'),ready('unique_holder')),'complete');
 assert.equal(coverageCodeOf(absent('first_write'),ready('no_holder')),'absent_seeds');
 assert.equal(coverageCodeOf(absent('unique_holder'),ready('unique_holder')),'absent_seeds');
 for(const [label,item,identity] of [
  ['a first write for a Film that has a holder',complete('first_write'),ready('unique_holder')],
  ['a unique holder write for a Film with none',complete('unique_holder'),ready('no_holder')],
  ['a write that is not a qualification',complete('none'),ready('no_holder')],
  ['an undefined write',complete(undefined),ready('no_holder')],
  ['an unknown write',complete('anything'),ready('no_holder')],
  ['a commit that is not false',{...complete('first_write'),commit:true},ready('no_holder')],
  ['a missing commit flag',(({commit,...rest})=>rest)(complete('first_write')),ready('no_holder')],
  ['no identity result',complete('first_write'),null],
  ['an identity result that is not ready',complete('first_write'),{status:'defer',reason:'no_holder'}],
  ['an unknown holder state',complete('first_write'),ready('something')],
  ['a D6-A read with the wrong write',absent('unique_holder'),ready('no_holder')],
  ['a complete read with a reason',{...complete('first_write'),readReason:'seeds_absent'},ready('no_holder')],
 ])assert.equal(coverageCodeOf(item,identity),'unavailable',label);
 for(const [reason,code] of [['partial_seeds','partial'],['unresolved_candidate','unresolved'],['ratings_held','held'],['ratings_moved','moved'],['identity_moved','moved'],['ratings_unreadable','unreadable'],['ratings_unavailable','unreadable'],['discovery_cap','unreadable'],['something_new','unavailable']])assert.equal(coverageCodeOf({read:'defer',readReason:reason,write:'none',commit:false},ready('no_holder')),code,reason);
 assert.equal(coverageCodeOf(null,null),'unavailable');
}

console.log('prediction-work-plan: ok');
