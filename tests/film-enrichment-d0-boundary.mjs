// AIR-723 (ADR 0244 node D0): offline proof of the Film metadata writer inventory and of the receipt boundary, on the REAL migration chain (the sqlite3-CLI D1 stand-in, no Worker, R2, D1 or Cloudflare access).
//
// Part A is static and pins the inventory of scripts/film-writer-inventory.mjs to the hand-verified table of docs/evidence/catalog-enrichment/film-enrichment-d0-inventory-2026-12-05.md:
//   which callers reach `writeFilmFacts`, which SQL writes `film_metadata*`, which modules the Worker script contains, which BUMP sites carry a receipt tail, and that NO code builds readback `evidence`.
// A new caller, a new `film_metadata` writer, a module that joins or leaves the Worker script, or a first evidence producer fails this file until the evidence document is updated: the table cannot silently go stale.
//
// Part B runs the real writer and the real receipt state machine and records, as assertions, what the boundary does TODAY. Every `GAP` assertion states the current behaviour that ADR 0244 decisions 12 to 16 (node D1) must change;
// when D1 lands those assertions are expected to change with it, deliberately. Nothing here is a migration, a writer or a production operation.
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

// A1. Exactly six call sites of the single Film facts writer; the owner route is the only one without a receipt mark.
assert.deepEqual(data.writeFilmFacts.map(item=>key(item)+'|'+item.receiptMark).sort(),[
 'src/admin/film-metadata-route.js|filmMetaApply|false',
 'src/canonical-metadata-sync-producer.js|applyFacts|true',
 'src/canonical-metadata-sync-producer.js|factsKindOperation|true',
 'src/canonical-producer-adapters.js|applyFilmFacts|true',
 'src/canonical-producer-adapters.js|filmFactsOperation|true',
 'src/catalog-enrichment-units.js|kindOf|true',
],'the callers of writeFilmFacts changed: update the D0 evidence table (AIR-723) before accepting the new caller');
// Every caller module is in the Worker script (a caller outside it could not run in production).
for(const item of data.writeFilmFacts)assert.equal(item.bundled,true,item.file+' is in the Worker script');

// A2. The producer-chain dispatch table (`CALLS`, `dispatch`) holds the writer by reference only and is NOT in the Worker script: it is unreachable in production.
assert.deepEqual([...new Set(data.writeFilmFactsReferences.map(item=>item.file))].sort(),['src/canonical-differential-registry.js','src/canonical-producers.js']);
const bundled=new Set(bundledModules({}));
for(const file of ['src/canonical-producers.js','src/canonical-differential-registry.js'])assert.equal(bundled.has(file),false,file+' is not in the Worker script');
assert.deepEqual(data.importers['src/canonical-producers.js']??[],[],'nothing imports the producer-chain dispatch table');

