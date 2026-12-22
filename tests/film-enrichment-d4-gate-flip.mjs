import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-729 (ADR 0244 node D4; review of exact HEAD 65b707ae addressed): the dormant, owner-only operator of the reversible measurement gate (scripts/measure-gate-production.mjs), run OFFLINE over the real migration chain through the sqlite3-CLI D1 stand-in.
// No production database is opened, no credential is used, nothing is applied anywhere. Covered: arguments, read-only status, the exact off -> require compare-and-set (both revisions raised, mode untouched, history unchanged),
// replay / stale / missing / partial / duplicate refusals with zero batches, a lost compare-and-set race, the trigger semantics the gate rests on (an in-flight old-code applied UPDATE is rejected whole and the receipt stays pending;
// measured, settled and unscoped receipts still commit under `require`), and the require -> off rollback proof. The writer-level proofs (measured plans, mode/revision fence, legacy path) stay in tests/film-enrichment-d3-measured-writer.mjs.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {D1Error} from '../scripts/d1-adapter.mjs';
import fs from 'node:fs';
import {objectFingerprint} from '../scripts/d1-migration-window-production.mjs';
const refusing=(real,kind='statement')=>({...real,prepare:real.prepare,calls:real.calls,async batch(s){try{await real.batch(s);}catch(e){throw new D1Error(kind,e.message);}}});
import * as Op from '../scripts/measure-gate-production.mjs';
import {COUNTER_COLUMNS} from '../src/canonical-receipt-measure.js';

const stop=async(promise,reason)=>{try{await promise;}catch(error){assert.equal(error.reason,reason,String(error.reason));return error;}assert.fail('expected '+reason);};
const tracker=()=>{const states=[];return {states,track:state=>states.push(state)};};
const A=(...args)=>['node','op',...args];
const OP='air-729-d4-test';
const SET=(direction,mode,revision,gateRevision,operator=OP,schema=72)=>A('--target','iptv','--set-gate',direction,'--confirm','set-gate','--expect-schema-version',String(schema),'--expect-mode',mode,'--expect-revision',String(revision),'--expect-gate-revision',String(gateRevision),'--operator',operator);
const P=(direction,mode,revision,gateRevision,operator=OP,schemaVersion=72)=>({direction,schemaVersion,mode,revision,gateRevision,operator});

// ---- arguments ----
assert.deepEqual(Op.parseArgs(A()),{report:{configured:false,writes:false,writeState:'none'}},'default is a read-only no-op report');
assert.equal(Op.parseArgs(A('--target','iptv')).command,'status');
assert.equal(Op.parseArgs(A('--target','iptv','--status')).command,'status');
assert.deepEqual(Op.parseArgs(SET('require','hold',4,1)),{command:'set-gate',params:{direction:'require',schemaVersion:72,mode:'hold',revision:4,gateRevision:1,operator:OP}});
for(const bad of [
 A('--set-gate','require'),A('--target','other'),A('--target','iptv','--set-gate','on','--confirm','set-gate'),A('--target','iptv','--status','--set-gate','require'),
 SET('require','hold',4,1).slice(0,-2),A('--target','iptv','--set-gate','require','--confirm','apply','--expect-schema-version','72','--expect-mode','hold','--expect-revision','4','--expect-gate-revision','1','--operator',OP),
 SET('require','weird',4,1),SET('require','hold',4,1,OP,71),SET('require','hold',4,1,OP,0),A('--target','iptv','--set-gate','require','--confirm','set-gate','--expect-mode','hold','--expect-revision','4','--expect-gate-revision','1','--operator',OP),SET('require','hold',0,1),SET('require','hold',4,0),SET('require','hold','4x',1),SET('require','hold',4,1,'bad operator'),SET('require','hold',4,1,'x'.repeat(81)),
 A('--target','iptv','--confirm','set-gate'),A('--target','iptv','--expect-mode','hold'),A('--target','iptv','--set-gate','require','--set-gate','off','--confirm','set-gate'),
])assert.throws(()=>Op.parseArgs(bad),error=>error.name==='OperatorStop',JSON.stringify(bad));
// The statement is exact: one UPDATE of the control row, no mode assignment, both revisions raised, every pin in the WHERE clause.
assert.match(Op.FLIP_SQL,/^UPDATE film_metadata_provenance_control SET measure_gate=\?, measure_gate_revision=measure_gate_revision\+1, revision=revision\+1, updated_at=\?, updated_by=\? WHERE id=1 AND mode=\? AND revision=\? AND measure_gate=\? AND measure_gate_revision=\? /);
assert.doesNotMatch(Op.FLIP_SQL.split(' WHERE ')[0],/\bmode\s*=/,'the provenance mode is never assigned');

