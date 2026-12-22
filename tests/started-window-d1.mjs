import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-720 S-started operator slice: the guarded hold/release of Started writes at d1 with an exact readback (src/started-window-d1.js) and its wiring in the switch operator. Real migrations on scratch sqlite behind the D1
// stand-in; no production binding. It also states what is NOT proven: a lost reply leaves authorship unproven because the row has no window identity.
import assert from 'node:assert/strict';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {readStartedAuthority,setStartedWrites} from '../src/started-window-d1.js';
import {operatorSha256,parseArgs} from '../scripts/events-authority-switch-production.mjs';

const world=(setup="UPDATE started_authority SET mode='d1',generation=1,writes='open' WHERE id=1")=>{const file=migrated();sql(file,setup);return {file,env:{DB:d1Standin(file)}};};
const row=file=>sql(file,'SELECT mode,generation,writes FROM started_authority WHERE id=1')[0];
const code=async fn=>{try{await fn();return null;}catch(error){return {code:error.code,detail:error.detail??null};}};

// 1. hold then release, each exactly once, with an exact readback
{
 const {file,env}=world();
 const held=await setStartedWrites(env,{action:'hold',generation:1});
 assert.deepEqual({...held},{action:'hold',applied:true,lostReply:false,authorship:'committed',mode:'d1',generation:1,writes:'held'});
 assert.equal(row(file).writes,'held');
 assert.equal((await code(()=>setStartedWrites(env,{action:'hold',generation:1}))).code,'started_state_mismatch','a second hold is refused before any write');
 const released=await setStartedWrites(env,{action:'release',generation:1});
 assert.equal(released.writes,'open');assert.equal(released.authorship,'committed');
 assert.equal((await code(()=>setStartedWrites(env,{action:'release',generation:1}))).code,'started_state_mismatch');
}
// 2. the marker must be exactly d1 at the expected generation; invalid input writes nothing
{
 const {file,env}=world("UPDATE started_authority SET mode='d1',generation=2,writes='open' WHERE id=1");
 assert.equal((await code(()=>setStartedWrites(env,{action:'hold',generation:1}))).code,'started_marker_mismatch');
 const r2=world('');assert.equal((await code(()=>setStartedWrites(r2.env,{action:'hold',generation:0}))).code,'started_marker_mismatch','an r2 marker is never held by this command');
 for(const bad of [{action:'x',generation:1},{action:'hold',generation:'1.5'},{action:'hold',generation:-1},{action:'hold'}])assert.ok((await code(()=>setStartedWrites(env,bad))).code.startsWith('started_invalid'));
 assert.equal(row(file).writes,'open');assert.equal(row(r2.file).writes,'open');
}
// 3. a lost reply after a committed batch is reconciled by the readback, with authorship UNPROVEN
{
 const {file,env}=world();
 const real=env.DB.batch.bind(env.DB);let lose=true;
 env.DB.batch=async list=>{const out=await real(list);if(lose){lose=false;throw new Error('lost reply');}return out;};
 const done=await setStartedWrites(env,{action:'hold',generation:1});
 assert.equal(done.applied,true);assert.equal(done.lostReply,true);assert.equal(done.authorship,'unproven');assert.equal(row(file).writes,'held');
}
// 4. an unconfirmed outcome is typed unavailable, never success; a refused precondition (generation moved between the read and the batch) is typed refused and writes nothing
{
 const {file,env}=world();
 const real=env.DB.batch.bind(env.DB);
 env.DB.batch=async()=>{throw new Error('d1 down');};
 const down=world();down.env.DB.batch=async()=>{throw new Error('d1 down');};
 assert.equal((await code(()=>setStartedWrites(down.env,{action:'hold',generation:1}))).code,'started_refused','D1 answers the readback with the unchanged state: the batch did not commit (typed refused)');
 env.DB.batch=async list=>{sql(file,"UPDATE started_authority SET generation=2 WHERE id=1");return real(list);};
 assert.equal((await code(()=>setStartedWrites(env,{action:'hold',generation:1}))).code,'started_refused');
 assert.deepEqual({...row(file)},{mode:'d1',generation:2,writes:'open'},'nothing was written');
 // the documented limit: another operator holds between the read and the batch -> the batch aborts, the state equals the target, authorship is unproven
 const other=world();const realOther=other.env.DB.batch.bind(other.env.DB);
 other.env.DB.batch=async list=>{sql(other.file,"UPDATE started_authority SET writes='held' WHERE id=1");return realOther(list);};
 const aba=await setStartedWrites(other.env,{action:'hold',generation:1});
 assert.equal(aba.authorship,'unproven');assert.equal(aba.lostReply,true);
}
// 5. the reader is typed
{
 const {env}=world();
 assert.deepEqual({...await readStartedAuthority(env)},{mode:'d1',generation:1,writes:'open'});
 const broken={DB:{prepare(){return {first:async()=>{throw new Error('x');}};}}};
 assert.equal((await code(()=>readStartedAuthority(broken))).code,'started_authority_unreadable');
}
// 6. the operator forms
{
 const SHA=operatorSha256(),base=word=>['--'+word,'--target','iptv','--confirm',word,'--operator-sha256',SHA,'--go','https://example.test/go'];
 for(const word of ['started-hold','started-release']){
  assert.equal(parseArgs([...base(word),'--expect-generation','1']).command,word);
  assert.throws(()=>parseArgs(base(word)),error=>error.reason==='expected_started_generation_required');
  assert.throws(()=>parseArgs([...base(word),'--expect-generation','x']),error=>error.reason==='expected_started_generation_required');
  assert.throws(()=>parseArgs([...base(word),'--expect-generation','1','--reason','r']),error=>error.reason==='usage');
  assert.throws(()=>parseArgs([...base(word).map(v=>v===word&&base(word).indexOf(v)>1?'wrong':v),'--expect-generation','1']),error=>error.reason==='confirm_required');
 }
 assert.throws(()=>parseArgs(['--status','--expect-generation','1']),error=>error.reason==='usage','the flag belongs to the Started commands only');
}
console.log('started window d1: guarded hold/release with exact readback; lost reply is applied-with-unproven-authorship; operator forms');
