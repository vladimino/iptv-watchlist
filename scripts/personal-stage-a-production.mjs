#!/usr/bin/env node
// AIR-903. The thin owner-gated operator for the Stage A catch-up and flip. DORMANT: nothing here runs unless an owner
// invokes one command with its own confirm word. A deploy, a Task and a flag never call it. It uses the same D1 adapter and
// production binding as the G2 import operator and adds no second transport. This delivery does not execute it.
//
//   --print-pins
//   --status --target iptv
//   --catch-up --target iptv --cutover <file> --at <ISO> --confirm catch-up --receipts <file>
//   --flip --target iptv --cutover <file> --at <ISO> --confirm flip --receipts <file>
//   a recovered-base cutover (plan.base.kind 'recovered') also needs --retained <private capture file> --capture-sha256 <externally recorded pin>; the JSON never carries the bytes.
// A lost batch answer stays outcome_unknown. The operator stops and does not retry. Readback of the intended rows then
// records applied_after_error, not_applied, or unknown. Before the flip, recovery is the pre-flip rollback floor.
// After a recorded flip, recovery is roll-forward only.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {applyCatchUp,assertBound,classifyAttempt,flipStageA} from '../src/personal-baseline-stage-a-cutover.js';
import {verifyPackage} from '../src/personal-baseline-import.js';
import {planPersonalBaseline,sectionDigest} from '../src/personal-baseline.js';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark} from './published-epg-production.mjs';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
const sha256=value=>createHash('sha256').update(value).digest('hex');
const importsOf=text=>[...text.matchAll(/from\s*['"](\.[^'"]+)['"]/g)].map(match=>match[1]);
// The closure is the pin of what runs. It FAILS CLOSED: a transitive closure that outgrows the bound is an error, never a silently truncated (and so partly unpinned) set.
export const CLOSURE_LIMIT=60;
export function executionClosure(root=ROOT,{limit=CLOSURE_LIMIT,entry='scripts/personal-stage-a-production.mjs'}={}){
 const seen=new Map();
 const visit=file=>{
  const relative=path.relative(root,file).split(path.sep).join('/');
  if(seen.has(relative))return;
  if(seen.size>=limit)throw new Error('closure_too_large');
  const bytes=fs.readFileSync(file);
  seen.set(relative,sha256(bytes));
  if(!file.endsWith('.mjs')&&!file.endsWith('.js'))return;
  for(const spec of importsOf(bytes.toString('utf8')))visit(path.resolve(path.dirname(file),spec));
 };
 visit(path.join(root,entry));
 return [...seen].sort(([a],[b])=>a<b?-1:1).map(([file,digest])=>file+' '+digest);
}
export function intentFromReceipt(text){
 const lines=String(text||'').split('\n').map(line=>line.trim()).filter(Boolean);
 for(let i=lines.length-1;i>=0;i--){
  try{const row=JSON.parse(lines[i]);if(row?.batch?.phase==='intent'&&Array.isArray(row.batch.items))return row.batch;}
  catch{return null;}
 }
 return null;
}
export function flipReadback({stage,ratings,expected}={}){
 const applied=stage&&stage.state==='open'&&Number(stage.generation)===Number(stage.flip_generation)&&Number(stage.generation)===Number(expected?.flipGeneration)&&Number(ratings?.generation)===Number(expected?.compatGeneration);
 if(applied)return 'applied_after_error';
 const pre=expected?.preimage||null;
 const samePre=!stage&&!pre||stage&&pre&&stage.state===pre.state&&Number(stage.generation)===Number(pre.generation)&&stage.flip_generation==null&&pre.flip_generation==null&&Number(ratings?.generation)===Number(expected?.compatBefore);
 if(expected?.provedNoncommit&&samePre)return 'not_applied';
 return 'unknown';
}
// `captureSha256` and `retainedBytes` come from the operator's own flags (an independent pin and a separate private file), never from the cutover JSON: for a recovered base the JSON
// is not allowed to carry the bytes, and whatever it carries under `recovered` is discarded. The same bytes then back every execution boundary, each of which re-verifies them.
export async function acceptCutover(cutover,{expectDigest,closureDigest,captureSha256,retainedBytes}={}){
 if(cutover?.plan?.synthetic===true)throw new Error('synthetic_refused');
 if(expectDigest!==cutover?.plan?.digest)throw new Error('digest_mismatch');
 if(closureDigest!==sha256(executionClosure().join('\n')))throw new Error('closure_mismatch');
 if(cutover.plan.base!==undefined){
  if(!(retainedBytes instanceof Uint8Array))throw new Error('retained_required');
  if(typeof captureSha256!=='string'||captureSha256!==cutover.plan.base.captureSha256)throw new Error('capture_pin_mismatch');
  if(cutover.basePlan||cutover.baselinePackage)throw new Error('base_variant_mixed');
  cutover.recovered={bytes:retainedBytes,captureSha256};
 }else{
  if(retainedBytes!==undefined||captureSha256!==undefined||cutover.recovered)throw new Error('base_variant_mixed');
  await verifyPackage(cutover.baselinePackage,cutover.basePlan);
  if(cutover.baselinePackage.packageDigest!==cutover.plan.packageDigest||cutover.baselinePackage.manifestDigest!==cutover.plan.manifestDigest)throw new Error('package_substituted');
 }
 if(!cutover.nextFreeze)throw new Error('freeze_required');
 if(await sectionDigest(cutover.nextFreeze.manifest)!==cutover.plan.freezeManifestDigest)throw new Error('freeze_substituted');
 const regenerated=await planPersonalBaseline(cutover.nextFreeze);
 if(regenerated.digest!==cutover.nextPlan.digest)throw new Error('plan_not_from_freeze');
 // The full digest, the base (original package or the retained bytes) and the delta are bound here, before any bookmark or database access.
 await assertBound(cutover);
 return true;
}
// The retained capture is a separate private regular file: not a symlink, no group/other permission bits, bounded size. Its bytes are never read from the cutover JSON.
export function readPrivate(file){
 const link=fs.lstatSync(file);
 if(!link.isFile()||link.isSymbolicLink()||(link.mode&0o077)!==0||link.size>64*1024*1024)throw new Error('retained_unreadable');
 return new Uint8Array(fs.readFileSync(file));
}
const invoked=process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url);
const args=process.argv.slice(2);
if(invoked){
const flag=name=>{const i=args.indexOf(name);return i>=0?args[i+1]:null;};
if(args.includes('--print-pins')||args.length===0){
 const closure=executionClosure();
 process.stdout.write(JSON.stringify({operator:'personal-stage-a-production',database:PRODUCTION_DATABASE_NAME,closure,closureDigest:sha256(closure.join('\n'))})+'\n');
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
let retainedBytes;
if(flag('--retained')!==null){
 try{retainedBytes=readPrivate(flag('--retained'));}
 catch{console.error('retained_unreadable');process.exit(2);}
}
try{await acceptCutover(cutover,{expectDigest:flag('--expect'),closureDigest:flag('--closure'),captureSha256:flag('--capture-sha256')??undefined,retainedBytes});}
catch(error){console.error(error?.code||error?.message||'cutover_refused');process.exit(3);}
const at=flag('--at');
const receipts=flag('--receipts');
if(!receipts){console.error('receipts_required');process.exit(2);}
let bookmarkBefore;
try{bookmarkBefore=await readBookmark(target,fetch);}
catch(error){console.error(error?.code||'bookmark_unavailable');process.exit(3);}
const preimage=await db.prepare("SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'").first();
const compatBefore=await db.prepare('SELECT generation FROM ratings_domain_authority WHERE id=1').first();
const expectedFlip={flipGeneration:preimage?Number(preimage.generation)+1:1,compatGeneration:Number(compatBefore?.generation)+1,compatBefore:Number(compatBefore?.generation),preimage:preimage||null,provedNoncommit:false};
const receiptFd=fs.openSync(receipts,'wx',0o600);
fs.writeSync(receiptFd,JSON.stringify({at,command,intent:true,bookmarkBefore,cutoverDigest:cutover.plan?.digest||null,expectedFlip})+'\n');
let outcome;
try{
 outcome=command==='--catch-up'?await applyCatchUp(db,cutover,{at,onBatch:batch=>{fs.writeSync(receiptFd,JSON.stringify({at,batch})+'\n');}}):await flipStageA(db,cutover,{at});
}catch(error){
 const code=error?.code||'outcome_unknown';
 let bookmarkAfter=null;
 try{bookmarkAfter=await readBookmark(target,fetch);}catch{bookmarkAfter=null;}
 fs.writeSync(receiptFd,JSON.stringify({at,command,code,bookmarkAfter,recovery_evidence_incomplete:bookmarkAfter==null})+'\n');
 if(code==='outcome_unknown'){
  let readback='unknown';
  try{
   if(command==='--flip'){
    const stage=await db.prepare("SELECT state,generation,flip_generation FROM personal_stage WHERE stage='A'").first();
    const ratings=await db.prepare('SELECT generation FROM ratings_domain_authority WHERE id=1').first();
    readback=flipReadback({stage,ratings,expected:expectedFlip});
   }else readback=await classifyAttempt(db,intentFromReceipt(fs.readFileSync(receipts,'utf8')));
  }catch{readback='unknown';}
  fs.writeSync(receiptFd,JSON.stringify({at,readback})+'\n');
 }
 process.exit(code==='outcome_unknown'?1:3);
}
 let bookmarkAfter=null,recovery=false;
try{bookmarkAfter=await readBookmark(target,fetch);}
catch{recovery=true;}
fs.writeSync(receiptFd,JSON.stringify({at,command,outcome:outcome.outcome||'catch-up',written:outcome.written??null,bookmarkBefore,bookmarkAfter,recovery_evidence_incomplete:recovery})+'\n');
fs.closeSync(receiptFd);
if(recovery)process.exit(3);
}