// ---- fixtures ----
const AT='2026-12-09T08:00:00.000Z';
const D=char=>char.repeat(64);
const receipt=(id,operation,origin,kind,target,state,extra='')=>"INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,marker_generation,state,attempts,next_attempt_at,created_at,updated_at) VALUES ('"+id+"','"+operation+"','"+origin+"','"+kind+"','"+target+"','"+D('a')+"',0,2,'pending',1,'"+AT+"','"+AT+"','"+AT+"');"+(state==='pending'?'':"UPDATE canonical_write_receipt SET state='"+state+"',"+(state==='applied'||state==='abandoned'?"next_attempt_at=NULL,settled_at='"+AT+"',":'')+"updated_at='"+AT+"'"+extra+" WHERE request_id='"+id+"';");
const populate=(file,moves=true)=>{
 const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
 sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 sql(file,"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+AT+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+AT+"')");
 sql(file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:2',1,'"+AT+"'),('film','film:tmdb:7',1,'"+AT+"')");
 sql(file,[
  receipt('p1','film_facts','epg','film','film:tmdb:1','pending'),
  receipt('p2','film_facts','catalog_enrichment','film','film:tmdb:8','pending'),
  receipt('a1','film_metadata','catalog_enrichment','film','film:tmdb:2','applied',',applied_revision=1'),
  receipt('f1','film_metadata','dictionary','film','film:tmdb:4','failed',",error_class='write_failed'"),
  receipt('o1','film_sync_state','letterboxd','film','film:tmdb:7','pending'),
 ].join('\n'));
 if(moves)for(const revision of [2,3,4])sql(file,"UPDATE film_metadata_provenance_control SET mode='"+(revision===4?'hold':'enforce')+"',revision="+revision+",updated_at='"+AT+"',updated_by='fixture' WHERE id=1");
};
// the operator under test is pinned to schema 72 (--expect-schema-version 72), so its world is the chain 0001..0072 whatever is admitted later
const world=(version=72,moves=true)=>{const file=migrated(version);populate(file,moves);return {file,db:d1Standin(file)};};
const control=file=>sql(file,'SELECT id,mode,revision,updated_at,updated_by,measure_gate,measure_gate_revision FROM film_metadata_provenance_control');
const snapshot=file=>({
 receipts:sql(file,'SELECT * FROM canonical_write_receipt ORDER BY request_id'),
 revisions:sql(file,'SELECT * FROM canonical_revision ORDER BY kind,id'),
 history:sql(file,'SELECT COUNT(*) n FROM film_metadata_history')[0].n,fields:sql(file,'SELECT COUNT(*) n FROM film_metadata_field')[0].n,commands:sql(file,'SELECT COUNT(*) n FROM film_metadata_owner_command')[0].n,
 schema:sql(file,'SELECT version FROM schema_contract')[0].version,
});
const rejects=(file,text)=>{try{sql(file,text);}catch(error){return String(error.message);}return null;};

// ---- status: read-only, both directions decided, nothing sent ----
{
 const {file,db}=world();
 const before=snapshot(file),controlBefore=control(file);
 const out=await Op.execute('status',{binding:db});
 assert.equal(out.writes,false);assert.equal(out.writeState,'none');assert.equal(db.calls.batches,0,'status sent no batch');
 assert.equal(out.requireDecision,'ready');assert.equal(out.rollbackDecision,'already_off');
 assert.deepEqual(out.control,{id:1,mode:'hold',revision:4,gate:'off',gateRevision:1,updatedAt:AT,updatedBy:'fixture'});
 assert.equal(out.pinnedDefinitions,'24/24');assert.deepEqual(out.missingDefinitions,[]);assert.deepEqual(out.mismatchedDefinitions,[]);
 assert.deepEqual(out.appendOnly,{receipts:5,receiptsWithMeasurement:0,metadataHistoryRows:0,ownerCommandRows:0});
 assert.equal(out.observational.scopedOpenReceipts,3,'p1, p2 and f1 are scoped and unsettled; the film_sync_state receipt is outside the scope');
 assert.equal(out.schemaVersion,72);
 assert.deepEqual(snapshot(file),before);assert.deepEqual(control(file),controlBefore);
}

// ---- off -> require: one batch, both revisions raised, mode untouched, nothing else moves ----
{
 const {file,db}=world();
 const before=snapshot(file);
 const ctx=tracker();
 const out=await Op.execute('set-gate',{binding:db,ctx,params:{direction:'require',schemaVersion:72,mode:'hold',revision:4,gateRevision:1,operator:OP},clock:()=>'2026-12-10T09:00:00.000Z'});
 assert.equal(out.writeState,'committed');assert.deepEqual(ctx.states,['unknown','committed']);assert.equal(db.calls.batches,1,'exactly one batch, never a retry');
 assert.deepEqual(control(file),[{id:1,mode:'hold',revision:5,updated_at:'2026-12-10T09:00:00.000Z',updated_by:OP,measure_gate:'require',measure_gate_revision:2}]);
 assert.deepEqual(snapshot(file),before,'no receipt, revision, history, field or command row moved; the schema version is unchanged');
 assert.equal(out.after.control.gate,'require');assert.equal(out.before.control.gate,'off');assert.equal(out.request.at,'2026-12-10T09:00:00.000Z');assert.match(out.rowsWritten,/unavailable/);
 // replay of the same GO is refused with no batch (already require), as is a second flip with fresh pins
 const calls=db.calls.batches;
 for(const pins of [{mode:'hold',revision:4,gateRevision:1},{mode:'hold',revision:5,gateRevision:2}]){
  const error=await stop(Op.execute('set-gate',{binding:db,params:{direction:'require',schemaVersion:72,...pins,operator:OP}}),'already_require');
  assert.equal(error.exit,3);
 }
 assert.equal(db.calls.batches,calls,'a replay sends nothing');
 assert.equal(Op.decide(await Op.readState(db),'off',{schemaVersion:72,mode:'hold',revision:5,gateRevision:2}),'ready','the rollback direction is ready');
}

// ---- stale pins, missing/partial schema, duplicate control: refused before any batch ----
{
 const {file,db}=world();
 const before=control(file);
 for(const [pins,reason] of [
  [{mode:'enforce',revision:4,gateRevision:1},'stale_mode'],[{mode:'hold',revision:3,gateRevision:1},'stale_control_revision'],[{mode:'hold',revision:5,gateRevision:1},'stale_control_revision'],[{mode:'hold',revision:4,gateRevision:2},'stale_gate_revision'],
 ])await stop(Op.execute('set-gate',{binding:db,params:{direction:'require',schemaVersion:72,...pins,operator:OP}}),reason);
 await stop(Op.execute('set-gate',{binding:db,params:{direction:'off',schemaVersion:72,mode:'hold',revision:4,gateRevision:1,operator:OP}}),'already_off');
 assert.equal(db.calls.batches,0);assert.deepEqual(control(file),before);
}
{
 // schema below 72: the pre-0063 and the 0071 chains
 for(const [version,reason] of [[62,'schema_below_72'],[71,'schema_below_72']]){
  const file=migrated(version);const db=d1Standin(file);
  const state=await Op.readState(db);
  assert.equal(Op.decide(state,'require'),reason,'v'+version);
  await stop(Op.execute('set-gate',{binding:db,params:{direction:'require',schemaVersion:72,mode:'off',revision:1,gateRevision:1,operator:OP}}),reason);
  assert.equal(db.calls.batches,0);
 }
 // a PARTIAL schema: a dropped 0063 trigger, a dropped 0072 trigger
 for(const name of ['film_metadata_provenance_measure_gate','canonical_write_receipt_measure_witness','canonical_producer_outcome_provenance_immutable']){
  const {file,db}=world();sql(file,'DROP TRIGGER '+name);
  await stop(Op.execute('set-gate',{binding:db,params:{direction:'require',schemaVersion:72,mode:'hold',revision:4,gateRevision:1,operator:OP}}),'partial_schema');
  assert.equal(db.calls.batches,0,name);
 }
 // duplicate / missing / unreadable control state
 {
  const {file}=world();
  const db=d1Standin(file,{rewrite:text=>text.replace('SELECT COUNT(*) AS n FROM film_metadata_provenance_control','SELECT 2 AS n')});
  await stop(Op.execute('set-gate',{binding:db,params:{direction:'require',schemaVersion:72,mode:'hold',revision:4,gateRevision:1,operator:OP}}),'control_row_unexpected');
  const dup=d1Standin(file,{rewrite:text=>/^SELECT id, mode, revision, measure_gate/.test(text)?text+' UNION ALL '+text:text});
  await stop(Op.execute('set-gate',{binding:dup,params:{direction:'require',schemaVersion:72,mode:'hold',revision:4,gateRevision:1,operator:OP}}),'not_singleton');
  assert.equal(db.calls.batches+dup.calls.batches,0);
  const unreadable=d1Standin(file,{rewrite:text=>text.replace('SELECT COUNT(*) AS n FROM canonical_write_receipt WHERE measure_state IS NOT NULL','SELECT NULL AS n')});
  await stop(Op.execute('status',{binding:unreadable}),'unknown_state');
 }
}

// ---- a control change between the read and the statement: the compare-and-set matches no row, but the final state is NOT the before image, so the outcome is unproved: write_uncertain, never `none`, retry false ----
{
 const {file}=world();
 const db=d1Standin(file,{onBatch:async()=>{sql(file,"UPDATE film_metadata_provenance_control SET mode='enforce',revision=revision+1 WHERE id=1");}});
 const ctx=tracker();
 const error=await stop(Op.execute('set-gate',{binding:db,ctx,params:P('require','hold',4,1)}),'write_uncertain');
 assert.equal(error.details.retry,false);assert.equal(error.details.reason,'unexpected_transition');assert.deepEqual(ctx.states,['unknown','unknown']);
 assert.equal(error.details.request.operator,OP);assert.ok(error.details.before&&error.details.after,'before and after evidence is kept');
 assert.equal(control(file)[0].measure_gate,'off','the gate was not moved');
}
// an unclassified post-dispatch error with an unchanged readback is NEVER a proven zero effect
{
 const {file}=world();
 const real=d1Standin(file);
 const odd={...real,prepare:real.prepare,async batch(){throw new Error('socket hang up');}};
 const ctx=tracker();
 const error=await stop(Op.execute('set-gate',{binding:odd,ctx,params:P('require','hold',4,1)}),'write_uncertain');
 assert.equal(error.details.retry,false);assert.equal(error.details.reason,'write_error_unclassified');assert.deepEqual(ctx.states,['unknown','unknown']);
 const w=d1Standin(world().file);const wrapped={...w,prepare:w.prepare,async batch(){throw new D1Error('transport','boom');}};
 await stop(Op.execute('set-gate',{binding:wrapped,ctx:tracker(),params:P('require','hold',4,1)}),'write_uncertain');
}
// a rejected statement (the trigger refuses a non-consecutive gate revision via a tampered statement) is also read back and classified, never retried
{
 const {file}=world();
 const db=refusing(d1Standin(file,{rewrite:text=>text.replace('measure_gate_revision=measure_gate_revision+1','measure_gate_revision=measure_gate_revision+5')}));
 const ctx=tracker();
 const error=await stop(Op.execute('set-gate',{binding:db,ctx,params:{direction:'require',schemaVersion:72,mode:'hold',revision:4,gateRevision:1,operator:OP}}),'statement_failed');
 assert.equal(error.details.retry,false);assert.equal(db.calls.batches,1);assert.equal(control(file)[0].measure_gate,'off');
}
// a lost response (a D1 write_uncertain error) whose readback shows the exact expected state is a COMMITTED flip proven by the readback; with the state unchanged it is write_uncertain (the request may still land). Neither is retried.
{
 const {file}=world();
 const real=d1Standin(file);
 const lost={...real,prepare:real.prepare,async batch(statements){await real.batch(statements);throw new D1Error('write_uncertain','response lost');}};
 const out=await Op.execute('set-gate',{binding:lost,params:{direction:'require',schemaVersion:72,mode:'hold',revision:4,gateRevision:1,operator:OP}});
 assert.equal(out.writeState,'committed');assert.equal(control(file)[0].measure_gate,'require');
 const second=world();const real2=d1Standin(second.file);
 const none={...real2,prepare:real2.prepare,async batch(){throw new D1Error('write_uncertain','response lost');}};
 await stop(Op.execute('set-gate',{binding:none,params:{direction:'require',schemaVersion:72,mode:'hold',revision:4,gateRevision:1,operator:OP}}),'write_uncertain');
}
// an uncertain readback (the control moved, but not as the statement writes) is write_uncertain with retry false
{
 const {file}=world();
 const db=d1Standin(file,{onBatch:async()=>{sql(file,"UPDATE film_metadata_provenance_control SET measure_gate='require',measure_gate_revision=2,revision=5,updated_by='someone-else' WHERE id=1");}});
 const ctx=tracker();
 const error=await stop(Op.execute('set-gate',{binding:db,ctx,params:{direction:'require',schemaVersion:72,mode:'hold',revision:4,gateRevision:1,operator:OP}}),'write_uncertain');
 void error;assert.deepEqual(ctx.states.at(-1),'unknown');
}


// ---- P1.1: the pinned definitions are the approved ones, not just their names ----
{
 const reference=JSON.parse(fs.readFileSync('scripts/d1-migration-window-v71-reference.json','utf8'));
 const pinned={...reference.base,...reference.steps['72'].set};
 for(const [name,pin] of Object.entries(Op.PINNED_OBJECTS))assert.deepEqual(pinned[name],pin,'the pinned fingerprint of '+name+' equals the chain reference (base v71 + step 72)');
 // and equals the objects of a database built from the real chain, through the window operator's own normalization
 const {file}=world();
 const live=new Map(sql(file,'SELECT type,name,tbl_name,sql FROM sqlite_master').map(row=>[row.name,row]));
 for(const [name,pin] of Object.entries(Op.PINNED_OBJECTS))assert.deepEqual(objectFingerprint(live.get(name)),pin,name);
 assert.equal(Object.keys(Op.PINNED_OBJECTS).length,24);
 // a SAME-NAME trigger with a different definition (the gate counter no longer counting) is refused
 {
  const {file,db}=world();
  sql(file,'DROP TRIGGER film_metadata_provenance_measure_gate');
  sql(file,"CREATE TRIGGER film_metadata_provenance_measure_gate BEFORE UPDATE ON film_metadata_provenance_control WHEN NEW.measure_gate_revision < 0 BEGIN SELECT RAISE(ABORT, 'film_metadata_provenance_measure_gate'); END");
  const state=await Op.readState(db);assert.deepEqual(state.mismatched,['film_metadata_provenance_measure_gate']);
  const error=await stop(Op.execute('set-gate',{binding:db,params:P('require','hold',4,1)}),'schema_definition_mismatch');
  assert.deepEqual(error.details.state.mismatchedDefinitions,['film_metadata_provenance_measure_gate']);assert.equal(db.calls.batches,0);
 }
 // a same-name witness trigger weakened, and a predecessor control guard (0049) removed or replaced
 for(const [name,create] of [
  ['canonical_write_receipt_measure_witness',"CREATE TRIGGER canonical_write_receipt_measure_witness BEFORE UPDATE ON canonical_write_receipt BEGIN SELECT 1; END"],
  ['film_metadata_provenance_transition',"CREATE TRIGGER film_metadata_provenance_transition BEFORE UPDATE ON film_metadata_provenance_control WHEN NEW.id <> OLD.id BEGIN SELECT RAISE(ABORT, 'film_metadata_provenance_transition'); END"],
  ['canonical_write_receipt_no_delete',null],
  ['film_metadata_history_no_delete',"CREATE TRIGGER film_metadata_history_no_delete BEFORE DELETE ON film_metadata_history WHEN 0 BEGIN SELECT 1; END"],
  ['canonical_write_receipt_measure_run',"CREATE INDEX canonical_write_receipt_measure_run ON canonical_write_receipt (origin, measure_run_key)"],
 ]){
  const {file,db}=world();
  sql(file,(name.endsWith('_run')?'DROP INDEX ':'DROP TRIGGER ')+name);if(create)sql(file,create);
  const reason=create?'schema_definition_mismatch':'partial_schema';
  await stop(Op.execute('set-gate',{binding:db,params:P('require','hold',4,1)}),reason);assert.equal(db.calls.batches,0,name);
 }
 // a table of the wrong SHAPE (the gate column without its CHECK / default shape) is refused, as is a duplicated catalog row
 {
  const {file}=world();
  const wrong=d1Standin(file,{rewrite:text=>/FROM sqlite_master WHERE name IN/.test(text)?text.replace('SELECT type, name, tbl_name, sql FROM',"SELECT type, name, tbl_name, replace(sql, 'CHECK (measure_gate IN (''off'', ''require''))', '') AS sql FROM"):text});
  const state=await Op.readState(wrong);assert.ok(state.mismatched.includes('film_metadata_provenance_control'),JSON.stringify(state.mismatched));
  await stop(Op.execute('set-gate',{binding:wrong,params:P('require','hold',4,1)}),'schema_definition_mismatch');assert.equal(wrong.calls.batches,0);
  const twice=d1Standin(file,{rewrite:text=>/^SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name IN/.test(text)?text+' UNION ALL '+text:text});
  assert.ok((await Op.readState(twice)).mismatched.length>0,'a duplicated catalog row is a mismatch');
 }
 // FORWARD VERSION: a later version whose pinned objects are intact is accepted only with the exact version pinned; a later migration that changes a relevant object is refused until re-pinned
 {
  const {file,db}=world();
  sql(file,"UPDATE schema_contract SET version=73 WHERE id=1");
  assert.equal(Op.decide(await Op.readState(db),'require'),'ready','objects intact at a later version');
  await stop(Op.execute('set-gate',{binding:db,params:P('require','hold',4,1)}),'stale_schema_version');
  const out=await Op.execute('set-gate',{binding:db,params:P('require','hold',4,1,OP,73)});assert.equal(out.writeState,'committed');
  const other=world();sql(other.file,"UPDATE schema_contract SET version=73 WHERE id=1;ALTER TABLE film_metadata_provenance_control ADD COLUMN later_column TEXT");
  await stop(Op.execute('set-gate',{binding:other.db,params:P('require','hold',4,1,OP,73)}),'schema_definition_mismatch');
 }
 // DRIFT between preflight and statement: the version bind refuses the statement, the readback reports the unproved outcome (retry false)
 {
  const {file}=world();
  const db=d1Standin(file,{onBatch:async()=>{sql(file,"UPDATE schema_contract SET version=73 WHERE id=1");}});
  const error=await stop(Op.execute('set-gate',{binding:db,params:P('require','hold',4,1)}),'write_uncertain');
  assert.equal(error.details.retry,false);assert.equal(control(file)[0].measure_gate,'off','the version bind refused the statement');
 }
 // the statement's static write set: one UPDATE of the control row, nothing else
 const head=Op.FLIP_SQL.split(' WHERE ')[0];
 assert.equal((Op.FLIP_SQL.match(/\b(UPDATE|INSERT|DELETE|REPLACE|DROP|ALTER|CREATE)\b/gi)||[]).length,1);
 assert.deepEqual(head.match(/[a-z_]+=/g),['measure_gate=','measure_gate_revision=','revision=','updated_at=','updated_by=']);
}

// ---- P1.2: the outcome of the one statement is attributed to THIS operation, or it is unproved ----
{
 const fixed='2026-12-10T09:00:00.000Z';
 const run=(file,patch)=>{const ctx=tracker();const db=d1Standin(file,patch);return {ctx,db,run:()=>Op.execute('set-gate',{binding:db,ctx,params:P('require','hold',4,1),clock:()=>fixed})};};
 const uncertain=async(file,patch,reason)=>{const t=run(file,patch);const error=await stop(t.run(),'write_uncertain');assert.equal(error.details.reason,reason,JSON.stringify(error.details.reason));assert.equal(error.details.retry,false);assert.equal(error.details.request.operator,OP);assert.ok(error.details.before);assert.equal(t.db.calls.batches,1,'one attempt only');assert.equal(t.ctx.states.at(-1),'unknown');return error;};
 // wrapped lost response, state unchanged: unproved
 {
  const {file}=world();const real=d1Standin(file);
  const wrapped={...real,prepare:real.prepare,async batch(){throw new Error('proxy failed',{cause:new D1Error('write_uncertain','lost')});}};
  const error=await stop(Op.execute('set-gate',{binding:wrapped,params:P('require','hold',4,1)}),'write_uncertain');assert.equal(error.details.reason,'response_lost');
 }
 // wrapped lost response whose readback is EXACTLY this operation's transition (its timestamp and token): committed
 {
  const {file}=world();const real=d1Standin(file);
  const wrapped={...real,prepare:real.prepare,async batch(statements){await real.batch(statements);throw new Error('proxy failed',{cause:new D1Error('write_uncertain','lost')});}};
  const out=await Op.execute('set-gate',{binding:wrapped,params:P('require','hold',4,1),clock:()=>fixed});assert.equal(out.writeState,'committed');
 }
 // the same gate and revisions but ANOTHER operation's metadata (token / timestamp): not attributable
 {
  const {file}=world();
  await uncertain(file,{onBatch:async()=>{sql(file,"UPDATE film_metadata_provenance_control SET measure_gate='require',measure_gate_revision=2,revision=5,updated_by='someone-else',updated_at='"+fixed+"' WHERE id=1");}},'unexpected_transition');
  const second=world();
  await uncertain(second.file,{onBatch:async()=>{sql(second.file,"UPDATE film_metadata_provenance_control SET measure_gate='require',measure_gate_revision=2,revision=5,updated_by='"+OP+"',updated_at='2026-12-10T09:00:01.000Z' WHERE id=1");}},'unexpected_transition');
 }
 // unexpected revision movement: the transition happened with an extra revision (a concurrent bump landed with it)
 {
  const {file}=world();
  const db=d1Standin(file,{rewrite:text=>text});
  const real=db.batch.bind(db);db.batch=async statements=>{await real(statements);sql(file,'UPDATE film_metadata_provenance_control SET revision=revision+1 WHERE id=1');};
  const error=await stop(Op.execute('set-gate',{binding:db,params:P('require','hold',4,1),clock:()=>fixed}),'write_uncertain');assert.equal(error.details.reason,'unexpected_transition');
 }
 // missing and unreadable after-state
 {
  const {file}=world();let sent=false;
  const missing=d1Standin(file,{onBatch:async()=>{sent=true;},rewrite:text=>sent&&/SELECT COUNT\(\*\) AS n FROM film_metadata_provenance_control/.test(text)?'SELECT 0 AS n':text});
  const error=await stop(Op.execute('set-gate',{binding:missing,params:P('require','hold',4,1),clock:()=>fixed}),'write_uncertain');assert.equal(error.details.reason,'control_unreadable');
  assert.equal(error.details.after.control,null,'a missing control row is reported, never dereferenced');
 }
 {
  const {file}=world();let sent=false;
  await uncertain(file,{onBatch:async()=>{sent=true;},onQuery:async text=>{if(sent&&/FROM schema_contract/.test(text))throw new Error('D1_ERROR: unreadable');}},'readback_unreadable');
 }
 // the exact transition committed, but a pinned definition changed in the same window: the state is not trusted (unproved, never committed)
 {
  const {file}=world();
  const db=d1Standin(file);const real=db.batch.bind(db);
  db.batch=async statements=>{await real(statements);sql(file,'DROP TRIGGER film_metadata_history_no_delete');};
  const error=await stop(Op.execute('set-gate',{binding:db,params:P('require','hold',4,1),clock:()=>fixed}),'write_uncertain');
  assert.equal(error.details.reason,'control_unreadable');assert.deepEqual(error.details.after.missingDefinitions,['film_metadata_history_no_delete']);
 }
}

// ---- P1.3: append-only counts are asserted, mutable counts are only observed ----
{
 const {file}=world();
 sql(file,"INSERT INTO film_metadata_owner_release (film_id) VALUES ('film:tmdb:1')");
 const db=d1Standin(file,{onBatch:async()=>{sql(file,"DELETE FROM film_metadata_owner_release WHERE film_id='film:tmdb:1'");}});
 const out=await Op.execute('set-gate',{binding:db,params:P('require','hold',4,1)});
 assert.equal(out.writeState,'committed','a legitimate concurrent decrease of a mutable row count (an approved clear/merge/release) does not make the flip uncertain');
 assert.equal(out.before.observational.ownerReleaseRows,1);assert.equal(out.after.observational.ownerReleaseRows,0);
 // a lower APPEND-ONLY count (impossible under the pinned no_delete triggers) is still reported as unproved
 const second=world();let sent=false;
 const low=d1Standin(second.file,{onBatch:async()=>{sent=true;},rewrite:text=>sent&&/^SELECT COUNT\(\*\) AS n FROM canonical_write_receipt$/.test(text)?'SELECT 0 AS n':text});
 const error=await stop(Op.execute('set-gate',{binding:low,params:P('require','hold',4,1)}),'write_uncertain');assert.deepEqual(error.details.problems,['receipts_decreased']);
 // the append-only claims rest on pinned triggers: receipts and history/commands cannot be deleted or rewritten
 assert.match(rejects(second.file,"DELETE FROM canonical_write_receipt WHERE request_id='p1'")||'',/./);
}

// ---- the trigger semantics the gate rests on, on the flipped database ----
{
 const {file,db}=world();
 await Op.execute('set-gate',{binding:db,params:{direction:'require',schemaVersion:72,mode:'hold',revision:4,gateRevision:1,operator:OP}});
 const live=control(file)[0];
 // 1. in-flight old code: a scoped receipt's applied UPDATE without a measurement, in one batch with its film effect, is rejected WHOLE; the receipt stays pending and no effect commits
 const legacy="BEGIN;INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:1',1,'"+AT+"');UPDATE canonical_write_receipt SET state='applied',applied_revision=1,next_attempt_at=NULL,settled_at='"+AT+"',updated_at='"+AT+"' WHERE request_id='p1';COMMIT;";
 assert.match(rejects(file,legacy)||'',/canonical_receipt_measure_required/);
 assert.deepEqual(sql(file,"SELECT state,applied_revision,measure_state FROM canonical_write_receipt WHERE request_id='p1'"),[{state:'pending',applied_revision:null,measure_state:null}]);
 assert.equal(sql(file,"SELECT COUNT(*) n FROM canonical_revision WHERE id='film:tmdb:1'")[0].n,0,'no partial effect: the revision bump of the same batch did not commit');
 // 2. a compatible MEASURED batch (witness at the exact revision, live mode and control revision, a zero vector is valid) commits
 const zeros=COUNTER_COLUMNS.map(()=>0);
 const measured="BEGIN;INSERT INTO canonical_revision (kind,id,revision,updated_at,last_request_id,last_request_revision) VALUES ('film','film:tmdb:1',1,'"+AT+"','p1',1);UPDATE canonical_write_receipt SET state='applied',applied_revision=1,next_attempt_at=NULL,settled_at='"+AT+"',updated_at='"+AT+"',measure_state='measured',measure_mode='"+live.mode+"',measure_control_revision="+live.revision+","+COUNTER_COLUMNS.map((column,index)=>column+'='+zeros[index]).join(',')+" WHERE request_id='p1';COMMIT;";
 assert.equal(rejects(file,measured),null,'a measured receipt commits under require');
 assert.equal(sql(file,"SELECT measure_state FROM canonical_write_receipt WHERE request_id='p1'")[0].measure_state,'measured');
 // 3. the same batch planned under the OLD control revision is refused (the fence): a stale plan cannot commit across the flip
 const stale=measured.replace("'p1'","'p2'").replace("'p1'","'p2'").replace('film:tmdb:1','film:tmdb:8').replace('film:tmdb:1','film:tmdb:8').replace("measure_control_revision="+live.revision,"measure_control_revision="+(live.revision-1));
 assert.match(rejects(file,stale)||'',/canonical_receipt_measure_fence/);
 assert.equal(sql(file,"SELECT state FROM canonical_write_receipt WHERE request_id='p2'")[0].state,'pending');
 // 4. an unscoped writer (film_sync_state) is never blocked by the gate
 assert.equal(rejects(file,"UPDATE canonical_write_receipt SET state='applied',applied_revision=1,next_attempt_at=NULL,settled_at='"+AT+"',updated_at='"+AT+"' WHERE request_id='o1'"),null,'an unscoped receipt applies without a measurement under require');
 // 5. a historical settle of a failed scoped receipt (exact proof, no own effect, zero counters, no attribution) commits through its own classification
 sql(file,"UPDATE canonical_revision SET revision=1 WHERE id='film:tmdb:2'");
 const settle="UPDATE canonical_write_receipt SET state='applied',applied_revision=1,next_attempt_at=NULL,error_class=NULL,settled_at='"+AT+"',updated_at='"+AT+"',measure_state='settled',"+COUNTER_COLUMNS.map(column=>column+'=0').join(',')+" WHERE request_id='f1'";
 sql(file,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:4',1,'"+AT+"')");
 assert.equal(rejects(file,settle),null,'an exact settle commits under require');
 assert.equal(sql(file,"SELECT COUNT(*) n FROM canonical_write_receipt WHERE state='applied' AND measure_state IS NULL AND origin IN ('epg','catalog_enrichment','metadata_sync','dictionary') AND operation IN ('film_facts','film_metadata') AND request_id<>'a1'")[0].n,0);
}

// ---- the mode-off case: with the provenance mode `off` the writer's classification is unmeasured/mode_off, and it still commits under `require` (live mode and the post-flip control revision) ----
{
 const {file,db}=world(72,false);
 assert.deepEqual(control(file)[0].mode,'off');
 await Op.execute('set-gate',{binding:db,params:P('require','off',1,1)});
 const live=control(file)[0];assert.deepEqual([live.mode,live.revision,live.measure_gate,live.measure_gate_revision],['off',2,'require',2]);
 const unmeasured=(id,revision)=>"BEGIN;INSERT INTO canonical_revision (kind,id,revision,updated_at,last_request_id,last_request_revision) VALUES ('film','film:tmdb:1',1,'"+AT+"','p1',1);UPDATE canonical_write_receipt SET state='applied',applied_revision=1,next_attempt_at=NULL,settled_at='"+AT+"',updated_at='"+AT+"',measure_state='unmeasured',measure_reason='mode_off',measure_mode='off',measure_control_revision="+revision+" WHERE request_id='p1';COMMIT;";
 assert.match(rejects(file,unmeasured('p1',live.revision-1))||'',/canonical_receipt_measure_fence/,'a plan made under the pre-flip control revision cannot commit across the flip');
 assert.equal(rejects(file,unmeasured('p1',live.revision)),null,'unmeasured/mode_off commits under require with the live revision');
 assert.deepEqual(sql(file,"SELECT state,measure_state,measure_reason,measure_fills FROM canonical_write_receipt WHERE request_id='p1'"),[{state:'applied',measure_state:'unmeasured',measure_reason:'mode_off',measure_fills:null}],'counters stay NULL (unknown), never zero');
}

// ---- require -> off: the rollback proof; a legacy batch commits again, receipts written meanwhile keep their classification ----
{
 const {file,db}=world();
 await Op.execute('set-gate',{binding:db,params:{direction:'require',schemaVersion:72,mode:'hold',revision:4,gateRevision:1,operator:OP}});
 const mid=snapshot(file);
 const ctx=tracker();
 const out=await Op.execute('set-gate',{binding:db,ctx,params:{direction:'off',schemaVersion:72,mode:'hold',revision:5,gateRevision:2,operator:'air-729-d4-rollback'},clock:()=>'2026-12-10T10:00:00.000Z'});
 assert.equal(out.writeState,'committed');
 assert.deepEqual(control(file),[{id:1,mode:'hold',revision:6,updated_at:'2026-12-10T10:00:00.000Z',updated_by:'air-729-d4-rollback',measure_gate:'off',measure_gate_revision:3}]);
 assert.deepEqual(snapshot(file),mid,'the rollback rewrites no receipt either');
 const legacy="BEGIN;INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:1',1,'"+AT+"');UPDATE canonical_write_receipt SET state='applied',applied_revision=1,next_attempt_at=NULL,settled_at='"+AT+"',updated_at='"+AT+"' WHERE request_id='p1';COMMIT;";
 assert.equal(rejects(file,legacy),null,'with the gate off the old applied UPDATE commits again (unknown legacy coverage)');
 await stop(Op.execute('set-gate',{binding:db,params:{direction:'off',schemaVersion:72,mode:'hold',revision:6,gateRevision:3,operator:OP}}),'already_off');
}

// ---- the run wrapper: exit codes, evidence and the no-write report, with the injected binding (the production identity/bookmark path is the one proven for the 0063 operator) ----
{
 const {file,db}=world();
 const out=await Op.runMeasureGateProduction({argv:SET('require','hold',4,1),deps:{binding:db},clock:()=>'2026-12-10T09:00:00.000Z'});
 assert.equal(out.exit,0,JSON.stringify(out.result));assert.equal(out.result.writeState,'committed');assert.equal(out.result.evidence.request.direction,'require');
 const again=await Op.runMeasureGateProduction({argv:SET('require','hold',4,1),deps:{binding:db}});
 assert.equal(again.exit,3);assert.equal(again.result.reason,'already_require');assert.equal(again.result.writeState,'none');assert.equal(again.result.writes,false);
 const bad=await Op.runMeasureGateProduction({argv:A('--target','iptv','--set-gate','require'),deps:{binding:db}});
 assert.equal(bad.exit,2);assert.equal(control(file)[0].measure_gate,'require');
 const raced=world();
 const lost=await Op.runMeasureGateProduction({argv:SET('require','hold',4,1),deps:{binding:d1Standin(raced.file,{onBatch:async()=>{sql(raced.file,'UPDATE film_metadata_provenance_control SET revision=revision+1 WHERE id=1');}})}});
 assert.equal(lost.exit,3);assert.equal(lost.result.reason,'write_uncertain');assert.equal(lost.result.retry,false);assert.equal(lost.result.writes,null,'unproved: writes unknown, never claimed none');assert.equal(lost.result.details.reason,'unexpected_transition');assert.ok(lost.result.evidence.request.operator);
 // a proven zero effect (the rejected statement, state exactly the before image) is the only `not_applied`
 const zero=world();
 const rejected=await Op.runMeasureGateProduction({argv:SET('require','hold',4,1),deps:{binding:refusing(d1Standin(zero.file,{rewrite:text=>text.replace('measure_gate_revision=measure_gate_revision+1','measure_gate_revision=measure_gate_revision+5')}))}});
 assert.equal(rejected.result.reason,'statement_failed');assert.equal(rejected.result.writes,false);assert.equal(rejected.result.retry,false);
}
console.log('film-enrichment-d4-gate-flip ok');