// A3. The dictionary producer reaches the writer only through `applyFilmFacts` and builds no `metadata` input at all (code lines, comments excluded).
const dictionary=fs.readFileSync('src/canonical-dictionary-producer.js','utf8').split('\n').filter(line=>!/^\s*\/\//.test(line)).join('\n');
assert.doesNotMatch(dictionary,/metadata/i,'the dictionary producer never builds a film_metadata input');
assert.match(dictionary,/applyFilmFacts/);

// A4. Which SQL writes film_metadata*: five files, one of which (canonical-repository) is reachable only from offline scripts.
assert.deepEqual([...new Set(data.filmMetadataSql.map(item=>item.file))].sort(),[
 'src/admin/film-metadata-route.js','src/canonical-film-writers.js','src/canonical-mutations.js','src/canonical-repository.js','src/film-metadata-provenance.js',
],'a new film_metadata* writer appeared: classify it in the D0 evidence table');
const repositoryUsers=fs.readdirSync('src',{recursive:true}).filter(name=>name.endsWith('.js')&&name!=='canonical-repository.js').filter(name=>fs.readFileSync(path.join('src',name),'utf8').includes('createCanonicalRepository'));
assert.deepEqual(repositoryUsers,[],'no src module calls createCanonicalRepository: its film_metadata writes run only from scripts/d1-backfill.mjs and scripts/offline-import.mjs');

// A5. The merge transfer is the only other runtime writer of film_metadata rows and carries no receipt operation of its own.
assert.deepEqual(data.filmMetadataSql.filter(item=>item.file==='src/canonical-mutations.js'&&item.table==='film_metadata').map(item=>item.function),['mergeFilms','reconcile','reconcile']);

// A6. Legacy `metadata_sync` is reachable: its producer module and the Worker's own step are in the Worker script and `worker.js` calls it.
assert.equal(bundled.has('src/canonical-metadata-sync-producer.js'),true);
const worker=fs.readFileSync('src/worker.js','utf8');
assert.match(worker,/CanonicalMetadataSync\.applyMetadataSync\(env,/);
assert.match(worker,/pathname==='\/api\/sync\/metadata'/);

// A7. BUMP sites: 26. Receipt-scoped everywhere except the membership writer and the merge transfer. A witness BUMP function (ADR 0244 decision 15) must cover or explicitly exempt each unscoped one.
assert.equal(data.bumpSites.length,26);
assert.deepEqual(data.bumpSites.filter(item=>!item.receiptScoped).map(key).sort(),['src/canonical-film-writers.js|setFilmMembership','src/canonical-mutations.js|mergeFilms','src/canonical-mutations.js|mergeFilms']);
// Receipt-scoped BUMP sites that ARE in the Worker script (the 15 paths a witness BUMP must change first; Person writers included because they share `fenced`), and the eight that are NOT bundled (offline or dormant; `unifiedStatements` is the dormant AIR-807 admission commit, which closes its batch with `fenced.appliedTail`).
assert.deepEqual(data.bumpSites.filter(item=>item.receiptScoped&&item.bundled).map(key).sort(),[
 'src/canonical-film-writers.js|writeFilmFacts','src/canonical-mutations.js|mutateFilm','src/canonical-mutations.js|mutatePerson',
 'src/canonical-person-state.js|recordLocalizationConflicts','src/canonical-person-state.js|recordPersonState',
 'src/film-admission.js|admitLidOnlyFilm','src/film-admission.js|admitRatedFilm','src/film-admission.js|admitRatedFilmD1','src/film-admission.js|retainFilm',
 'src/film-localization-projection.js|writeFilmLocalizationProjection','src/film-localization-reconciler.js|restoreFilmLocalization','src/film-localization-reconciler.js|writeFilmLocalizationReconcile',
 'src/identity-evidence.js|writeEvidence','src/letterboxd-lid-attach.js|attachLidTmdb','src/localization-sources.js|recordLocalizationSources',
]);
assert.deepEqual(data.bumpSites.filter(item=>!item.bundled).map(key).sort(),[
 'src/canonical-person-membership.js|mergePersons','src/canonical-person-membership.js|rejectKeyRow','src/canonical-person-membership.js|splitPerson','src/canonical-person-store.js|writeRecordEvidence',
 'src/film-admission-unified.js|unifiedStatements','src/film-dimension-retirement.js|restoreFilmRows','src/film-dimension-retirement.js|writeFilmRetirement','src/tmdb-retirement-decisions.js|recordRetirementDecision',
]);

// A8. THE EXACT-PROOF SETTLE IS UNREACHABLE TODAY: no code outside the receipt module builds the `evidence` object that `mark_applied` requires.
assert.deepEqual(data.evidenceProducers,[],'a readback now builds evidence: re-run the D0 proof of the pending to applied path');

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
const template=path.join(root,'template.sqlite');
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
assert.equal(sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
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

// B0. The schema facts the D1 proof contract starts from (real chain, migration 0060 last).
{
 const file=database();
 assert.equal(chain.at(-1).slice(0,4),'0060','the D0 proof was made against a chain that ends at 0060; re-read the D1 contract when the chain moves');
 const columns=table=>rows(file,"SELECT name FROM pragma_table_info('"+table+"') ORDER BY cid").map(row=>row.name);
 assert.deepEqual(columns('canonical_revision'),['kind','id','revision','updated_at'],'GAP-W: no request-id witness column on canonical_revision');
 assert.equal(columns('canonical_write_receipt').some(name=>/^measure_/.test(name)),false,'GAP-M: no measurement column on canonical_write_receipt');
 assert.deepEqual(columns('film_metadata_provenance_control'),['id','mode','revision','updated_at','updated_by'],'GAP-G: no measure_gate on the provenance control row');
 assert.equal(one(file,"SELECT mode FROM film_metadata_provenance_control WHERE id=1"),'off');
 assert.deepEqual(rows(file,"SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='canonical_write_receipt' ORDER BY name").map(row=>row.name),[
  'canonical_write_receipt_attempts','canonical_write_receipt_generation','canonical_write_receipt_immutable','canonical_write_receipt_insert_baseline','canonical_write_receipt_insert_generation',
  'canonical_write_receipt_insert_open','canonical_write_receipt_insert_shape','canonical_write_receipt_no_delete','canonical_write_receipt_operation_key_immutable','canonical_write_receipt_transition','canonical_write_receipt_update_open',
 ]);
 // The control mode machine is off -> enforce -> hold -> enforce; `off` can never be re-entered (ADR 0244 decision 15 must not assume a return to `off`).
 assert.equal(sqlite(file,"UPDATE film_metadata_provenance_control SET mode='enforce',revision=2 WHERE id=1").status,0);
 assert.notEqual(sqlite(file,"UPDATE film_metadata_provenance_control SET mode='off',revision=3 WHERE id=1").status,0,'the provenance mode never returns to off');
}

// B1. POSITIVE: the real writer through the real receipt, atomic. One writer batch; the applied tail follows the BUMP; applied_revision = planned_revision + 1; the BUMP binds no request id.
{
 const file=database();
 const batches=[];
 const env=envOf(file,{onBatch:async statements=>{batches.push(statements.map(item=>item.text));}});
 const input=FACTS('film:tmdb:101');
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

// B2. POSITIVE: a plan with no change opens no batch; the receipt ends `unknown` (atomic_mark_missing), never applied. A second request for facts the Film already holds is the same path.
{
 const file=database();
 const input=FACTS('film:tmdb:102');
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
 assert.deepEqual(receipt(file,requestId),{state:'applied',attempts:1,applied_revision:1,error_class:null,planned_revision:0},'GAP-1: an effect-free batch settles the receipt applied today');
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

// B5. GAP-2 (pending to applied without a state change of the target). The exact-proof settle EXISTS in the receipt module: an overdue `pending` receipt whose readback carries valid evidence is moved straight to
// `applied`, with no unknown step in between and with no check of the target's current revision. The evidence object is the producer's claim.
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
 assert.deepEqual(receipt(file,requestId),{state:'applied',attempts:1,applied_revision:1,error_class:null,planned_revision:0},'GAP-2: pending moved to applied by evidence alone');
 assert.equal(revision(file,id),0,'while the target has no revision at all');
}

// B6. NEGATIVE (what the REAL film_facts readback does with the same overdue receipt): it returns a digest, never evidence, so a stale `pending` whose content is already stored is NOT settled; it is abandoned for review as
// `content_match_unproven`. The production film_facts operations therefore never reach the exact-proof settle (see A8).
{
 const file=database();
 const input=FACTS('film:tmdb:106');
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

void requestIdOf;
console.log('film enrichment D0 boundary proof: OK');
