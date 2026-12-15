#!/usr/bin/env node
// AIR-903. The thin owner-gated operator for the Stage A catch-up and flip. DORMANT: nothing here runs unless an owner
// invokes one command with its own confirm word. A deploy, a Task and a flag never call it. It uses the same D1 adapter and
// production binding as the G2 import operator and adds no second transport. This delivery does not execute it.
//
//   --print-pins
//   --status --target iptv
//   --catch-up --target iptv --cutover <file> --at <ISO> --confirm catch-up --receipts <file>
//   --flip --target iptv --cutover <file> --at <ISO> --confirm flip --receipts <file>
// A lost batch answer stays outcome_unknown. The operator stops and does not retry. Readback of the intended rows then
// records applied_after_error, not_applied, or unknown. Before the flip, recovery is the pre-flip rollback floor.
// After a recorded flip, recovery is roll-forward only.
import fs from 'node:fs';
import {applyCatchUp,flipStageA,proveParity} from '../src/personal-baseline-stage-a-cutover.js';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget} from './published-epg-production.mjs';

const args=process.argv.slice(2);
const flag=name=>{const i=args.indexOf(name);return i>=0?args[i+1]:null;};
if(args.includes('--print-pins')||args.length===0){
 process.stdout.write(JSON.stringify({operator:'personal-stage-a-production',database:PRODUCTION_DATABASE_NAME,commands:['print-pins','status','catch-up','flip']})+'\n');
 process.exit(0);
}
if(flag('--target')!==PRODUCTION_DATABASE_NAME){console.error('target_refused');process.exit(2);}
const command=args.find(item=>item==='--status'||item==='--catch-up'||item==='--flip');
if(!command){console.error('usage');process.exit(2);}
const target=productionTarget(process.env);
const db=createPublishedBinding(createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID}));
if(command==='--status'){
 const stage=await db.prepare("SELECT stage,state,generation,flip_generation FROM personal_stage").all();
 process.stdout.write(JSON.stringify({stages:stage.results||[]})+'\n');
 process.exit(0);
}
const expected=command==='--catch-up'?'catch-up':'flip';
if(flag('--confirm')!==expected){console.error('confirm_required');process.exit(2);}
const cutover=JSON.parse(fs.readFileSync(flag('--cutover'),'utf8'));
if(cutover.plan?.synthetic===true){console.error('synthetic_refused');process.exit(3);}
const at=flag('--at');
const receipts=flag('--receipts');
if(!receipts){console.error('receipts_required');process.exit(2);}
let outcome;
try{
 outcome=command==='--catch-up'?await applyCatchUp(db,cutover,{at}):await flipStageA(db,cutover,{at});
}catch(error){
 const code=error?.code||'outcome_unknown';
 fs.appendFileSync(receipts,JSON.stringify({at,command,code})+'\n');
 if(code==='outcome_unknown'){
  let readback='unknown';
  try{
   if(command==='--flip'){
    const row=await db.prepare("SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'").first();
    readback=row&&row.state==='open'&&Number(row.generation)===Number(row.flip_generation)?'applied_after_error':'not_applied';
   }else{
    const parity=await proveParity(db,cutover);
    readback=parity.ok?'applied_after_error':'not_applied';
   }
  }catch{readback='unknown';}
  fs.appendFileSync(receipts,JSON.stringify({at,readback})+'\n');
 }
 process.exit(code==='outcome_unknown'?1:3);
}
fs.appendFileSync(receipts,JSON.stringify({at,command,outcome:outcome.outcome||'catch-up',written:outcome.written??null})+'\n');
