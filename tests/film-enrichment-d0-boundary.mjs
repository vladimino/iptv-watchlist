import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-723 (ADR 0244 node D0): offline proof of the Film metadata writer inventory and of the receipt boundary, on the REAL migration chain (the sqlite3-CLI D1 stand-in, no Worker, R2, D1 or Cloudflare access).
//
// This file asserts SEMANTICS of the current code and schema, so it can run as a continuous regression across parallel streams:
//   Part A  the scoped writer routes (which callers reach `writeFilmFacts` with a receipt mark, which one does not), the Worker-script membership of the scoped writer, the dormant producer-chain table, the dictionary producer.
//   Part B  the real writer and the real receipt state machine on the real chain: what the boundary does TODAY. Every `GAP` assertion is an explicit TRANSITION TEST that ADR 0244 node D1 replaces on purpose; it records behaviour, it does not forbid progress.
//   Part C  drift tolerance: the same assertions pass on a perturbed source inventory (an extra out-of-scope BUMP site and writer) and on a perturbed migration chain (an appended unrelated migration).
// It deliberately does NOT pin the last migration number, the number of triggers, the number of BUMP sites or the set of every film_metadata* SQL file: those are facts of the pinned SHA, reproduced by
// `node scripts/film-writer-inventory.mjs --sha a299878f3394fb8015ae849245d59148ad21a82f --markdown` (appendix A of the evidence report), not invariants. Nothing here is a migration, a writer or a production operation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {bundledModules,functionRanges,inventory,scanSource} from '../scripts/film-writer-inventory.mjs';

const SRC=path.resolve('src');
const load=name=>import(pathToFileURL(path.join(SRC,name)).href);

// ---------------------------------------------------------------------------------------------------------------- Part A: the inventory
const data=inventory({});
const key=item=>item.file+'|'+item.function;

