import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-725 (ADR 0244 node D1): the OFFLINE proof of migration 0063 (receipt effect measurement, request-id witness, reversible gate) on the REAL migration chain, on the sqlite3-CLI D1 stand-in.
// No Worker, R2, D1 or Cloudflare access, no number reserved, nothing applied. It carries the eleven mandatory tests of docs/evidence/catalog-enrichment/film-enrichment-d0-inventory-2026-12-05.md section 4.3
// (numbers in the comments below), plus: historical rows are preserved, a wrong or repeated predecessor is refused, unknown (NULL) is never zero, scoped exclusions, immutability, and the cost evidence (statements, rows written,
// index use). The tests assert SEMANTICS (the database refuses or accepts the exact statement); they pin neither the migration number nor the count of unrelated objects.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const load=name=>import(pathToFileURL(path.resolve('src',name)).href);
const {fenced,mutateFilm,mutatePerson,mergeFilms}=await load('canonical-mutations.js');
const {writeFilmFacts,setFilmMembership}=await load('canonical-film-writers.js');
const {assertWritable,readWriterGate}=await load('film-person-authority.js');
const R=await load('canonical-receipts.js');
const M=await load('canonical-receipt-measure.js');
const {emptyCounts}=await load('film-metadata-provenance.js');
const {receiptedWrite,reconcileReceipts,defineOperation,digestOf}=R;