// Semantic assertions over one inventory. Called on the real inventory and on a perturbed copy (Part C).
function semanticInventory(data,{bundled,worker,dictionarySource}){
 // A1. The scoped D18 routes: each reaches `writeFilmFacts` with a receipt mark, from a module that is in the Worker script. The owner route is the one caller without a receipt.
 // More callers are allowed (a new writer is judged by its own card); the scoped ones may not lose their receipt mark or leave the Worker script.
 const calls=new Map(data.writeFilmFacts.map(item=>[key(item),item]));
 for(const route of [
  'src/catalog-enrichment-units.js|kindOf','src/canonical-producer-adapters.js|applyFilmFacts','src/canonical-producer-adapters.js|filmFactsOperation',
  'src/canonical-metadata-sync-producer.js|applyFacts','src/canonical-metadata-sync-producer.js|factsKindOperation',
 ]){
  assert.ok(calls.has(route),'scoped route '+route+' reaches writeFilmFacts');
  assert.equal(calls.get(route).receiptMark,true,route+' passes a receipt mark');
  assert.equal(calls.get(route).bundled,true,route+' is in the Worker script');
 }
 assert.equal(calls.has('src/admin/film-metadata-route.js|filmMetaApply'),true);
 assert.equal(calls.get('src/admin/film-metadata-route.js|filmMetaApply').receiptMark,false,'the owner route writes with no receipt');

 // A2. The producer-chain dispatch table holds the writer by reference only and is not in the Worker script, and nothing imports it (a retirement target, D8d2).
 assert.equal(bundled.has('src/canonical-producers.js'),false,'src/canonical-producers.js is not in the Worker script');
 assert.deepEqual(data.importers['src/canonical-producers.js']??[],[],'nothing imports the producer-chain dispatch table');

 // A3. The dictionary producer reaches the writer only through `applyFilmFacts` and builds no `metadata` input at all (code lines, comments excluded).
 assert.doesNotMatch(dictionarySource,/metadata/i,'the dictionary producer never builds a film_metadata input');
 assert.match(dictionarySource,/applyFilmFacts/);

 // A4. The scoped writer's own revision BUMP is receipt-scoped and bundled; the membership writer and the merge transfer are the unscoped ones (the owner/merge routes stay outside the D18 witness).
 const writerBump=data.bumpSites.filter(item=>item.file==='src/canonical-film-writers.js'&&item.function==='writeFilmFacts');
 assert.equal(writerBump.length,1);
 assert.deepEqual([writerBump[0].receiptScoped,writerBump[0].bundled],[true,true]);
 assert.equal(data.bumpSites.some(item=>item.function==='setFilmMembership'&&!item.receiptScoped),true);
 assert.equal(data.bumpSites.some(item=>item.function==='mergeFilms'&&!item.receiptScoped),true);

 // A5. Legacy `metadata_sync` is reachable: its producer module and the Worker's own step are in the Worker script and `worker.js` calls it.
 assert.equal(bundled.has('src/canonical-metadata-sync-producer.js'),true);
 assert.match(worker,/CanonicalMetadataSync\.applyMetadataSync\(env,/);
 assert.match(worker,/pathname==='\/api\/sync\/metadata'/);
}
const dictionarySource=fs.readFileSync('src/canonical-dictionary-producer.js','utf8').split('\n').filter(line=>!/^\s*\/\//.test(line)).join('\n');
const workerSource=fs.readFileSync('src/worker.js','utf8');
const bundled=new Set(bundledModules({}));
semanticInventory(data,{bundled,worker:workerSource,dictionarySource});

// A6. The legacy repository is retired (AIR-875): the file is gone and no module under src/ or scripts/ constructs it.
assert.equal(fs.existsSync('src/canonical-repository.js'),false,'the legacy repository file is gone');
const repositoryUsers=[...fs.readdirSync('src',{recursive:true}).filter(name=>name.endsWith('.js')).map(name=>path.join('src',name)),...fs.readdirSync('scripts').filter(name=>name.endsWith('.mjs')).map(name=>path.join('scripts',name))].filter(file=>fs.readFileSync(file,'utf8').includes('createCanonicalRepository'));
assert.deepEqual(repositoryUsers,[],'no src or scripts module calls createCanonicalRepository');

// A7. The exact-proof settle is unreachable for the scoped production operations: the real `film_facts` readback of both producers answers a digest, never `evidence` (executed in B6 and below), and the
// receipt module is the only place that builds evidence for `mark_applied`. This is asserted on behaviour, not on "nobody may ever add a witness".
const adapterSource=fs.readFileSync('src/canonical-producer-adapters.js','utf8');
assert.doesNotMatch(adapterSource.split('\n').filter(line=>!/^\s*\/\//.test(line)).join('\n'),/\bevidence\s*:/,'filmFactsOperation.readback builds no evidence');

// A9. The scanner itself, on a synthetic file (guards the heuristic the table depends on).
{
 const text=['const SQL=\'INSERT INTO film_metadata (a) VALUES (?)\';','export async function w(env){','  statements.push([fenced.BUMP,[1]]);','  const tail=fenced.receiptTail(m,e);','  return writeFilmFacts(env,{receiptMark:m});','}','// writeFilmFacts( in a comment is ignored','function other(){','  statements.push([fenced.BUMP,[2]]);','}'].join('\n');
 const facts=scanSource('x.js',text);
 assert.deepEqual(facts.filmMetadataSql.map(item=>item.function),['SQL']);
 assert.deepEqual(facts.bumpSites.map(item=>[item.function,item.receiptScoped]),[['w',true],['other',false]]);
 assert.deepEqual(facts.writeFilmFacts.map(item=>[item.function,item.receiptMark]),[['w',true]]);
 assert.deepEqual(functionRanges(text.split('\n')).map(item=>item.name),['SQL','w','other']);
}

// ---------------------------------------------------------------------------------------------------------------- Part B: the receipt boundary, executed
const {fenced}=await load('canonical-mutations.js');
const {writeFilmFacts}=await load('canonical-film-writers.js');
const {assertWritable,readWriterGate}=await load('film-person-authority.js');
const R=await load('canonical-receipts.js');
const {receiptedWrite,reconcileReceipts,defineOperation,digestOf,requestIdOf,readReceipt}=R;
const {applyFilmFacts,filmFactsDigest,filmFactsOperation,producerRequestId}=await load('canonical-producer-adapters.js');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-d0-boundary-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const chainSql=chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
let template=path.join(root,'template.sqlite');
assert.equal(sqlite(template,chainSql).status,0);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
let n=0;
function database(){
 const file=path.join(root,'rw-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 assert.equal(sqlite(file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 assert.equal(sqlite(file,BASELINE).status,0);
 return file;
}
const envOf=(file,options)=>({DB:d1Standin(file,options)});
const AT='2026-12-05T10:00:00.000Z';
const LATER='2026-12-05T12:00:00.000Z';
const revision=(file,id)=>Number(one(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id='"+id+"'")??0);
const receipt=(file,requestId)=>rows(file,"SELECT state,attempts,applied_revision,error_class,planned_revision FROM canonical_write_receipt WHERE request_id='"+requestId+"'")[0];
const pendingRow=(file,requestId,{operation='film_facts',id,digest,planned=0,nextAt=AT})=>assert.equal(sqlite(file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('"+requestId+"','"+operation+"','epg','film','"+id+"','"+digest+"',"+planned+",2,'pending',1,'"+nextAt+"','"+AT+"','"+AT+"')").status,0);
const FACTS=id=>({id,at:AT,film:{contractVersion:1,originalTitle:'Fixture '+id,source:'tmdb'}});
const seedFilm=(file,id)=>assert.equal(sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('"+id+"',1,'"+AT+"')").status,0);

// B0. The schema facts D0 depends on. AIR-725 (node D1) has REPLACED the three D1 transition assertions (GAP-W, GAP-M, GAP-G) by their post-state: the witness columns, the measurement columns and the gate now exist and are inert
// (tests/film-enrichment-d1-measurement.mjs proves the rules). They name the objects D0 depends on and do not pin the migration number, the trigger count or unrelated columns.
async function schemaFacts(file){
 const columns=table=>rows(file,"SELECT name FROM pragma_table_info('"+table+"') ORDER BY cid").map(row=>row.name);
 // canonical_revision: the baseline columns are required; independent additive columns are allowed. D1 post-state: the request-id witness exists (GAP-W closed by migration 0063).
 for(const name of ['kind','id','revision','updated_at','last_request_id','last_request_revision'])assert.equal(columns('canonical_revision').includes(name),true,'canonical_revision.'+name);
 assert.equal(columns('canonical_write_receipt').filter(name=>/^measure_/.test(name)).length,23,'GAP-M closed: the 23 measurement columns exist');
 for(const name of ['mode','revision','measure_gate','measure_gate_revision'])assert.equal(columns('film_metadata_provenance_control').includes(name),true,'GAP-G closed: '+name);
 assert.equal(one(file,"SELECT measure_gate FROM film_metadata_provenance_control WHERE id=1"),'off','the gate ships off');
 // F4: `attempt_gen` is a CAPABILITY, read from the actual schema. Its absence on the pinned chain is historical evidence (docs), not a current-chain assertion: the independent ADR 0233 episode migration may add it.
 // Whatever the schema says, the real writer must keep working, so the dependent assertion runs on the real writer for the capability that is actually present.
 const capability=columns('projection_run').includes('attempt_gen');
 assert.equal(attemptGenCapability(file),capability);
 assert.equal(one(file,"SELECT mode FROM film_metadata_provenance_control WHERE id=1"),'off');
 const triggers=rows(file,"SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='canonical_write_receipt'").map(row=>row.name);
 for(const name of ['canonical_write_receipt_transition','canonical_write_receipt_immutable','canonical_write_receipt_no_delete','canonical_write_receipt_operation_key_immutable'])assert.ok(triggers.includes(name),name+' guards the receipt table');
 // The control mode machine is off -> enforce -> hold -> enforce; `off` can never be re-entered (ADR 0244 decision 15 must not assume a return to `off`).
 assert.equal(sqlite(file,"UPDATE film_metadata_provenance_control SET mode='enforce',revision=2 WHERE id=1").status,0);
 assert.notEqual(sqlite(file,"UPDATE film_metadata_provenance_control SET mode='off',revision=3 WHERE id=1").status,0,'the provenance mode never returns to off');
 return capability;
}
// The capability check D1 must use (F4): the real `projection_run` schema, never a held filename or a version number.
function attemptGenCapability(file){return rows(file,"SELECT name FROM pragma_table_info('projection_run') WHERE name='attempt_gen'").length===1;}
await schemaFacts(database());

// B1. POSITIVE: the real writer through the real receipt, atomic. One writer batch; the applied tail follows the BUMP; applied_revision = planned_revision + 1; the BUMP binds no request id.
{
 const file=database();
 const batches=[];
 const env=envOf(file,{onBatch:async statements=>{batches.push(statements.map(item=>item.text));}});
 const input=FACTS('film:tmdb:101');
 seedFilm(file,input.id);
 const digest=await filmFactsDigest(input);
 const requestId=await producerRequestId({origin:'epg',event:'epg:d0',target:{kind:'film',id:input.id},digest});
 const outcome=await receiptedWrite(env,{requestId,operation:'film_facts',origin:'epg',target:{kind:'film',id:input.id},expectedRevision:0,digest,now:()=>AT},{
  atomic:true,readback:async()=>null,
  run:ctx=>writeFilmFacts(env,{...input,requestId,expectedRevision:ctx.currentRevision,receiptMark:{requestId:ctx.requestId,attempt:ctx.attempt,now:AT,target:ctx.target}}),
 });
 assert.equal(outcome.state,'applied');
 assert.equal(batches.length,2,'a pending insert and ONE writer batch');
 const tail=batches[1].slice(-3);
 assert.match(tail[0],/INSERT INTO canonical_revision/);
 assert.match(tail[1],/^UPDATE canonical_write_receipt SET state='applied'/);
 assert.match(tail[2],/film_person_cas/);
 assert.doesNotMatch(tail[0],/request/i,'GAP-W: the BUMP statement carries no request id, so the revision row cannot say WHICH request produced it');
 assert.deepEqual(receipt(file,requestId),{state:'applied',attempts:1,applied_revision:1,error_class:null,planned_revision:0});
 assert.equal(revision(file,input.id),1);
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM film WHERE id='"+input.id+"'")),1);
}

// B1b. AIR-956: a missing Film is refused; no Film row, no applied receipt.
{
 const file=database();
 await assert.rejects(()=>applyFilmFacts(envOf(file),{origin:'epg',event:'e-missing',input:FACTS('film:tmdb:199'),now:AT}),error=>error.code==='film_person_precondition');
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM film WHERE id='film:tmdb:199'")),0);
 assert.equal(Number(one(file,'SELECT COUNT(*) FROM canonical_write_receipt')),0);
}

// B2. POSITIVE: a plan with no change opens no batch; the receipt ends `unknown` (atomic_mark_missing), never applied. A second request for facts the Film already holds is the same path.
{
 const file=database();
 const input=FACTS('film:tmdb:102');
 seedFilm(file,input.id);
 assert.equal((await applyFilmFacts(envOf(file),{origin:'epg',event:'e1',input,now:AT})).state,'applied');
 // the pre-plan sees a no-op: no receipt, no batch (the producer-side E5 rule)
 const again=await applyFilmFacts(envOf(file),{origin:'epg',event:'e2',input,now:AT});
 assert.deepEqual([again.state,again.receipt],['noop',false]);
 assert.equal(Number(one(file,'SELECT COUNT(*) FROM canonical_write_receipt')),1,'a noop writes no receipt (ADR 0244 decision 21)');
 // the writer itself, called with a mark for a no-op that slipped past the pre-plan, opens no batch and leaves the receipt unknown
 const digest=await filmFactsDigest({...input,film:{...input.film,note:'x'}});
 const requestId=await producerRequestId({origin:'epg',event:'e3',target:{kind:'film',id:input.id},digest});
 const env=envOf(file);
 const outcome=await receiptedWrite(env,{requestId,operation:'film_facts',origin:'epg',target:{kind:'film',id:input.id},expectedRevision:1,digest,now:()=>AT},{
  atomic:true,readback:async()=>null,
  run:ctx=>writeFilmFacts(env,{...input,requestId,expectedRevision:ctx.currentRevision,receiptMark:{requestId:ctx.requestId,attempt:ctx.attempt,now:AT,target:ctx.target}}),
 });
 assert.equal(outcome.state,'unknown');
 assert.equal(outcome.errorClass,'atomic_mark_missing');
 assert.deepEqual(receipt(file,requestId),{state:'unknown',attempts:1,applied_revision:null,error_class:'atomic_mark_missing',planned_revision:1});
 assert.equal(revision(file,input.id),1,'no BUMP for a no-op');
}

// B3. GAP-1 (false settle by a plain BUMP). A batch that carries the fence, the revision proof, a plain BUMP and the applied tail but NO effect is accepted: the receipt becomes `applied` at planned+1 although nothing
// was written. Today the only guard is the writer's own discipline (writeFilmFacts returns before the batch on a no-op). ADR 0244 decision 15 closes this with the request-id witness; D1 must make this exact batch fail.
{
 const file=database();
 const id='film:tmdb:103';
 const digest=await digestOf({fixture:'plain-bump'});
 const requestId='r-plain-bump';
 pendingRow(file,requestId,{id,digest});
 const env=envOf(file);
 const gate=fenced.bindProducerFence(env,assertWritable(await readWriterGate(env)));
 const entities=[{kind:'film',id,expected:0}];
 const statements=fenced.head(gate,entities);
 statements.push([fenced.BUMP,['film',id,AT]]);
 await fenced.commit(env,gate,statements,entities,fenced.receiptTail({requestId,attempt:1,now:AT,target:{kind:'film',id}},{kind:'film',id}));
 assert.deepEqual(receipt(file,requestId),{state:'applied',attempts:1,applied_revision:1,error_class:null,planned_revision:0},'the UNMEASURED tail (gate off, measurement NULL = unknown legacy coverage) still settles an effect-free batch; the measured and settled classifications refuse it (tests/film-enrichment-d1-measurement.mjs)');
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM film_metadata WHERE film_id='"+id+"'"))+Number(one(file,"SELECT COUNT(*) FROM film WHERE id='"+id+"'")),0,'and nothing was written');
}

// B4. NEGATIVE (the tail's own guard holds): an unrelated later revision cannot pair with an earlier plan. Two bumps move the revision past planned+1, the applied UPDATE matches no row, changes()>=1 fails and the
// whole batch (including both bumps) rolls back.
{
 const file=database();
 const id='film:tmdb:104';
 const requestId='r-two-bumps';
 pendingRow(file,requestId,{id,digest:await digestOf({fixture:'two-bumps'})});
 const env=envOf(file);
 const gate=fenced.bindProducerFence(env,assertWritable(await readWriterGate(env)));
 const entities=[{kind:'film',id,expected:0}];
 const statements=fenced.head(gate,entities);
 statements.push([fenced.BUMP,['film',id,AT]],[fenced.BUMP,['film',id,AT]]);
 await assert.rejects(()=>fenced.commit(env,gate,statements,entities,fenced.receiptTail({requestId,attempt:1,now:AT,target:{kind:'film',id}},{kind:'film',id})),error=>/^film_person_/.test(error.code));
 assert.equal(receipt(file,requestId).state,'pending');
 assert.equal(revision(file,id),0,'the whole batch rolled back');
}

// B5. GAP-2, SYNTHETIC FIXTURE (state machine only). The evidence object is BUILT FROM THE INPUT RECEIPT here, so this shows what `applyAction` accepts, not a reachable production effect: no production operation supplies
// evidence (B6, A7) and `validEvidence` checks the tuple against the receipt, it does not prove an observed durable effect. An overdue `pending` receipt with such evidence moves straight to `applied`, with no unknown
// step and with no check of the target's revision. D1 proves the `pending -> unknown` separator and false, foreign and stale evidence offline; it adds no evidence producer.
{
 const file=database();
 const id='film:tmdb:105';
 const digest=await digestOf({fixture:'evidence'});
 const requestId='r-evidence';
 pendingRow(file,requestId,{id,digest,planned:0});
 const operations=new Map([['film_facts',defineOperation({operation:'film_facts',atomic:true,
  readback:async(_env,target,row)=>({evidence:{requestId:row.requestId,target:{kind:target.kind,id:target.id},contentDigest:row.contentDigest,appliedRevision:row.plannedRevision+1}}),
  replay:async()=>{throw new Error('not replayed');},revalidate:async()=>'stale'})]]);
 const result=await reconcileReceipts(envOf(file),{operations,now:()=>LATER,limit:5});
 assert.deepEqual(result.applied,[requestId]);
 assert.deepEqual(receipt(file,requestId),{state:'applied',attempts:1,applied_revision:1,error_class:null,planned_revision:0},'synthetic evidence settles an overdue pending receipt (D1: through unknown first, tests/film-enrichment-d1-measurement.mjs)');
 assert.equal(revision(file,id),0,'while the target has no revision at all');
}

// B6. NEGATIVE (what the REAL film_facts readback does with the same overdue receipt): it returns a digest, never evidence, so a stale `pending` whose content is already stored is NOT settled; it is abandoned for review as
// `content_match_unproven`. The production film_facts operations therefore never reach the exact-proof settle (see A8).
{
 const file=database();
 const input=FACTS('film:tmdb:106');
 seedFilm(file,input.id);
 assert.equal((await applyFilmFacts(envOf(file),{origin:'epg',event:'e1',input,now:AT})).state,'applied');
 const digest=await filmFactsDigest(input);
 const requestId=await producerRequestId({origin:'epg',event:'e-stale',target:{kind:'film',id:input.id},digest});
 pendingRow(file,requestId,{id:input.id,digest,planned:0});
 const operations=new Map([['film_facts',filmFactsOperation({replan:async()=>input,now:()=>LATER})]]);
 const result=await reconcileReceipts(envOf(file),{operations,now:()=>LATER,limit:5});
 assert.deepEqual(result.needsReview,[requestId]);
 assert.deepEqual(result.applied,[]);
 assert.deepEqual(receipt(file,requestId),{state:'abandoned',attempts:1,applied_revision:null,error_class:'content_match_unproven',planned_revision:0});
}

// B7. The state machine the `settled` separator (ADR 0244 decision 15) must live with: from `pending` every move including `applied` is allowed; `failed` and `unknown` may move to `applied` and `failed` may not move to
// `unknown`; `applied` and `abandoned` are terminal. A `settled` rule keyed on the OLD state can therefore separate a historical settle (failed/unknown) from a mutation (pending) without widening the table.
{
 const file=database();
 const moves=[];
 for(const [from,to] of [['pending','applied'],['pending','unknown'],['failed','applied'],['unknown','applied'],['failed','unknown'],['unknown','failed']]){
  const id='film:tmdb:2'+moves.length,requestId='r-move-'+moves.length;
  pendingRow(file,requestId,{id,digest:await digestOf({m:moves.length})});
  const prepare=from==='pending'?'':"UPDATE canonical_write_receipt SET state='"+from+"',error_class='film_person_unavailable',next_attempt_at='"+LATER+"',updated_at='"+AT+"' WHERE request_id='"+requestId+"';";
  assert.equal(sqlite(file,prepare||'SELECT 1;').status,0);
  const set=to==='applied'?"state='applied',applied_revision=1,error_class=NULL,next_attempt_at=NULL,settled_at='"+AT+"'":"state='"+to+"',error_class='film_person_unavailable',next_attempt_at='"+LATER+"'";
  moves.push([from+'->'+to,sqlite(file,"UPDATE canonical_write_receipt SET "+set+" WHERE request_id='"+requestId+"'").status===0]);
 }
 assert.deepEqual(moves,[['pending->applied',true],['pending->unknown',true],['failed->applied',true],['unknown->applied',true],['failed->unknown',false],['unknown->failed',true]]);
}

// B8. Reconcile selects overdue receipts of EVERY non-terminal state, `pending` included (the fact that decides whether D1's reconcile must first move an overdue pending to unknown).
{
 const file=database();
 const id='film:tmdb:107';
 const requestId='r-overdue';
 pendingRow(file,requestId,{id,digest:await digestOf({fixture:'overdue'})});
 const listed=await R.listReceipts(envOf(file),{dueBefore:LATER,limit:10});
 assert.deepEqual(listed.map(row=>[row.requestId,row.state]),[[requestId,'pending']]);
 assert.equal(await readReceipt(envOf(file),requestId).then(row=>row.state),'pending');
}

// ---------------------------------------------------------------------------------------------------------------- Part C: drift tolerance (the review of AIR-723, P1-D)
// An unrelated additive migration and an out-of-scope BUMP site or writer must not create a false D0 failure.
{
 // C1. Perturbed source inventory: one extra unrelated BUMP site, one extra unrelated writeFilmFacts-free writer and one extra unrelated caller of a different writer. The semantic assertions still pass.
 const perturbed={...data,
  bumpSites:[...data.bumpSites,{file:'src/unrelated-stream.js',line:1,function:'unrelatedWriter',receiptScoped:false,bundled:true},{file:'src/unrelated-stream.js',line:9,function:'unrelatedPersonWriter',receiptScoped:true,bundled:false}],
  filmMetadataSql:[...data.filmMetadataSql,{file:'src/unrelated-stream.js',line:3,function:'unrelatedWriter',verb:'INSERT INTO',table:'film_metadata_history',bundled:true}],
  writeFilmFacts:[...data.writeFilmFacts,{file:'src/unrelated-stream.js',line:5,function:'unrelatedWriter',receiptMark:false,bundled:true}],
 };
 semanticInventory(perturbed,{bundled,worker:workerSource,dictionarySource});
 // The real scanner agrees on a synthetic out-of-scope module: it reports the extra site without disturbing the scoped one.
 const extra=scanSource('src/unrelated-stream.js',['export async function unrelatedWriter(env){','  statements.push([fenced.BUMP,[1]]);','}',''].join('\n'));
 assert.deepEqual(extra.bumpSites.map(item=>[item.function,item.receiptScoped]),[['unrelatedWriter',false]]);

 // C2. Perturbed migration chains. Each case is an independently delivered change to the real chain; the schema facts and the real writer through the real receipt must still pass whether or not the
 // chain ALREADY contains the `attempt_gen` capability (the independent ADR 0233 / AIR-738 episode migration may add it at any time). The baseline capability is DERIVED from the actual chain, never assumed.
 const original=template;
 const baselineCapability=attemptGenCapability(original);
 const unrelated=[
  ['unrelated table and index',"CREATE TABLE d0_unrelated_stream (id TEXT PRIMARY KEY, note TEXT) STRICT;\nCREATE INDEX d0_unrelated_stream_note ON d0_unrelated_stream (note);"],
  ['unrelated column on canonical_revision and canonical_write_receipt',"ALTER TABLE canonical_revision ADD COLUMN d0_unrelated TEXT;\nALTER TABLE canonical_write_receipt ADD COLUMN d0_unrelated TEXT;"],
 ];
 // Two bases: the actual chain (capability present or absent, whichever it is today) and the chain with the capability ENSURED (appended only when the column is not already there).
 const bases=[
  ['actual chain','',baselineCapability],
  ['chain with attempt_gen ensured',baselineCapability?'':'ALTER TABLE projection_run ADD COLUMN attempt_gen INTEGER;',true],
 ];
 const seen=new Set();
 for(const [baseName,baseSql,expectCapability] of bases){
  for(const [name,extra] of [['no further change',''],...unrelated]){
   const label=baseName+' + '+name;
   const perturbedTemplate=path.join(root,'template-perturbed-'+(n++)+'.sqlite');
   assert.equal(sqlite(perturbedTemplate,chainSql+'\n'+baseSql+'\n'+extra+'\n').status,0,label);
   sqlite(perturbedTemplate,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
   template=perturbedTemplate;
   try{
    const capability=await schemaFacts(database());
    assert.equal(capability,expectCapability,label);
    seen.add(capability);
    const file=database();
    const input=FACTS('film:tmdb:9'+n);
    seedFilm(file,input.id);
    assert.equal((await applyFilmFacts(envOf(file),{origin:'epg',event:'drift-'+n,input,now:AT})).state,'applied',label);
    assert.equal(revision(file,input.id),1,label);
   }finally{template=original;}
  }
 }
 assert.equal(seen.has(true),true,'the present-capability schema was exercised');
 // Detection itself, on minimal fixtures that do not depend on the current chain: the capability is read from the actual `projection_run` schema.
 for(const [columnsSql,expected] of [['id TEXT',false],['id TEXT, attempt_gen INTEGER',true]]){
  const file=path.join(root,'capability-'+(n++)+'.sqlite');
  assert.equal(sqlite(file,'CREATE TABLE projection_run ('+columnsSql+');').status,0);
  assert.equal(attemptGenCapability(file),expected,columnsSql);
 }
}

void requestIdOf;
console.log('film enrichment D0 boundary proof: OK');