const FILE='0063_receipt_effect_measurement.sql';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-d1-measure-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const chainFiles=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
assert.ok(chainFiles.includes(FILE),'the migration is in the active chain');
const sqlOf=names=>names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n');
const beforeFiles=chainFiles.filter(name=>name<FILE);
const template=path.join(root,'template.sqlite');
assert.equal(sqlite(template,sqlOf(chainFiles)).status,0,'the real chain applies');
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
let n=0;
function open(source=template){
 const file=path.join(root,'db-'+(n++)+'.sqlite');
 fs.copyFileSync(source,file);
 assert.equal(sqlite(file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 assert.equal(sqlite(file,BASELINE).status,0);
 return file;
}
const envOf=(file,options)=>({DB:d1Standin(file,options)});
const AT='2026-12-05T10:00:00.000Z',LATER='2026-12-05T12:00:00.000Z';
const seedFilm=(file,id)=>assert.equal(sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('"+id+"',1,'"+AT+"')").status,0);
const control=file=>rows(file,'SELECT mode,revision,measure_gate AS gate,measure_gate_revision AS gateRevision FROM film_metadata_provenance_control WHERE id=1')[0];
// Control moves: the 0049 machine (off -> enforce -> hold -> enforce) and the gate, each raising `revision` by one, the gate also its own counter.
const setMode=(file,mode)=>assert.equal(sqlite(file,"UPDATE film_metadata_provenance_control SET mode='"+mode+"',revision=revision+1 WHERE id=1").status,0);
const setGate=(file,gate)=>assert.equal(sqlite(file,"UPDATE film_metadata_provenance_control SET measure_gate='"+gate+"',measure_gate_revision=measure_gate_revision+1,revision=revision+1 WHERE id=1").status,0);
const revisionOf=(file,id)=>Number(one(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id='"+id+"'")??0);
const receipt=(file,requestId)=>rows(file,"SELECT state,attempts,applied_revision,error_class,planned_revision,measure_state,measure_reason,measure_mode,measure_control_revision,measure_run_key,measure_gen,measure_fills,measure_agreed,measure_history FROM canonical_write_receipt WHERE request_id='"+requestId+"'")[0];
const pendingRow=(file,requestId,{operation='film_facts',origin='epg',id,digest='a'.repeat(64),planned=0,nextAt=AT,attempts=1})=>assert.equal(sqlite(file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('"+requestId+"','"+operation+"','"+origin+"','film','"+id+"','"+digest+"',"+planned+",2,'pending',1,'"+nextAt+"','"+AT+"','"+AT+"');"+(attempts>1?"UPDATE canonical_write_receipt SET attempts="+attempts+" WHERE request_id='"+requestId+"';":'')).status,0,'seed '+requestId);
const messageOf=error=>String(error?.cause?.message||error?.message||error);
const zero=()=>emptyCounts();
const counts=patch=>({...emptyCounts(),...patch});

// One fenced batch of a scoped (or unscoped) receipt-carrying write, built like a writer would: head, the chosen BUMP, then the chosen applied tail. `bump`: 'witness' | 'plain' | 'none' | 'foreign' (a witness of ANOTHER request).
async function commit(file,{id,requestId,origin='epg',operation='film_facts',expected=0,bump='witness',measurement,at=AT,attempt=1,extraBumps=0,tail='measured',before=[]}){
 const env=envOf(file);
 const gate=fenced.bindProducerFence(env,assertWritable(await readWriterGate(env)));
 const entities=[{kind:'film',id,expected}];
 const statements=fenced.head(gate,entities);
 statements.push(...before);
 for(let i=0;i<extraBumps;i++)statements.push([fenced.BUMP,['film',id,at]]);
 if(bump==='witness')statements.push(fenced.witnessBump('film',id,at,requestId));
 else if(bump==='foreign')statements.push(fenced.witnessBump('film',id,at,'some-other-request'));
 else if(bump==='plain')statements.push([fenced.BUMP,['film',id,at]]);
 const target={kind:'film',id};
 const last=tail==='measured'?M.measuredTail({origin,operation,requestId,attempt,target,now:at,measurement}):fenced.receiptTail({requestId,attempt,now:at,target},{kind:'film',id});
 try{await fenced.commit(env,gate,statements,entities,last);return {ok:true};}catch(error){return {ok:false,code:error.code,message:messageOf(error)};}
}
// A statement-level refusal reads the trigger's own message from sqlite, so a test can say WHICH rule refused.
const refusal=(file,text)=>{const r=sqlite(file,text);return r.status===0?null:String(r.stderr);};

const FILM=index=>'film:tmdb:'+(5000+index);
let seq=0;
const fresh=async(options={})=>{
 const file=open();
 if(options.mode)setMode(file,options.mode);
 if(options.gate)setGate(file,options.gate);
 const id=FILM(seq++),requestId='r-'+seq;
 pendingRow(file,requestId,{id,...(options.row||{})});
 return {file,id,requestId};
};
const measuredFor=(file,patch={},extra={})=>{const c=control(file);return M.measuredColumns({counts:counts(patch),mode:c.mode,controlRevision:c.revision,...extra});};

// ---------------------------------------------------------------------------------------------------------------- A. Schema facts and the JS vocabulary agree
{
 const file=open();
 const columns=table=>rows(file,"SELECT name FROM pragma_table_info('"+table+"') ORDER BY cid").map(row=>row.name);
 assert.deepEqual(columns('canonical_write_receipt').filter(name=>/^measure_/.test(name)),[...M.MEASURE_COLUMNS],'the 23 columns, in the order of the JS vocabulary');
 assert.equal(M.MEASURE_COLUMNS.length,23);
 assert.equal(M.COUNTER_COLUMNS.length,17);
 // named columns, not positions: an independent additive migration may append other columns after these
 for(const name of M.WITNESS_COLUMNS)assert.ok(columns('canonical_revision').includes(name),'canonical_revision.'+name);
 for(const name of M.GATE_COLUMNS)assert.ok(columns('film_metadata_provenance_control').includes(name),'control.'+name);
 // the seventeen counters are exactly the emptyCounts() fields
 assert.deepEqual(M.counterVector(emptyCounts()),Array(17).fill(0));
 const flat=Object.entries(emptyCounts()).flatMap(([key,value])=>typeof value==='object'?Object.keys(value).map(name=>key+'.'+name):[key]);
 assert.deepEqual(flat.length,17,'emptyCounts has 17 leaf fields');
 assert.deepEqual(M.COUNTER_FIELDS.map(([,path])=>path.join('.')),flat,'the vocabulary lists every emptyCounts field once, in order');
 // the columns are STRICT-typed: a counter is an INTEGER
 const types=Object.fromEntries(rows(file,"SELECT name,type FROM pragma_table_info('canonical_write_receipt')").map(row=>[row.name,row.type]));
 for(const name of M.COUNTER_COLUMNS)assert.equal(types[name],'INTEGER',name);
 // gate ships off with its own revision 1; the control row of 0049 is otherwise unchanged
 assert.deepEqual(control(file),{mode:'off',revision:1,gate:'off',gateRevision:1});
 const objects=rows(file,"SELECT name FROM sqlite_master WHERE name LIKE 'canonical_write_receipt_measure%' OR name LIKE 'film_metadata_provenance_measure%'").map(row=>row.name);
 for(const name of ['canonical_write_receipt_measure_insert','canonical_write_receipt_measure_shape','canonical_write_receipt_measure_witness','film_metadata_provenance_measure_gate','canonical_write_receipt_measure_run','canonical_write_receipt_measure_gen'])assert.ok(objects.includes(name),name);
 assert.equal(Number(one(file,"SELECT version FROM schema_contract WHERE id=1")),Number(chainFiles.at(-1).slice(0,4)),'the head of the chain');
 // no new table at all (the rejected designs: permit, epoch, effect, observation, pass, run, lifetime, accumulator): the file creates none
 const text=fs.readFileSync('migrations/'+FILE,'utf8').split('\n').filter(line=>!/^\s*--/.test(line)).join('\n');
 assert.doesNotMatch(text,/CREATE\s+(TABLE|VIEW)/i,'the migration creates no table or view');
 assert.equal((text.match(/CREATE INDEX/g)||[]).length,2);
}

// ---------------------------------------------------------------------------------------------------------------- B. Migration safety: historical rows preserved, predecessor enforced, applied once
{
 const base=path.join(root,'v60.sqlite');
 assert.equal(sqlite(base,sqlOf(beforeFiles)).status,0,'chain before the migration');
 const file=open(base);
 // historical rows under the previous schema: an applied receipt, a pending one, an unknown one, a revision row, the control row
 assert.equal(sqlite(file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:1',3,'"+AT+"');INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('h-pending','film_facts','epg','film','film:tmdb:1','"+'b'.repeat(64)+"',2,2,'pending',1,'"+AT+"','"+AT+"','"+AT+"');").status,0);
 assert.equal(sqlite(file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('h-applied','film_facts','epg','film','film:tmdb:2','"+'c'.repeat(64)+"',0,2,'pending',1,'"+AT+"','"+AT+"','"+AT+"');UPDATE canonical_write_receipt SET state='applied',applied_revision=1,error_class=NULL,next_attempt_at=NULL,settled_at='"+AT+"' WHERE request_id='h-applied';").status,0);
 const old=[...rows(file,'SELECT * FROM canonical_write_receipt ORDER BY request_id')];
 const oldRevisions=rows(file,'SELECT * FROM canonical_revision ORDER BY kind,id');
 const oldControl=rows(file,'SELECT id,mode,revision,updated_at,updated_by FROM film_metadata_provenance_control');
 // a wrong predecessor and a second apply both refuse and leave the schema as it was
 const early=path.join(root,'v59.sqlite');
 assert.equal(sqlite(early,sqlOf(beforeFiles.slice(0,-1))).status,0);
 assert.notEqual(sqlite(early,fs.readFileSync('migrations/'+FILE,'utf8')).status,0,'a chain that is not at the previous version refuses the file');
 assert.equal(rows(early,"SELECT name FROM pragma_table_info('canonical_write_receipt') WHERE name LIKE 'measure_%'").length,0,'and adds no column');
 assert.equal(sqlite(file,fs.readFileSync('migrations/'+FILE,'utf8')).status,0,'it applies once on the previous version');
 assert.notEqual(sqlite(file,fs.readFileSync('migrations/'+FILE,'utf8')).status,0,'and never twice');
 // every historical row keeps its old columns byte for byte; the new columns are NULL (unknown), never zero
 const now=rows(file,'SELECT * FROM canonical_write_receipt ORDER BY request_id');
 assert.equal(now.length,old.length);
 for(const [index,row] of now.entries()){
  for(const [key,value] of Object.entries(old[index]))assert.equal(row[key],value,row.request_id+'.'+key);
  for(const name of M.MEASURE_COLUMNS)assert.equal(row[name],null,row.request_id+'.'+name+' is NULL, not 0');
 }
 assert.deepEqual(rows(file,'SELECT kind,id,revision,updated_at FROM canonical_revision ORDER BY kind,id'),oldRevisions.map(({kind,id,revision,updated_at})=>({kind,id,revision,updated_at})));
 assert.deepEqual(rows(file,'SELECT last_request_id,last_request_revision FROM canonical_revision')[0],{last_request_id:null,last_request_revision:null});
 assert.deepEqual(rows(file,'SELECT id,mode,revision,updated_at,updated_by FROM film_metadata_provenance_control'),oldControl);
 assert.deepEqual(control(file),{mode:'off',revision:1,gate:'off',gateRevision:1});
 assert.equal(Number(one(file,'SELECT version FROM schema_contract WHERE id=1')),Number(/SET version = (\d+)/.exec(fs.readFileSync('migrations/'+FILE,'utf8'))[1]),'the migration sets its own version');
 // an old-code writer (no measurement, plain BUMP, the unchanged applied tail) works on the migrated schema with the gate off (test 10, compatibility)
 pendingRow(file,'old-code',{id:'film:tmdb:3'});
 const done=await commit(file,{id:'film:tmdb:3',requestId:'old-code',bump:'plain',tail:'old'});
 assert.equal(done.ok,true,done.message);
 assert.deepEqual([receipt(file,'old-code').state,receipt(file,'old-code').measure_state],['applied',null],'gate off: applied with NULL = unknown legacy coverage');
}

// ---------------------------------------------------------------------------------------------------------------- 1. measured needs the witness: omitted, wrong request id, another revision
{
 // positive baseline: the witness BUMP with the live mode and control revision is accepted and the counters are stored exactly
 {
  const {file,id,requestId}=await fresh({mode:'enforce'});
  const result=await commit(file,{id,requestId,measurement:measuredFor(file,{fills:1,history:2})});
  assert.equal(result.ok,true,result.message);
  const row=receipt(file,requestId);
  assert.deepEqual([row.state,row.measure_state,row.measure_mode,row.measure_fills,row.measure_history,row.applied_revision],['applied','measured','enforce',1,2,1]);
  assert.deepEqual(rows(file,"SELECT last_request_id,last_request_revision,revision FROM canonical_revision WHERE id='"+id+"'")[0],{last_request_id:requestId,last_request_revision:1,revision:1});
 }
 // omitted witness: the PLAIN bump with a measured tail
 {
  const {file,id,requestId}=await fresh({mode:'enforce'});
  const result=await commit(file,{id,requestId,bump:'plain',measurement:measuredFor(file,{fills:1})});
  assert.equal(result.ok,false);assert.match(result.message,/canonical_receipt_measure_witness/);
  assert.equal(receipt(file,requestId).state,'pending');assert.equal(revisionOf(file,id),0,'the whole batch rolled back');
 }
 // wrong request id: the witness names another request
 {
  const {file,id,requestId}=await fresh({mode:'enforce'});
  const result=await commit(file,{id,requestId,bump:'foreign',measurement:measuredFor(file,{fills:1})});
  assert.equal(result.ok,false);assert.match(result.message,/canonical_receipt_measure_witness/);
  assert.equal(receipt(file,requestId).state,'pending');assert.equal(revisionOf(file,id),0);
 }
 // a witness bound to ANOTHER revision: written, then a plain bump moves the revision; a receipt planned against the earlier revision cannot reuse it
 {
  const {file,id,requestId}=await fresh({mode:'enforce',row:{planned:1}});
  assert.equal(sqlite(file,"INSERT INTO canonical_revision (kind,id,revision,updated_at,last_request_id,last_request_revision) VALUES ('film','"+id+"',1,'"+AT+"','"+requestId+"',1);UPDATE canonical_revision SET revision=2 WHERE id='"+id+"';").status,0,'a plain bump leaves the witness at its old revision');
  const result=await commit(file,{id,requestId,expected:2,bump:'plain',measurement:measuredFor(file,{fills:1}),before:[]});
  // planned_revision 1 + 1 = 2 = the next revision is 3 here, so the tail itself refuses; either way nothing commits
  assert.equal(result.ok,false);
  assert.equal(receipt(file,requestId).state,'pending');
 }
 // the same request id witnessed at one revision, applied for another (applied_revision = planned + 1 fails the shape of the witness binding)
 {
  const {file,id,requestId}=await fresh({mode:'enforce'});
  assert.equal(sqlite(file,"INSERT INTO canonical_revision (kind,id,revision,updated_at,last_request_id,last_request_revision) VALUES ('film','"+id+"',1,'"+AT+"','"+requestId+"',1)").status,0);
  const text=refusal(file,"UPDATE canonical_write_receipt SET state='applied',applied_revision=1,error_class=NULL,next_attempt_at=NULL,settled_at='"+AT+"',measure_state='measured',measure_mode='enforce',measure_control_revision="+control(file).revision+","+M.COUNTER_COLUMNS.map(name=>name+'=0').join(',')+" WHERE request_id='"+requestId+"'");
  assert.equal(text,null,'sanity: the same statement is accepted when the witness is bound to the applied revision');
 }
 {
  const {file,id,requestId}=await fresh({mode:'enforce'});
  assert.equal(sqlite(file,"INSERT INTO canonical_revision (kind,id,revision,updated_at,last_request_id,last_request_revision) VALUES ('film','"+id+"',2,'"+AT+"','"+requestId+"',1)").status,0,'the witness is bound to revision 1 while the row is at 2');
  const text=refusal(file,"UPDATE canonical_write_receipt SET state='applied',applied_revision=1,error_class=NULL,next_attempt_at=NULL,settled_at='"+AT+"',measure_state='measured',measure_mode='enforce',measure_control_revision="+control(file).revision+","+M.COUNTER_COLUMNS.map(name=>name+'=0').join(',')+" WHERE request_id='"+requestId+"'");
  assert.match(text||'',/canonical_receipt_measure_witness/,'the receipt cannot pair with a witness of another revision');
 }
}

// ---------------------------------------------------------------------------------------------------------------- 2. GAP-1 as written: a plain BUMP, no effect, then `settled` or `measured`
{
 const {file,id,requestId}=await fresh({mode:'enforce'});
 // B3 of the D0 proof, plain BUMP and no data statement, with the measured tail: refused
 const measured=await commit(file,{id,requestId,bump:'plain',measurement:measuredFor(file)});
 assert.equal(measured.ok,false);assert.match(measured.message,/canonical_receipt_measure_witness/);
 // and with a `settled` classification from pending: refused as well (a settle is never a move from pending)
 const settled=await commit(file,{id,requestId,bump:'plain',measurement:M.settledColumns()});
 assert.equal(settled.ok,false);assert.match(settled.message,/canonical_receipt_measure_settle/);
 assert.deepEqual([receipt(file,requestId).state,receipt(file,requestId).measure_state,revisionOf(file,id)],['pending',null,0]);
 // even WITH a witness bump, `settled` from pending is refused (it claims no own effect)
 const witnessed=await commit(file,{id,requestId,bump:'witness',measurement:M.settledColumns()});
 assert.equal(witnessed.ok,false);assert.match(witnessed.message,/canonical_receipt_measure_settle/);
 // the unmeasured, effect-free tail of the old code is still accepted with the gate off (that is the legacy path the gate retires)
 const legacy=await commit(file,{id,requestId,bump:'plain',tail:'old'});
 assert.equal(legacy.ok,true,legacy.message);assert.equal(receipt(file,requestId).measure_state,null);
}

// ---------------------------------------------------------------------------------------------------------------- 3. An unrelated later bump (scoped or not) followed by a stale classification
{
 // scoped later bump: a second request's witness overwrites the marker; the first request's classification is refused
 {
  const {file,id,requestId}=await fresh({mode:'enforce'});
  const body=measuredFor(file,{fills:1});
  const result=await commit(file,{id,requestId,bump:'witness',extraBumps:1,measurement:body});
  assert.equal(result.ok,false,'a bump after the plan makes planned+1 stale: the applied UPDATE matches no row');
  assert.equal(receipt(file,requestId).state,'pending');assert.equal(revisionOf(file,id),0);
 }
 // the stale witness itself: request A committed at revision 1; a plain bump (unscoped) moves to 2; A's witness is bound to 1 and no receipt of the film can use it again
 {
  const {file,id,requestId}=await fresh({mode:'enforce'});
  assert.equal((await commit(file,{id,requestId,measurement:measuredFor(file,{fills:1})})).ok,true);
  assert.equal(sqlite(file,"UPDATE canonical_revision SET revision=revision+1 WHERE id='"+id+"'").status,0,'an unscoped later bump');
  const row=rows(file,"SELECT revision,last_request_id,last_request_revision FROM canonical_revision WHERE id='"+id+"'")[0];
  assert.equal(row.last_request_id,requestId);assert.ok(row.last_request_revision<row.revision,'the witness is bound to its revision and lags the current one');
  // a retry of the SAME request id at the next plan cannot be classified from the stale marker
  const other='r-stale-retry';
  pendingRow(file,other,{id,planned:row.revision});
  const text=refusal(file,"UPDATE canonical_write_receipt SET state='applied',applied_revision="+(row.revision+1)+",error_class=NULL,next_attempt_at=NULL,settled_at='"+AT+"',measure_state='measured',measure_mode='enforce',measure_control_revision="+control(file).revision+","+M.COUNTER_COLUMNS.map(name=>name+'=0').join(',')+" WHERE request_id='"+other+"'");
  assert.match(text||'',/canonical_receipt_measure_witness/);
 }
 // an unscoped later bump AFTER a classification does not rewrite anything already applied (immutability)
 {
  const {file,id,requestId}=await fresh({mode:'enforce'});
  assert.equal((await commit(file,{id,requestId,measurement:measuredFor(file,{fills:3})})).ok,true);
  const before=JSON.stringify(rows(file,"SELECT * FROM canonical_write_receipt WHERE request_id='"+requestId+"'"));
  assert.equal(sqlite(file,"UPDATE canonical_revision SET revision=revision+1 WHERE id='"+id+"'").status,0);
  assert.equal(JSON.stringify(rows(file,"SELECT * FROM canonical_write_receipt WHERE request_id='"+requestId+"'")),before);
 }
}

// ---------------------------------------------------------------------------------------------------------------- 4 and 6. The separator and exact historical settle, through BOTH reconcile paths, with SYNTHETIC evidence only
{
 const evidenceOf=(row,patch={})=>({requestId:row.requestId,target:{kind:row.target.kind,id:row.target.id},contentDigest:row.contentDigest,appliedRevision:row.plannedRevision+1,...patch});
 const operationOf=(evidence,hook=async()=>{})=>new Map([['film_facts',defineOperation({operation:'film_facts',atomic:true,readback:async(_env,_target,row)=>{await hook(row);return evidence?{evidence:typeof evidence==='function'?evidence(row):evidence}:{digest:row.contentDigest};},replay:async()=>{throw new Error('not replayed');},revalidate:async()=>'stale'})]]);
 // the target already carries the planned effect's revision (a historical settle needs it), without a witness: a settle claims no own effect
 const seed=(file,id,revision=1)=>assert.equal(sqlite(file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','"+id+"',"+revision+",'"+AT+"')").status,0);
 const stateOf=(file,requestId)=>receipt(file,requestId);

 // 6. an overdue PENDING receipt with valid synthetic evidence ends `settled` THROUGH `unknown`, never directly (gate require, so the settled classification is the only accepted one)
 {
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seed(file,id);
  const batches=[];
  const env=envOf(file,{onBatch:async statements=>{batches.push(statements.map(item=>item.text));}});
  const result=await reconcileReceipts(env,{operations:operationOf(row=>evidenceOf(row)),now:()=>LATER,limit:5,settle:true});
  assert.deepEqual(result.applied,[requestId]);
  const row=stateOf(file,requestId);
  assert.deepEqual([row.state,row.measure_state,row.measure_fills,row.measure_mode,row.measure_run_key,row.measure_gen,row.applied_revision],['applied','settled',0,null,null,null,1]);
  const updates=batches.flat().filter(text=>/^UPDATE canonical_write_receipt/.test(text));
  assert.equal(updates.length,2,'two receipt transitions');
  assert.match(updates[0],/SET state='unknown'/,'first pending -> unknown (atomic_mark_missing)');assert.match(updates[1],/SET state='applied'.*measure_state='settled'/,'then unknown -> applied/settled');
 }
 // 6b. no evidence: the stale pending stays abandoned content_match_unproven, no measurement
 {
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seed(file,id);
  const result=await reconcileReceipts(envOf(file),{operations:operationOf(null),now:()=>LATER,limit:5,settle:true});
  assert.deepEqual(result.applied,[]);
  assert.deepEqual(result.needsReview,[requestId]);
  assert.deepEqual([stateOf(file,requestId).state,stateOf(file,requestId).error_class,stateOf(file,requestId).measure_state],['abandoned','content_match_unproven',null],'the planned content without evidence stays abandoned for review, never measured');
 }
 // 4. `settled` from failed and from unknown is accepted; from pending the DATABASE refuses it
 for(const from of ['failed','unknown']){
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seed(file,id);
  assert.equal(sqlite(file,"UPDATE canonical_write_receipt SET state='"+from+"',error_class='film_person_unavailable',next_attempt_at='"+LATER+"',updated_at='"+AT+"' WHERE request_id='"+requestId+"'").status,0);
  const result=await reconcileReceipts(envOf(file),{operations:operationOf(row=>evidenceOf(row)),now:()=>'2026-12-05T13:00:00.000Z',limit:5,settle:true});
  assert.deepEqual(result.applied,[requestId],'settled from '+from);
  assert.equal(stateOf(file,requestId).measure_state,'settled');
 }
 {
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seed(file,id);
  const text=refusal(file,"UPDATE canonical_write_receipt SET state='applied',applied_revision=1,error_class=NULL,next_attempt_at=NULL,settled_at='"+AT+"',measure_state='settled',"+M.COUNTER_COLUMNS.map(name=>name+'=0').join(',')+" WHERE request_id='"+requestId+"'");
  assert.match(text||'',/canonical_receipt_measure_settle/,'the database itself refuses `settled` from pending');
 }
 // 4. a settle claims nothing the target does not have: a target below the planned effect's revision refuses it (the D0 B5 target-at-revision-0 case)
 {
  const {file,requestId}=await fresh({mode:'enforce',gate:'require'});
  const text=refusal(file,"UPDATE canonical_write_receipt SET state='unknown',error_class='film_person_unavailable',next_attempt_at='"+LATER+"' WHERE request_id='"+requestId+"';UPDATE canonical_write_receipt SET state='applied',applied_revision=1,error_class=NULL,next_attempt_at=NULL,settled_at='"+AT+"',measure_state='settled',"+M.COUNTER_COLUMNS.map(name=>name+'=0').join(',')+" WHERE request_id='"+requestId+"'");
  assert.match(text||'',/canonical_receipt_measure_settle/,'the target has no revision at all');
 }
 // 4. FALSE, FOREIGN and STALE evidence are refused (abandoned for review) and never measured
 for(const [label,patch] of [['wrong request id',{requestId:'someone-else'}],['foreign target',{target:{kind:'film',id:'film:tmdb:1'}}],['wrong digest',{contentDigest:'f'.repeat(64)}],['stale revision',{appliedRevision:7}],['extra field',{extra:1}]]){
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seed(file,id);
  const result=await reconcileReceipts(envOf(file),{operations:operationOf(row=>evidenceOf(row,patch)),now:()=>LATER,limit:5,settle:true});
  assert.deepEqual(result.applied,[],label);
  const row=stateOf(file,requestId);
  assert.deepEqual([row.state,row.error_class,row.measure_state],['abandoned','evidence_invalid',null],label+': for review, never applied');
 }
 // 4. transition CAS, current attempt and re-read on a race, through reconcileReceipts: the receipt moves between the readback and the settle
 for(const [label,race] of [['state moved','UPDATE canonical_write_receipt SET state=\'abandoned\',error_class=\'raced\',next_attempt_at=NULL,settled_at=\''+AT+'\' WHERE request_id=\'%\''],['new attempt','UPDATE canonical_write_receipt SET state=\'failed\',error_class=\'film_person_unavailable\',next_attempt_at=\''+LATER+'\' WHERE request_id=\'%\';UPDATE canonical_write_receipt SET state=\'pending\',attempts=2,next_attempt_at=\''+LATER+'\' WHERE request_id=\'%\'']]){
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seed(file,id);
  const result=await reconcileReceipts(envOf(file),{operations:operationOf(row=>evidenceOf(row),async row=>{assert.equal(sqlite(file,race.replaceAll('%',row.requestId)).status,0);}),now:()=>LATER,limit:5,settle:true});
  assert.deepEqual(result.applied,[],label);
  assert.equal(result.failed.length,1,label+': the stale transition fails as one unit');
  assert.equal(stateOf(file,requestId).measure_state,null,label+': nothing was settled from the stale read');
  assert.notEqual(stateOf(file,requestId).state,'applied',label);
 }
 // 4. the existing-request branch of receiptedWrite: the same rules (separator, settle, refusal of false evidence, race)
 const through=async(file,{id,requestId,evidence,hook,digest='a'.repeat(64),origin='epg'})=>{
  const env=envOf(file);
  return receiptedWrite(env,{requestId,operation:'film_facts',origin,target:{kind:'film',id},expectedRevision:0,digest,now:()=>LATER,settle:true},{atomic:true,readback:async(_env,_target,row)=>{if(hook)await hook(row);return evidence?{evidence:typeof evidence==='function'?evidence(row):evidence}:{digest:'0'.repeat(64)};},run:async()=>{throw new Error('not run');}});
 };
 {
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seed(file,id);
  const outcome=await through(file,{id,requestId,evidence:row=>evidenceOf(row)});
  assert.equal(outcome.state,'applied');assert.deepEqual([stateOf(file,requestId).measure_state,stateOf(file,requestId).measure_fills],['settled',0]);
 }
 {
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seed(file,id);
  const outcome=await through(file,{id,requestId,evidence:row=>evidenceOf(row,{contentDigest:'e'.repeat(64)})});
  assert.equal(outcome.state,'abandoned');assert.equal(stateOf(file,requestId).measure_state,null);
 }
 {
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seed(file,id);
  await assert.rejects(()=>through(file,{id,requestId,evidence:row=>evidenceOf(row),hook:async row=>{assert.equal(sqlite(file,"UPDATE canonical_write_receipt SET state='abandoned',error_class='raced',next_attempt_at=NULL,settled_at='"+AT+"' WHERE request_id='"+row.requestId+"'").status,0);}}));
  assert.deepEqual([stateOf(file,requestId).state,stateOf(file,requestId).measure_state],['abandoned',null],'the race wins, nothing is settled from the stale read');
 }
 // without `settle` (every caller today) the move is the unchanged applied UPDATE: gate off, NULL measurement; and under `require` the database refuses it as a whole (safe, not a bypass)
 {
  const {file,id,requestId}=await fresh({mode:'enforce'});seed(file,id);
  await reconcileReceipts(envOf(file),{operations:operationOf(row=>evidenceOf(row)),now:()=>LATER,limit:5});
  assert.deepEqual([stateOf(file,requestId).state,stateOf(file,requestId).measure_state],['applied',null],'gate off: legacy settle, unknown coverage');
 }
 {
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seed(file,id);
  const result=await reconcileReceipts(envOf(file),{operations:operationOf(row=>evidenceOf(row)),now:()=>LATER,limit:5});
  assert.deepEqual(result.applied,[]);assert.equal(result.failed.length,1);
  assert.notEqual(stateOf(file,requestId).state,'applied','under require the unsettled legacy mark is refused, not silently accepted');
 }
 // a receipt OUTSIDE the scope keeps the old behaviour exactly: pending -> applied directly by evidence, with no separator and no measurement
 {
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require',row:{operation:'film_credits',origin:'epg'}});seed(file,id);
  const batches=[];
  const ops=new Map([['film_credits',defineOperation({operation:'film_credits',atomic:true,readback:async(_e,_t,row)=>({evidence:evidenceOf(row)}),replay:async()=>{throw new Error('no');},revalidate:async()=>'stale'})]]);
  const result=await reconcileReceipts(envOf(file,{onBatch:async statements=>{batches.push(statements.map(item=>item.text));}}),{operations:ops,now:()=>LATER,limit:5,settle:true});
  assert.deepEqual(result.applied,[requestId]);
  assert.equal(batches.flat().filter(text=>/^UPDATE canonical_write_receipt/.test(text)).length,1,'one transition, no separator');
  assert.equal(stateOf(file,requestId).measure_state,null,'out of scope: never measured, and require does not block it');
 }
}

// ---------------------------------------------------------------------------------------------------------------- 5. Fences: false mode_off, stale mode, stale control revision (the zero vector included)
{
 // live `enforce`: an `unmeasured/mode_off` classification is false
 {
  const {file,id,requestId}=await fresh({mode:'enforce'});
  const live=control(file);
  const result=await commit(file,{id,requestId,measurement:M.unmeasuredColumns({controlRevision:live.revision})});
  assert.equal(result.ok,false);assert.match(result.message,/canonical_receipt_measure_fence/);
  assert.equal(receipt(file,requestId).state,'pending');
 }
 // live `hold`: also false; and `measured` under the other active mode is a stale mode
 {
  const {file,id,requestId}=await fresh({mode:'enforce'});setMode(file,'hold');
  const live=control(file);
  assert.match((await commit(file,{id,requestId,measurement:M.unmeasuredColumns({controlRevision:live.revision})})).message,/canonical_receipt_measure_fence/);
  assert.match((await commit(file,{id,requestId,measurement:M.measuredColumns({counts:zero(),mode:'enforce',controlRevision:live.revision})})).message,/canonical_receipt_measure_fence/,'a stale mode');
  const accepted=await commit(file,{id,requestId,measurement:M.measuredColumns({counts:counts({ref_hold:0,refusals:{...zero().refusals,hold:2}}),mode:'hold',controlRevision:live.revision})});
  assert.equal(accepted.ok,true,accepted.message);
  assert.equal(receipt(file,requestId).measure_mode,'hold','hold is a measured mode');
 }
 // live `off`: `unmeasured/mode_off` is accepted; `measured` is refused (there is no active mode to measure under); a stale control revision is refused
 {
  const {file,id,requestId}=await fresh();
  const live=control(file);
  assert.match((await commit(file,{id,requestId,measurement:M.measuredColumns({counts:zero(),mode:'enforce',controlRevision:live.revision})})).message,/canonical_receipt_measure_fence/);
  assert.match((await commit(file,{id,requestId,measurement:M.unmeasuredColumns({controlRevision:live.revision+1})})).message,/canonical_receipt_measure_fence/,'a stale or future control revision');
  const ok=await commit(file,{id,requestId,measurement:M.unmeasuredColumns({controlRevision:live.revision})});
  assert.equal(ok.ok,true,ok.message);
  const row=receipt(file,requestId);
  assert.deepEqual([row.measure_state,row.measure_reason,row.measure_mode,row.measure_fills],['unmeasured','mode_off','off',null],'off: counters are unknown (NULL), not zero');
 }
 // a control revision that moved after the plan (a mode move or a gate flip) makes the classification stale, the zero vector of a call without metadata included
 {
  const {file,id,requestId}=await fresh({mode:'enforce'});
  const planned=control(file);
  setGate(file,'require');
  const zeroVector=await commit(file,{id,requestId,measurement:M.measuredColumns({counts:zero(),mode:'enforce',controlRevision:planned.revision,reason:'no_metadata'})});
  assert.equal(zeroVector.ok,false);assert.match(zeroVector.message,/canonical_receipt_measure_fence/);
  assert.equal(receipt(file,requestId).state,'pending');
  setGate(file,'off');
  const stale=await commit(file,{id,requestId,measurement:M.measuredColumns({counts:counts({fills:1}),mode:'enforce',controlRevision:planned.revision})});
  assert.match(stale.message,/canonical_receipt_measure_fence/,'still stale after the gate is flipped back: the revision only rises');
  const fine=await commit(file,{id,requestId,measurement:M.measuredColumns({counts:zero(),mode:'enforce',controlRevision:control(file).revision,reason:'no_metadata'})});
  assert.equal(fine.ok,true,fine.message);
  assert.deepEqual([receipt(file,requestId).measure_reason,receipt(file,requestId).measure_fills],['no_metadata',0],'the measured zero vector is a valid classification, not an exemption');
 }
}

// ---------------------------------------------------------------------------------------------------------------- 8. An OLD-code batch in flight at the gate flip: the whole batch is rejected, the receipt stays pending
{
 const {file,id,requestId}=await fresh({mode:'enforce'});
 seedFilm(file,id);
 const env=envOf(file,{onBatch:async()=>{setGate(file,'require');}});
 // the unchanged writer (no measurement) built its batch while the gate was off; the flip lands before the batch runs
 const input={id,at:AT,requestId,expectedRevision:0,film:{contractVersion:1,originalTitle:'Old code',source:'tmdb'}};
 const gate=fenced.bindProducerFence(env,assertWritable(await readWriterGate(env)));
 await assert.rejects(()=>writeFilmFacts({...env,DB:env.DB},{...input,receiptMark:{requestId,attempt:1,now:AT,target:{kind:'film',id}}}),error=>/canonical_receipt_measure_required/.test(messageOf(error)));
 void gate;
 assert.equal(control(file).gate,'require');
 assert.deepEqual([receipt(file,requestId).state,receipt(file,requestId).measure_state],['pending',null],'the receipt stays pending for the new code');
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM film WHERE id='"+id+"'")),1,'the seeded Film remains; the refused batch did not mint');
 assert.equal(one(file,"SELECT original_title FROM film WHERE id='"+id+"'"),null,'no partial effect: the seeded Film was not rewritten');
 assert.equal(revisionOf(file,id),0,'and the revision did not move');
 // while the gate is `off` the same old-code write commits (unknown legacy coverage), and the same old-code write is refused only for the scoped receipt
 setGate(file,'off');
 const again=await writeFilmFacts(envOf(file),{...input,receiptMark:{requestId,attempt:1,now:AT,target:{kind:'film',id}}});
 assert.equal(again.written,true);
 assert.deepEqual([receipt(file,requestId).state,receipt(file,requestId).measure_state],['applied',null]);
}

// ---------------------------------------------------------------------------------------------------------------- 9. Gate `off` rows are unknown legacy coverage; reactivation rewrites nothing; the gate is reversible
{
 const {file,id,requestId}=await fresh({mode:'enforce'});
 assert.equal((await commit(file,{id,requestId,bump:'plain',tail:'old'})).ok,true);
 const snapshot=()=>JSON.stringify(rows(file,'SELECT * FROM canonical_write_receipt ORDER BY request_id'));
 const before=snapshot();
 for(const gate of ['require','off','require','off'])setGate(file,gate);
 assert.equal(snapshot(),before,'flipping the gate rewrites no receipt');
 assert.equal(control(file).gateRevision,5,'every flip raised the gate revision by one');
 assert.equal(receipt(file,requestId).measure_state,null);
 // the report read: NULL rows are counted beside, never inside, the totals, and the attribution index serves it
 const report=rows(file,"SELECT measure_state,COUNT(*) AS receipts,COALESCE(SUM(measure_fills),0) AS fills FROM canonical_write_receipt WHERE state='applied' AND origin='epg' AND operation IN ('film_facts','film_metadata') GROUP BY measure_state");
 assert.deepEqual(report,[{measure_state:null,receipts:1,fills:0}]);
 // a gate counter that does not move with the gate, or a gate that moves without it, is refused
 assert.match(refusal(file,"UPDATE film_metadata_provenance_control SET measure_gate='require',revision=revision+1 WHERE id=1")||'',/film_metadata_provenance_measure_gate/);
 assert.match(refusal(file,"UPDATE film_metadata_provenance_control SET measure_gate_revision=measure_gate_revision+1,revision=revision+1 WHERE id=1")||'',/film_metadata_provenance_measure_gate/);
 assert.notEqual(refusal(file,"UPDATE film_metadata_provenance_control SET measure_gate='maybe',measure_gate_revision=measure_gate_revision+1,revision=revision+1 WHERE id=1"),null);
 assert.notEqual(refusal(file,"DELETE FROM film_metadata_provenance_control"),null,'the control row is still never deleted');
 // a mode move leaves the gate and its counter alone
 setMode(file,'hold');assert.deepEqual([control(file).gate,control(file).gateRevision],['off',5]);
 // the one-way mode rule of 0049 is untouched
 assert.notEqual(refusal(file,"UPDATE film_metadata_provenance_control SET mode='off',revision=revision+1 WHERE id=1"),null);
 // `require` shows the unmeasured legacy rows as unknown in the same read: with the gate on, a NEW scoped receipt cannot join them
 setGate(file,'require');
 const {id:id2,requestId:r2}=await (async()=>{const id=FILM(seq++),requestId='r-gate-'+seq;pendingRow(file,requestId,{id});return {id,requestId};})();
 const refused=await commit(file,{id:id2,requestId:r2,bump:'plain',tail:'old'});
 assert.equal(refused.ok,false);assert.match(refused.message,/canonical_receipt_measure_required/);
}

// ---------------------------------------------------------------------------------------------------------------- 7. Scoped exclusions: the scope is origin AND operation; every other writer is unchanged under `require`
{
 // the scope predicate: exactly the D18 operations of the four origins, selected by origin and operation (never by a receipt tail), film_sync_state outside
 for(const origin of M.MEASURED_ORIGINS)for(const operation of M.MEASURED_OPERATIONS)assert.equal(M.isMeasuredScope(origin,operation),true,origin+'/'+operation);
 for(const [origin,operation] of [['epg','film_sync_state'],['epg','film_credits'],['epg','film_mutation'],['owner_route','film_facts'],['catalog_enrichment','film_sync_state'],['letterboxd_admission','film_admission'],['metadata_sync','film_dimension'],['dictionary','film_merge'],['epg','person_state']])assert.equal(M.isMeasuredScope(origin,operation),false,origin+'/'+operation);
 // the witness variant is selected by the scope and by nothing else
 const plain=M.bumpFor({origin:'owner_route',operation:'film_facts',requestId:'x',kind:'film',id:'film:tmdb:1',at:AT});
 const witnessed=M.bumpFor({origin:'catalog_enrichment',operation:'film_metadata',requestId:'x',kind:'film',id:'film:tmdb:1',at:AT});
 assert.equal(plain[0],fenced.BUMP);assert.equal(witnessed[0],fenced.WITNESS_BUMP);assert.deepEqual(witnessed[1],['film','film:tmdb:1',AT,'x']);
 assert.throws(()=>M.measuredTail({origin:'epg',operation:'film_sync_state',requestId:'x',attempt:1,target:{kind:'film',id:'film:tmdb:1'},now:AT,measurement:M.settledColumns()}),error=>error.code==='film_person_invalid','a measured tail is refused outside the scope before the database');
 // the database refuses a measurement on a receipt outside the scope (film_sync_state of metadata_sync shares the writer but is NOT in D18), and `require` never blocks it
 for(const [origin,operation] of [['metadata_sync','film_sync_state'],['epg','film_credits'],['letterboxd_admission','film_admission']]){
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require',row:{origin,operation}});
  const body=measuredFor(file,{fills:1});
  const bad=await commit(file,{id,requestId,origin:'epg',operation:'film_facts',measurement:body});
  assert.equal(bad.ok,false,'the SCOPE is the receipt row, so a wrong claim by the caller cannot measure '+operation);assert.match(bad.message,/canonical_receipt_measure_scope|canonical_receipt_measure_required/);
  const unblocked=await commit(file,{id,requestId,bump:'plain',tail:'old'});
  assert.equal(unblocked.ok,true,operation+' under require: '+unblocked.message);
  assert.deepEqual([receipt(file,requestId).state,receipt(file,requestId).measure_state],['applied',null]);
 }
 // the real unscoped writers under `require`, through the real receipt: unchanged
 const file=open();setMode(file,'enforce');setGate(file,'require');
 seedFilm(file,'film:tmdb:6003');
 const env=envOf(file);
 const markOf=(requestId,target,attempt=1)=>({requestId,attempt,now:AT,target});
 const through=async(operation,origin,target,expected,run)=>{
  const request={requestId:operation+':'+target.id,operation,origin,target,expectedRevision:expected,digest:await digestOf({operation,target}),now:()=>AT};
  const out=await receiptedWrite(env,request,{atomic:true,readback:async()=>null,run:ctx=>run(markOf(ctx.requestId,ctx.target,ctx.attempt),ctx)});
  return out;
 };
 const results=[];
 results.push(['mutateFilm',await through('film_mutation','epg',{kind:'film',id:'film:tmdb:6001'},0,(mark)=>mutateFilm(env,{id:'film:tmdb:6001',expectedRevision:0,at:AT,receiptMark:mark,film:{contractVersion:1,originalTitle:'One'}}))]);
 results.push(['mutatePerson',await through('person_mutation','epg',{kind:'person',id:'person:director/6002'},0,(mark)=>mutatePerson(env,{id:'person:director/6002',expectedRevision:0,at:AT,receiptMark:mark,person:{roleId:'director/6002',contractVersion:1}}))]);
 for(const [name,out] of results)assert.equal(out.state,'applied',name+' under require: '+JSON.stringify(out.errorClass));
 // the OWNER route: writeFilmFacts with no receipt at all, and film_sync_state through the SAME writer with a receipt of the unscoped operation
 const owner=await writeFilmFacts(env,{id:'film:tmdb:6003',expectedRevision:0,at:AT,requestId:'owner',film:{contractVersion:1,originalTitle:'Owner',source:'tmdb'}});
 assert.equal(owner.written,true,'the owner route has no receipt and is not gated');
 const sync=await through('film_sync_state','metadata_sync',{kind:'film',id:'film:tmdb:6003'},1,(mark)=>writeFilmFacts(env,{id:'film:tmdb:6003',expectedRevision:1,at:AT,requestId:'sync',receiptMark:mark,film:{contractVersion:1,originalTitle:'Owner',source:'tmdb'},sync:{metadataAt:AT}}));
 assert.equal(sync.state,'applied','film_sync_state shares the writer but is not under the witness');
 // membership, merge and the dual-tail admission shape
 const membership=await setFilmMembership(env,{id:'film:tmdb:6003',member:true,version:1,at:AT}).then(()=>'ok',error=>error.code);
 assert.ok(['ok','film_person_membership_closed'].includes(membership),'membership is outside the gate (it is either written or closed by its own marker, never by the measurement)');
 // the dual-tail shape of `unifiedStatements` (one BUMP, two applied tails of two receipts) is unchanged under require
 {
  const f=open();setMode(f,'enforce');setGate(f,'require');
  const id='film:tmdb:6004';
  pendingRow(f,'tail-1',{id,operation:'film_admission',origin:'letterboxd_admission'});pendingRow(f,'tail-2',{id,operation:'film_admission',origin:'letterboxd_admission'});
  const e=envOf(f);const gate=fenced.bindProducerFence(e,assertWritable(await readWriterGate(e)));
  const entities=[{kind:'film',id,expected:0}];
  const statements=fenced.head(gate,entities);statements.push([fenced.BUMP,['film',id,AT]]);
  for(const requestId of ['tail-1','tail-2'])statements.push(...fenced.appliedTail({requestId,attempt:1,target:{kind:'film',id},now:AT}));
  await fenced.commit(e,gate,statements,entities,[]);
  assert.deepEqual([receipt(f,'tail-1').state,receipt(f,'tail-2').state],['applied','applied']);
 }
 void mergeFilms;
}
// the scanner agrees that the dual-tail writer is a plain-BUMP, unscoped path (it stays outside the witness)
{
 const source=fs.readFileSync('src/film-admission-unified.js','utf8');
 assert.match(source,/statements\.push\(\[fenced\.BUMP,\['film',id,at\]\]\)/);
 assert.doesNotMatch(source,/witnessBump|WITNESS_BUMP|canonical-receipt-measure/,'the admission writer never uses the witness variant');
 // D1 INERT-WIRING assertion, replaced by node D3 (AIR-727): the writer and the receipt module import the vocabulary now; the receipts module
 // takes the scope predicate, the settle fragment and the capability probe, the writer takes the tail/bump builders. One function owns the bump choice.
 const {bundledModules}=await import(pathToFileURL(path.resolve('scripts/film-writer-inventory.mjs')).href);
 const bundled=new Set(bundledModules({}));
 assert.equal(bundled.has('src/canonical-receipt-measure.js'),true,'the receipt module imports it for the scope predicate and the settle fragment (inert without the `settle` option)');
 const users=fs.readdirSync('src',{recursive:true}).filter(name=>name.endsWith('.js')&&name!=='canonical-receipt-measure.js').filter(name=>/canonical-receipt-measure/.test(fs.readFileSync(path.join('src',name),'utf8'))).sort();
 assert.deepEqual(users,['canonical-film-writers.js','canonical-producer-events.js','canonical-receipts.js','catalog-enrichment-episode-d1.js'],'node D3 wiring: the writer, the receipt module, the episode seal and the outcome insert (stored freeze payload) import the vocabulary, nobody else');
 assert.match(fs.readFileSync('src/canonical-receipts.js','utf8'),/import \{isMeasuredScope,measureSchemaPresent,settledMeasure\} from '\.\/canonical-receipt-measure\.js';/,'the receipt module takes the scope predicate, the capability probe and the settle fragment; never bumpFor or measuredTail');
 assert.match(fs.readFileSync('src/canonical-producer-events.js','utf8'),/import \{lineageProvenanceSql\} from '\.\/canonical-receipt-measure\.js';/,'the outcome insert takes only the stored-freeze payload builder');
 assert.match(fs.readFileSync('src/canonical-film-writers.js','utf8'),/measuredTail\(\{/,'the writer builds the measured tail from the final plan');
 assert.match(fs.readFileSync('src/canonical-film-writers.js','utf8'),/bumpFor\(\{/,'the writer takes its bump from the one scoped function');
}

// ---------------------------------------------------------------------------------------------------------------- Shapes: zero is not unknown; immutability; non-applied rows; scope on the row
{
 const base=async(options={})=>fresh({mode:'enforce',...options});
 const applyRaw=(file,requestId,sets,{revision=control(file).revision,witness=true,id}={})=>{
  if(witness)assert.equal(sqlite(file,"INSERT INTO canonical_revision (kind,id,revision,updated_at,last_request_id,last_request_revision) VALUES ('film','"+id+"',1,'"+AT+"','"+requestId+"',1)").status,0);
  return refusal(file,"UPDATE canonical_write_receipt SET state='applied',applied_revision=1,error_class=NULL,next_attempt_at=NULL,settled_at='"+AT+"',"+sets+" WHERE request_id='"+requestId+"'");
 };
 const all=value=>M.COUNTER_COLUMNS.map(name=>name+'='+value).join(',');
 // measured with a NULL counter: refused (a missing counter is never read as zero)
 {const {file,id,requestId}=await base();const rev=control(file).revision;
  assert.match(applyRaw(file,requestId,"measure_state='measured',measure_mode='enforce',measure_control_revision="+rev+","+M.COUNTER_COLUMNS.slice(1).map(name=>name+'=0').join(','),{id})||'',/canonical_receipt_measure_shape/);}
 // measured under mode off in the column: refused by shape (the fence is separate)
 {const {file,id,requestId}=await base();const rev=control(file).revision;
  assert.match(applyRaw(file,requestId,"measure_state='measured',measure_mode='off',measure_control_revision="+rev+","+all(0),{id})||'',/canonical_receipt_measure_(shape|fence)/,'refused by shape and again by the fence (whichever trigger fires first)');}
 // unmeasured carrying counters: refused (unknown is NULL)
 {const {file,id,requestId}=await fresh();const rev=control(file).revision;
  assert.match(applyRaw(file,requestId,"measure_state='unmeasured',measure_reason='mode_off',measure_mode='off',measure_control_revision="+rev+","+all(0),{id})||'',/canonical_receipt_measure_shape/);}
 // settled with a non-zero counter or with attribution: refused
 {const {file,id,requestId}=await base();
  assert.match(applyRaw(file,requestId,"measure_state='settled',"+M.COUNTER_COLUMNS.map((name,index)=>name+'='+(index===0?1:0)).join(','),{id,witness:false})||'',/canonical_receipt_measure_/);}
 // a counter below zero or a non-integer is refused by the column
 {const {file,id,requestId}=await base();const rev=control(file).revision;
  assert.notEqual(applyRaw(file,requestId,"measure_state='measured',measure_mode='enforce',measure_control_revision="+rev+","+M.COUNTER_COLUMNS.map((name,index)=>name+'='+(index===0?-1:0)).join(','),{id}),null);}
 {const {file,id,requestId}=await base();const rev=control(file).revision;
  assert.notEqual(applyRaw(file,requestId,"measure_state='measured',measure_mode='enforce',measure_control_revision="+rev+","+M.COUNTER_COLUMNS.map((name,index)=>name+'='+(index===0?"'x'":0)).join(','),{id}),null,'STRICT: a counter is an integer');}
 // a measurement on a non-applied receipt or on insert: refused
 {const {file,requestId}=await base();
  assert.match(refusal(file,"UPDATE canonical_write_receipt SET state='unknown',error_class='film_person_unavailable',measure_fills=1 WHERE request_id='"+requestId+"'")||'',/canonical_receipt_measure_shape/);
  assert.match(refusal(file,"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at,measure_fills) VALUES ('ins','film_facts','epg','film','film:tmdb:9','"+'a'.repeat(64)+"',0,2,'pending',1,'"+AT+"','"+AT+"','"+AT+"',0)")||'',/canonical_receipt_measure_shape/);}
 // immutability: once set, no measure column changes (and an applied receipt is terminal anyway)
 {const {file,id,requestId}=await base();assert.equal((await commit(file,{id,requestId,measurement:measuredFor(file,{fills:1})})).ok,true);
  assert.notEqual(refusal(file,"UPDATE canonical_write_receipt SET measure_fills=2 WHERE request_id='"+requestId+"'"),null);
  assert.match(refusal(file,"UPDATE canonical_write_receipt SET measure_state=NULL WHERE request_id='"+requestId+"'")||'',/canonical_receipt_(measure_immutable|transition)/);
  assert.notEqual(refusal(file,"DELETE FROM canonical_write_receipt WHERE request_id='"+requestId+"'"),null);}
 // attribution: NULL is measured and unattributed; a run key and a generation are stored; a bad key is refused by the column
 {const {file,id,requestId}=await base();
  assert.equal((await commit(file,{id,requestId,measurement:measuredFor(file,{fills:1},{runKey:'run-9:3',gen:7})})).ok,true);
  assert.deepEqual([receipt(file,requestId).measure_run_key,receipt(file,requestId).measure_gen],['run-9:3',7]);}
 {const {file,id,requestId}=await base();
  assert.throws(()=>measuredFor(file,{fills:1},{runKey:'bad key'}),error=>error.code==='film_person_invalid');
  assert.throws(()=>M.counterVector({fills:1}),error=>error.code==='film_person_invalid','an incomplete counts object is never read as zero');}
 // retry of one request id: a second attempt of the same request commits through its own witness bump and is classified once
 {const {file,id,requestId}=await base();
  // attempt 1 failed (retryable), attempt 2 is the SAME request id: it commits through its own witness and is classified exactly once
  assert.equal(sqlite(file,"UPDATE canonical_write_receipt SET state='failed',error_class='film_person_unavailable',next_attempt_at='"+LATER+"',updated_at='"+AT+"' WHERE request_id='"+requestId+"';UPDATE canonical_write_receipt SET state='pending',attempts=2,planned_revision=0,marker_generation=2,next_attempt_at='"+LATER+"',updated_at='"+LATER+"' WHERE request_id='"+requestId+"'").status,0);
  const second=await commit(file,{id,requestId,attempt:2,at:LATER,measurement:measuredFor(file,{fills:1})});
  assert.equal(second.ok,true,second.message);
  const row=receipt(file,requestId);
  assert.deepEqual([row.state,row.attempts,row.measure_state,row.measure_fills],['applied',2,'measured',1],'retry of one request id');
  assert.equal(Number(one(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE request_id='"+requestId+"'")),1);}
 // the EPG valid cases: blank fill (fills=1), agreed-only update, clear (metadata:null as owner_actions/history), non-metadata zero, historical settle done above
 for(const [label,patch,extra] of [['blank fill',{fills:1},{}],['agreed only',{agreed:1},{}],['clear',{history:1,owner_actions:0},{}],['non-metadata zero',{},{reason:'no_metadata'}]]){
  const {file,id,requestId}=await base();
  const result=await commit(file,{id,requestId,measurement:measuredFor(file,patch,extra)});
  assert.equal(result.ok,true,label+': '+result.message);
  assert.equal(receipt(file,requestId).measure_state,'measured',label);
 }
 {const {file,id,requestId}=await base();
  assert.equal((await commit(file,{id,requestId,measurement:measuredFor(file,{refusals:{...zero().refusals,owner_kept:1}})})).ok,true);
  assert.equal(Number(one(file,"SELECT measure_ref_owner_kept FROM canonical_write_receipt WHERE request_id='"+requestId+"'")),1,'a nested refusal counter lands in its own column');}
}

// ---------------------------------------------------------------------------------------------------------------- Review corrections: total shape predicates (A), no settle over a real mutation witness (B), opt-in separator with a re-read (C)
{
 const ZERO=M.COUNTER_COLUMNS.map(name=>name+'=0');
 const settleSql=(requestId,sets)=>"UPDATE canonical_write_receipt SET state='applied',applied_revision=1,error_class=NULL,next_attempt_at=NULL,settled_at='"+AT+"',"+sets+" WHERE request_id='"+requestId+"'";
 const toState=(file,requestId,state)=>assert.equal(sqlite(file,"UPDATE canonical_write_receipt SET state='"+state+"',error_class='film_person_unavailable',next_attempt_at='"+LATER+"',updated_at='"+AT+"' WHERE request_id='"+requestId+"'").status,0);
 const seedRevision=(file,id,revision=1,witness=null)=>assert.equal(sqlite(file,"INSERT INTO canonical_revision (kind,id,revision,updated_at"+(witness?",last_request_id,last_request_revision":"")+") VALUES ('film','"+id+"',"+revision+",'"+AT+"'"+(witness?",'"+witness.requestId+"',"+witness.revision:"")+")").status,0);
 // A. THREE-VALUED LOGIC: every shape predicate is total. A valid failed/unknown receipt at the required target revision, with the witness-free historical settle, refuses each incomplete shape with the SHAPE rule itself.
 for(const from of ['failed','unknown']){
  const variants=[
   ['exactly one NULL counter',ZERO.map((text,index)=>index===16?M.COUNTER_COLUMNS[16]+'=NULL':text)],
   ['every counter NULL',M.COUNTER_COLUMNS.map(name=>name+'=NULL')],
   ['a non-zero counter',ZERO.map((text,index)=>index===3?M.COUNTER_COLUMNS[3]+'=1':text)],
  ];
  for(const [label,counters] of variants){
   const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seedRevision(file,id);toState(file,requestId,from);
   assert.match(refusal(file,settleSql(requestId,"measure_state='settled',"+counters.join(',')))||'',/canonical_receipt_measure_shape/,from+' settled with '+label+': refused by the shape rule, not by an earlier state rule');
   assert.notEqual(receipt(file,requestId).state,'applied');
  }
  {const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seedRevision(file,id);toState(file,requestId,from);
   assert.match(refusal(file,settleSql(requestId,"measure_state='settled',measure_run_key='run-1',"+ZERO.join(',')))||'',/canonical_receipt_measure_shape/,from+' settled with attribution: shape');}
  {const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seedRevision(file,id);toState(file,requestId,from);
   assert.equal(refusal(file,settleSql(requestId,"measure_state='settled',"+ZERO.join(','))),null,from+': the valid all-zero control is accepted');
   assert.deepEqual([receipt(file,requestId).state,receipt(file,requestId).measure_state],['applied','settled']);}
 }
 // A. unmeasured: a NULL reason with otherwise valid witness, live off mode and revision is refused by SHAPE; the same statement with reason mode_off is accepted
 for(const [label,sets,expected] of [['NULL reason',"measure_state='unmeasured',measure_mode='off',measure_control_revision=%REV%",/canonical_receipt_measure_shape/],['valid control',"measure_state='unmeasured',measure_reason='mode_off',measure_mode='off',measure_control_revision=%REV%",null]]){
  const {file,id,requestId}=await fresh();seedRevision(file,id,1,{requestId,revision:1});
  const out=refusal(file,settleSql(requestId,sets.replace('%REV%',control(file).revision)));
  if(expected)assert.match(out||'',expected,'unmeasured '+label);else assert.equal(out,null,'unmeasured '+label);
 }
 // A. measured with a NULL mode column is refused by shape (NULL IN (...) is not true)
 {const {file,id,requestId}=await fresh({mode:'enforce'});seedRevision(file,id,1,{requestId,revision:1});
  assert.match(refusal(file,settleSql(requestId,"measure_state='measured',measure_control_revision="+control(file).revision+","+ZERO.join(',')))||'',/canonical_receipt_measure_(shape|fence)/,'measured with a NULL mode: refused (the shape rule and the live fence both reject it; trigger order is unspecified)');}
 // A. a NULL applied revision cannot slip past the witness or settle rules either
 {const {file,id,requestId}=await fresh({mode:'enforce'});seedRevision(file,id,1,{requestId,revision:1});
  assert.notEqual(refusal(file,"UPDATE canonical_write_receipt SET state='applied',applied_revision=NULL,settled_at='"+AT+"',measure_state='measured',measure_mode='enforce',measure_control_revision="+control(file).revision+","+ZERO.join(',')+" WHERE request_id='"+requestId+"'"),null);}

 // B. a live witness of THIS request at exactly the planned+1 revision is a real mutation record: it is never a settle, from failed or unknown. A stale, foreign or absent witness is not proof of this request.
 for(const from of ['failed','unknown']){
  {const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seedRevision(file,id,1,{requestId,revision:1});toState(file,requestId,from);
   assert.match(refusal(file,settleSql(requestId,"measure_state='settled',"+ZERO.join(',')))||'',/canonical_receipt_measure_settle/,from+': a real mutation witness is not a historical settle');
   assert.notEqual(receipt(file,requestId).state,'applied');}
  for(const [label,witness,revision] of [['no witness',null,1],['another request',{requestId:'some-other-request',revision:1},1],['this request at another revision',null,3]]){
   const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});
   seedRevision(file,id,revision,label==='this request at another revision'?{requestId,revision:3}:witness);toState(file,requestId,from);
   assert.equal(refusal(file,settleSql(requestId,"measure_state='settled',"+ZERO.join(','))),null,from+': the historical exact-proof settle with '+label+' stays accepted');}
 }

 // C. the separator is OPT-IN. Without `settle` (every caller before node D3) a pending receipt is settled by ONE transition on the pre-apply schema and on the migrated gate-off schema alike.
 const evidenceOf=row=>({requestId:row.requestId,target:{kind:row.target.kind,id:row.target.id},contentDigest:row.contentDigest,appliedRevision:row.plannedRevision+1});
 const operationsOf=()=>new Map([['film_facts',defineOperation({operation:'film_facts',atomic:true,readback:async(_env,_target,row)=>({evidence:evidenceOf(row)}),replay:async()=>{throw new Error('no replay');},revalidate:async()=>'stale'})]]);
 const pre=path.join(root,'pre-measure.sqlite');assert.equal(sqlite(pre,sqlOf(beforeFiles)).status,0);
 const receiptUpdates=batches=>batches.flat().filter(text=>/^UPDATE canonical_write_receipt/.test(text));
 for(const [label,source] of [['pre-apply schema',pre],['migrated gate-off schema',template]]){
  for(const way of ['reconcile','existing-request']){
   const file=open(source);const id=FILM(seq++),requestId='default-'+way+'-'+seq;
   pendingRow(file,requestId,{id});seedRevision(file,id);
   const batches=[];const env=envOf(file,{onBatch:async statements=>{batches.push(statements.map(item=>item.text));}});
   if(way==='reconcile'){const result=await reconcileReceipts(env,{operations:operationsOf(),now:()=>LATER,limit:5});assert.deepEqual(result.applied,[requestId],label);}
   else{const outcome=await receiptedWrite(env,{requestId,operation:'film_facts',origin:'epg',target:{kind:'film',id},expectedRevision:0,digest:'a'.repeat(64),now:()=>LATER},{atomic:true,readback:async(_env,_target,row)=>({evidence:evidenceOf(row)}),run:async()=>{throw new Error('no run');},revalidate:async()=>'stale'});assert.equal(outcome.state,'applied',label);}
   assert.equal(receiptUpdates(batches).length,1,label+' / '+way+': one transition, no separator, no intermediate unknown');
   assert.equal(rows(file,"SELECT state FROM canonical_write_receipt WHERE request_id='"+requestId+"'")[0].state,'applied');
  }
 }
 // C. the enabled path decides each step from a RE-READ of the receipt. `armed(file,rule)` runs raw SQL just before the Nth matching receipt UPDATE batch, or loses the reply after it commits.
 const scenario=async(label,{way,when,sql=null,loseReply=null,expect,from=null,at=LATER})=>{
  const {file,id,requestId}=await fresh({mode:'enforce',gate:'require'});seedRevision(file,id);if(from)toState(file,requestId,from);
  let seen=0;
  const inner=d1Standin(file,{onBatch:async statements=>{
   const text=statements.map(item=>item.text).find(item=>when.test(item));
   if(text&&sql){seen++;assert.equal(sqlite(file,sql.replaceAll('%',requestId)).status,0);}
  }});
  const env={DB:loseReply?{...inner,prepare:inner.prepare.bind(inner),async batch(statements){const out=await inner.batch(statements);if(statements.some(item=>loseReply.test(item.text)))throw new Error('D1_ERROR: network connection lost');return out;}}:inner};
  let result,error=null;
  if(way==='reconcile')result=await reconcileReceipts(env,{operations:operationsOf(),now:()=>at,limit:5,settle:true});
  else{try{result=await receiptedWrite(env,{requestId,operation:'film_facts',origin:'epg',target:{kind:'film',id},expectedRevision:0,digest:'a'.repeat(64),now:()=>at,settle:true},{atomic:true,readback:async(_e,_t,row)=>({evidence:evidenceOf(row)}),run:async()=>{throw new Error('no run');},revalidate:async()=>'stale'});}catch(caught){error=caught;}}
  const row=receipt(file,requestId);
  expect({way,result,error,row,requestId,file},label);
  return row;
 };
 for(const way of ['reconcile','existing-request']){
  // a race BETWEEN the two transitions: the receipt moved to abandoned after the separator committed. Never applied, never settled.
  await scenario('between '+way,{way,when:/SET state='applied'/,sql:"UPDATE canonical_write_receipt SET state='abandoned',error_class='raced',next_attempt_at=NULL,settled_at='"+AT+"' WHERE request_id='%'",expect:({way,result,error,row},label)=>{
   assert.deepEqual([row.state,row.measure_state],['abandoned',null],label);
   if(way==='reconcile')assert.deepEqual([result.applied.length,result.failed.length],[0,1],label);else assert.ok(error,label+': the existing-request path surfaces the lost race');}});
  // a same-state NEW ATTEMPT between the two transitions: the proof of attempt 1 is never reused for attempt 2
  await scenario('new attempt '+way,{way,when:/SET state='applied'/,sql:"UPDATE canonical_write_receipt SET state='failed',error_class='film_person_unavailable',next_attempt_at='"+LATER+"' WHERE request_id='%';UPDATE canonical_write_receipt SET state='pending',attempts=2,next_attempt_at='"+LATER+"' WHERE request_id='%'",expect:({row},label)=>{
   assert.deepEqual([row.state,row.attempts,row.measure_state],['pending',2,null],label+': attempt 2 is untouched by attempt 1\'s proof');}});
  // a LOST REPLY after the separator committed: the re-read sees unknown and the settle proceeds
  await scenario('lost reply after the first transition '+way,{way,when:/never/,loseReply:/SET state='unknown'/,expect:({way,result,row},label)=>{
   assert.deepEqual([row.state,row.measure_state,row.measure_fills],['applied','settled',0],label);
   if(way==='reconcile')assert.equal(result.applied.length,1,label);}});
  // a LOST REPLY after the settle committed: the re-read proves applied at the proven revision and the outcome is applied, once
  await scenario('lost reply after the second transition '+way,{way,when:/never/,loseReply:/SET state='applied'/,expect:({way,result,error,row},label)=>{
   assert.deepEqual([row.state,row.measure_state,row.applied_revision],['applied','settled',1],label);
   if(way==='reconcile')assert.deepEqual([result.applied.length,result.failed.length],[1,0],label);else assert.equal(error,null,label);}});
  // the first transition lost its CAS to an independent actor that settled the receipt: the re-read reports the real applied state and writes nothing more
  await scenario('applied by another actor '+way,{way,when:/SET state='unknown'/,sql:"UPDATE canonical_write_receipt SET state='unknown',error_class='atomic_mark_missing',next_attempt_at='"+LATER+"' WHERE request_id='%';UPDATE canonical_write_receipt SET state='applied',applied_revision=1,error_class=NULL,next_attempt_at=NULL,settled_at='"+AT+"',measure_state='settled',"+ZERO.join(',')+" WHERE request_id='%'",expect:({row},label)=>{
   assert.deepEqual([row.state,row.measure_state],['applied','settled'],label);}});
 }

 // C. the DIRECT historical settle (the receipt is already failed or unknown, no separator): the same re-read rules through both entry points
 const THIRTEEN='2026-12-05T13:00:00.000Z';
 for(const from of ['failed','unknown'])for(const way of ['reconcile','existing-request']){
  await scenario('direct '+from+' lost reply after the settle '+way,{way,from,at:THIRTEEN,when:/never/,loseReply:/SET state='applied'/,expect:({way,result,error,row},label)=>{
   assert.deepEqual([row.state,row.measure_state,row.applied_revision],['applied','settled',1],label);
   if(way==='reconcile')assert.deepEqual([result.applied.length,result.failed.length],[1,0],label);else assert.equal(error,null,label+': the outcome is the actual applied state');}});
  await scenario('direct '+from+' concurrent new attempt '+way,{way,from,at:THIRTEEN,when:/SET state='applied'/,sql:(from==='unknown'?"UPDATE canonical_write_receipt SET state='failed',error_class='film_person_unavailable',next_attempt_at='"+THIRTEEN+"' WHERE request_id='%';":'')+"UPDATE canonical_write_receipt SET state='pending',attempts=attempts+1,next_attempt_at='"+THIRTEEN+"' WHERE request_id='%'",expect:({row},label)=>{
   assert.deepEqual([row.state,row.attempts,row.measure_state],['pending',2,null],label+': the proof of the old attempt is never reused');}});
  await scenario('direct '+from+' independent same-attempt settle '+way,{way,from,at:THIRTEEN,when:/SET state='applied'/,sql:"UPDATE canonical_write_receipt SET state='applied',applied_revision=1,error_class=NULL,next_attempt_at=NULL,settled_at='"+AT+"',measure_state='settled',"+ZERO.join(',')+" WHERE request_id='%'",expect:({way,result,error,row,requestId,file},label)=>{
   assert.deepEqual([row.state,row.measure_state,rows(file,"SELECT settled_at FROM canonical_write_receipt WHERE request_id='"+requestId+"'")[0].settled_at],['applied','settled',AT],label+': the independent write stands, ours was not applied on top');
   if(way==='reconcile')assert.deepEqual([result.applied.length,result.failed.length],[1,0],label);else assert.equal(error,null,label);}});
 }
}

// ---------------------------------------------------------------------------------------------------------------- 11. Capability branch of the C1 attribution (F4)
{
 const schema=(file,columns)=>assert.equal(sqlite(file,'CREATE TABLE projection_run ('+columns+');').status,0);
 const bare=path.join(root,'cap-bare.sqlite');schema(bare,'projection TEXT PRIMARY KEY, lease_id TEXT');
 const withGen=path.join(root,'cap-gen.sqlite');schema(withGen,'projection TEXT PRIMARY KEY, lease_id TEXT, attempt_gen INTEGER');
 const noLease=path.join(root,'cap-nolease.sqlite');schema(noLease,'projection TEXT PRIMARY KEY, attempt_gen INTEGER');
 const handle=file=>d1Standin(file);
 assert.equal(await M.attemptGenCapability(handle(bare)),false);assert.equal(await M.attemptGenCapability(handle(withGen)),true);assert.equal(await M.attemptGenCapability(handle(noLease)),false,'the lease column is part of the capability');
 assert.equal(await M.attemptGenCapability(handle(path.join(root,'cap-missing.sqlite'))),false,'no table: no capability, no throw');
 // the real chain: the capability is whatever the actual projection_run says, never a filename or a version
 const actual=open();
 assert.equal(await M.attemptGenCapability(handle(actual)),rows(actual,"SELECT name FROM pragma_table_info('projection_run') WHERE name='attempt_gen'").length===1);
 // without the column the C1 write is accepted and unattributed; the attributed statement is selected only by the proof
 {
  const {file,id,requestId}=await fresh({mode:'enforce',row:{origin:'catalog_enrichment',operation:'film_metadata'}});
  const capable=await M.attemptGenCapability(handle(file));
  const gen=capable?{lease:'lease-1'}:null;
  const result=await commit(file,{id,requestId,origin:'catalog_enrichment',operation:'film_metadata',measurement:measuredFor(file,{fills:1},{gen})});
  assert.equal(result.ok,true,result.message);
  assert.equal(receipt(file,requestId).measure_gen,capable?receipt(file,requestId).measure_gen:null,'unattributed without the capability');
 }
 // a fixture schema WITH the column and the lease attributes: measure_gen is read from the lease row inside the applied statement
 {
  const {file,id,requestId}=await fresh({mode:'enforce',row:{origin:'catalog_enrichment',operation:'film_metadata'}});
  if(rows(file,"SELECT name FROM pragma_table_info('projection_run') WHERE name='attempt_gen'").length===0)assert.equal(sqlite(file,'ALTER TABLE projection_run ADD COLUMN attempt_gen INTEGER').status,0);
  assert.equal(sqlite(file,"INSERT INTO projection_run (projection,lease_id,attempt_gen) VALUES ('catalog_enrichment','lease-9',4) ON CONFLICT(projection) DO UPDATE SET lease_id='lease-9',attempt_gen=4").status,0);
  assert.equal(await M.attemptGenCapability(handle(file)),true);
  const result=await commit(file,{id,requestId,origin:'catalog_enrichment',operation:'film_metadata',measurement:measuredFor(file,{fills:1},{gen:{lease:'lease-9'}})});
  assert.equal(result.ok,true,result.message);
  assert.equal(receipt(file,requestId).measure_gen,4,'attributed to the generation of the lease the batch holds');
 }
 // a held filename or a schema version does not select the branch: the capability reads columns only
 const source=fs.readFileSync('src/canonical-receipt-measure.js','utf8');
 assert.doesNotMatch(source.split('\n').filter(line=>!/^\s*\/\//.test(line)).join('\n'),/schema_contract|on-hold|006[0-9]_/,'no version or filename check selects the attributed branch');
}

// ---------------------------------------------------------------------------------------------------------------- Cost, statement and index evidence (recorded in docs/evidence/catalog-enrichment/film-enrichment-d1-measurement-2026-12-05.md; estimates, not thresholds)
{
 const {file,id,requestId}=await fresh({mode:'enforce'});
 // statement count: the measured tail is the same TWO statements as the unmeasured tail (RECEIPT_TAIL_STATEMENTS), the witness variant replaces the BUMP one for one
 const measured=M.measuredTail({origin:'epg',operation:'film_facts',requestId,attempt:1,target:{kind:'film',id},now:AT,measurement:measuredFor(file,{fills:1})});
 assert.equal(measured.length,2);assert.equal(fenced.receiptTail({requestId,attempt:1,now:AT,target:{kind:'film',id}},{kind:'film',id}).length,2);
 assert.match(measured[0][0],/^UPDATE canonical_write_receipt SET state='applied'.*measure_state=\?/);
 assert.equal(measured[0][0].split('?').length-1,measured[0][1].length,'one bound value per placeholder');
 // rows written per scoped receipt (including trigger and index writes): measured vs the unmeasured legacy path, on the same Film shape
 const stats={read:0,written:0};
 const writeCost=async(label,run)=>{const f=open();setMode(f,'enforce');const i=FILM(seq++),r='r-cost-'+seq;pendingRow(f,r,{id:i});stats.read=0;stats.written=0;const e={DB:d1Standin(f,{rowStats:stats})};await run(f,e,i,r);return stats.written;};
 const run=async(variant,f,e,i,r)=>{
  const gate=fenced.bindProducerFence(e,assertWritable(await readWriterGate(e)));const entities=[{kind:'film',id:i,expected:0}];const s=fenced.head(gate,entities);
  s.push(variant==='measured'?fenced.witnessBump('film',i,AT,r):[fenced.BUMP,['film',i,AT]]);
  const tail=variant==='measured'?M.measuredTail({origin:'epg',operation:'film_facts',requestId:r,attempt:1,target:{kind:'film',id:i},now:AT,measurement:measuredFor(f,{fills:1})}):fenced.receiptTail({requestId:r,attempt:1,now:AT,target:{kind:'film',id:i}},{kind:'film',id:i});
  await fenced.commit(e,gate,s,entities,tail);
 };
 const legacy=await writeCost('legacy',(f,e,i,r)=>run('legacy',f,e,i,r));
 const measuredCost=await writeCost('measured',(f,e,i,r)=>run('measured',f,e,i,r));
 if(process.env.D1_EVIDENCE)console.log('rows written per scoped receipt batch (trigger and index writes included): legacy',legacy,'measured',measuredCost,'tail statements',measured.length);
 // sqlite's total_changes() counts ROWS changed (triggers included) and not index entries: the measured batch changes exactly the same rows as the legacy one. The D1 meter also counts index entries; the two partial
 // indexes receive ONE entry each per applied scoped receipt whether or not it is measured, so the measurement itself adds column bytes on rows that are written anyway. The real rows_written is measured from account telemetry in D2/D3.
 assert.equal(measuredCost,legacy,'the measurement changes no additional row: '+measuredCost+' vs '+legacy);
 // index use (EXPLAIN QUERY PLAN) of the four report reads of decision 20 / 21
 const plan=text=>{const r=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+text+';',encoding:'utf8'});assert.equal(r.status,0,r.stderr);return String(r.stdout).replace(/\n/g,' | ');};
 const SCOPE="state='applied' AND origin IN ('epg','catalog_enrichment','metadata_sync','dictionary') AND operation IN ('film_facts','film_metadata')";
 assert.match(plan("SELECT SUM(measure_fills) FROM canonical_write_receipt WHERE "+SCOPE+" AND origin='epg' AND measure_run_key='run-9:3'"),/canonical_write_receipt_measure_run/,'per-run attribution (EPG freeze scope)');
 assert.match(plan("SELECT SUM(measure_fills) FROM canonical_write_receipt WHERE "+SCOPE+" AND origin='catalog_enrichment' AND measure_gen BETWEEN 3 AND 7"),/canonical_write_receipt_measure_gen/,'C1 closed interval of generations');
 assert.match(plan("SELECT COUNT(*) FROM canonical_write_receipt WHERE "+SCOPE+" AND origin='epg' AND measure_run_key IS NULL"),/canonical_write_receipt_measure_run/,'the unattributed bucket');
 assert.match(plan("SELECT COUNT(*) FROM canonical_write_receipt WHERE "+SCOPE+" AND origin='epg' AND measure_state IS NULL"),/canonical_write_receipt_measure_(run|gen)/,'unknown legacy coverage is an index search too');
 // lifetime by origin: without statistics SQLite may prefer the older `due` index (state = 'applied'); the report read of node D3 names the attribution index, and the partial predicate lets SQLite accept the hint
 // (an `INDEXED BY` over a partial index that the query does not imply is an error), which proves the origin range is an index search
 assert.match(plan("SELECT measure_state,SUM(measure_fills) FROM canonical_write_receipt INDEXED BY canonical_write_receipt_measure_run WHERE "+SCOPE+" AND origin='epg' GROUP BY measure_state"),/SEARCH canonical_write_receipt USING INDEX canonical_write_receipt_measure_run \(origin=\?\)/,'lifetime by origin with the named index');
 // the pending insert is unchanged: no measure index entry for a pending receipt
 assert.equal(Number(one(file,"SELECT COUNT(*) FROM canonical_write_receipt WHERE state='pending'")),1);
}

console.log('film enrichment D1 measurement proof: OK');
