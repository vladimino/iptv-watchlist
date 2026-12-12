#!/usr/bin/env node
// ADR 0255 / AIR-930: the OPERATOR contract of the `historical_inferred_v1` claims for the later H2 (dry run) and H3 (owner-gated apply) STAGES of AIR-930. DORMANT: merging H1 authorizes NOTHING. H1 never runs it on production; the H3 GO is a separate
// owner decision (not AIR-902's and not H1's). It calls no upstream and embeds no credential: the production binding is the existing strict, bounded, write-tracked D1 REST binding of scripts/letterboxd-claim-historical-production.mjs
// (`--binding production`, the owner's authorized session credentials per the iptv-credentials convention), or a module exporting `createEnv()` for an offline rehearsal.
//
// ONE IMMUTABLE MANIFEST, MANY BOUNDED INVOCATIONS (review P1.2). `build` (H2, read only) plans the whole sealed freeze, selects the `pass` items and writes ONE private manifest: the stable per-item key, the exact item pins (Film, basis, evidence
// key, source root, the two source-document etags and their record key, the Film revision and facts digest), the rule digest, the executable SHA, the authority pins and the freeze digest/cutoff. Its digest is what the owner approves. `execute` (H3)
// never re-selects: it re-verifies the manifest digest, the rule, the executable and the live authority pins, then walks the SAME manifest in order. For each item it first reads the EXACT state (this rule's claim with this evidence key, the accepted row
// in force, an applied receipt): `done` items are counted and never written again; an item that is not done is re-planned and must equal its approved pins exactly (any difference is `drift`, a STOP with zero writes for it) and is written through the
// one fenced unit. At most --limit (default and maximum 12) items are WRITTEN per invocation; the run is resumable under the original approval because completed items are recognized by their exact state, not by a plan that changed. STOP at the first
// drift, refusal or unknown outcome. The accounting always sums to the manifest total: done, written now, pending, unknown, drift. Aggregate output only (counts, digests); the per-item detail goes to the private `--detail-out` file (mode 0600).
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {HISTORICAL_RUN_CAP,applyHistoricalInferredClaim,normalizePin,pairKeyOf,planHistoricalInferredClaim,pinsOf,readExactItem,ruleDigest,sealFreeze} from '../src/historical-inferred-claim.js';
import {normTitle} from '../src/letterboxd-match.js';
import {readYearWitness} from '../src/historical-inferred-ledger.js';
import {readAuthority,database,many,one} from '../src/film-person-authority.js';
import {digestOf} from '../src/canonical-receipts.js';

const HEX64=/^[0-9a-f]{64}$/;
const SHA=/^[0-9a-f]{40}$/;
const tally=(list,key)=>{const out={};for(const item of list){const k=key(item);out[k]=(out[k]||0)+1;}return Object.fromEntries(Object.entries(out).sort());};
const AUTHORITY=['filmPersonGeneration','schemaVersion','ownerReviewGeneration','ownerReviewWrites'];
const authorityOk=value=>!!value&&typeof value==='object'&&AUTHORITY.every(name=>name==='ownerReviewWrites'?typeof value[name]==='string':Number.isInteger(value[name]));

// The COMPLETE candidate index over the catalog the Worker owns: every Film with that stored year, by normalized original title (one bounded read per distinct year, cached). Only a complete answer proves uniqueness.
export function catalogCandidates(env){
 const cache=new Map();
 return async({name,year})=>{
  if(!cache.has(year)){
   // the witness is read FIRST: a Film arriving afterwards makes the planner's fresh witness differ (fail closed)
   const witness=await readYearWitness(database(env),year);
   const rows=await many(database(env),"SELECT e.value AS tmdb,f.original_title AS title FROM film f JOIN film_metadata m ON m.film_id=f.id JOIN film_external_id e ON e.film_id=f.id AND e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0 WHERE m.year=?",[year]);
   cache.set(year,{witness,rows:rows.filter(row=>typeof row.title==='string'&&normTitle(row.title)).map(row=>({tmdb:String(row.tmdb),title:normTitle(row.title)}))});
  }
  const hit=cache.get(year);
  return {complete:true,witness:hit.witness,ids:hit.rows.filter(row=>row.title===name).map(row=>row.tmdb)};
 };
}


// The FULL authority pins read from the live stores (not echoed from the CLI): Film/Person generation, schema contract version, owner-review generation and writes.
export async function liveAuthorityPins(env){
 const db=database(env);
 const row=await one(db,"SELECT (SELECT generation FROM film_person_authority WHERE id=1) AS fp,(SELECT version FROM schema_contract WHERE id=1) AS sv,(SELECT generation FROM owner_review_authority WHERE id=1) AS og,(SELECT writes FROM owner_review_authority WHERE id=1) AS ow");
 return row?{filmPersonGeneration:Number(row.fp),schemaVersion:Number(row.sv),ownerReviewGeneration:Number(row.og),ownerReviewWrites:String(row.ow)}:null;
}
const samePinSet=(a,b)=>!!a&&!!b&&AUTHORITY.every(name=>a[name]===b[name]);

const itemKeyOf=(lid,tmdb)=>digestOf({v:1,lid,tmdb});
const manifestDigestOf=m=>digestOf({v:1,rule:m.rule,executable:m.executable,authority:m.authority,freezeDigest:m.freezeDigest,frozenAt:m.frozenAt,items:m.items.map(item=>({key:item.key,pins:item.pins}))});

// H2 (read only). -> {manifest (PRIVATE), aggregate}. The manifest holds ids and must stay outside GitHub; the aggregate holds counts and digests only.
export async function buildManifest(env,{freeze,pin,candidates,executable,actualExecutable,authority,excluded=[]}={}){
 if(!SHA.test(String(executable)))return {refused:'executable_invalid'};
 if(actualExecutable!==executable)return {refused:'executable_mismatch'};
 if(!authorityOk(authority))return {refused:'authority_pins_invalid'};
 const pinned=await normalizePin(pin,freeze);
 if(!pinned.ok)return {refused:pinned.reason};
 const live=await readAuthority(env);
 if(live.state!=='open'||!samePinSet(await liveAuthorityPins(env),authority))return {refused:'authority_pin_mismatch'};
 const plans=[],items=[],dispositions=[];
 for(const [,entry] of [...freeze.entries].sort((a,b)=>a[0]<b[0]?-1:1)){
  const plan=await planHistoricalInferredClaim(env,{pair:{letterboxd:entry.letterboxd,tmdb:entry.tmdb},freeze,pin,candidates});
  plans.push(plan);
  dispositions.push({key:await itemKeyOf(entry.letterboxd,entry.tmdb),verdict:plan.verdict,reason:plan.reason,already:!!plan.already,basis:plan.basis??null,selected:plan.verdict==='pass'&&!plan.already});
  if(plan.verdict==='pass'&&!plan.already)items.push({key:await itemKeyOf(entry.letterboxd,entry.tmdb),lid:entry.letterboxd,tmdb:entry.tmdb,pins:pinsOf(plan)});
 }
 // pairs the bundle extraction left out (failed attempt, conflicting marks): accounted per pair, never selected
 for(const item of excluded)dispositions.push({key:await itemKeyOf(item.letterboxd,item.tmdb),verdict:item.verdict,reason:'excluded:'+item.reason,already:false,basis:null,selected:false});
 items.sort((a,b)=>a.key<b.key?-1:1);
 const manifest={v:1,rule:await ruleDigest(),executable,authority,freezeDigest:pinned.pin.freezeDigest,frozenAt:pinned.pin.frozenAt,items};
 manifest.digest=await manifestDigestOf(manifest);
 // PRIVATE per-pair H2 dispositions, selected or not (outside the digest: the approval pins the selected items; the dispositions are the evidence of what was left out and why).
 manifest.dispositions=dispositions.sort((a,b)=>a.key<b.key?-1:1);
 return {manifest,aggregate:{state:'dry_run',writes:0,freezeCount:freeze.count,manifestDigest:manifest.digest,ruleDigest:manifest.rule,freezeDigest:manifest.freezeDigest,selected:items.length,already:plans.filter(p=>p.already).length,
  excluded:excluded.length,excludedReasons:tally(excluded,item=>item.reason),verdicts:tally(plans,p=>p.verdict),reasons:tally(plans,p=>p.reason),bases:tally(items,item=>item.pins.basis),runCap:HISTORICAL_RUN_CAP}};
}

const validManifest=async m=>!!m&&m.v===1&&HEX64.test(String(m.digest))&&Array.isArray(m.items)&&m.digest===await manifestDigestOf(m)&&m.items.every(item=>HEX64.test(item.key));
// H3. ONE bounded invocation over the SAME approved manifest. -> {state:'complete'|'partial'|'stopped'|'refused', total, done, writtenNow, pending, unknown, drift, stopped, remaining, detail}. `done` counts items whose exact state is verified (written by an
// earlier invocation or by this one); the accounting always sums to the total. `limit` bounds the items WRITTEN in this invocation only.
export async function executeManifest(env,{manifest,freeze,pin,candidates,expectedDigest,confirmGo=false,requestId=null,executable,limit=HISTORICAL_RUN_CAP,now,actualExecutable}={}){
 const refuse=reason=>({state:'refused',reason,writes:0});
 if(!confirmGo||typeof requestId!=='string'||!requestId.trim())return refuse('apply_gate_missing');
 if(!await validManifest(manifest))return refuse('manifest_invalid');
 if(expectedDigest!==manifest.digest)return refuse('manifest_pin_mismatch');
 if(manifest.rule!==await ruleDigest())return refuse('rule_pin_mismatch');
 if(executable!==manifest.executable||actualExecutable!==manifest.executable)return refuse('executable_mismatch');
 const pinned=await normalizePin(pin,freeze);
 if(!pinned.ok||pinned.pin.freezeDigest!==manifest.freezeDigest||pinned.pin.frozenAt!==manifest.frozenAt)return refuse('freeze_pin_mismatch');
 if(!Number.isInteger(limit)||limit<1||limit>HISTORICAL_RUN_CAP)return refuse('limit_invalid');
 const live=await readAuthority(env);
 if(live.state!=='open'||!samePinSet(await liveAuthorityPins(env),manifest.authority))return refuse('authority_pin_mismatch');
 const out={state:'partial',total:manifest.items.length,done:0,writtenNow:0,pending:0,unknown:0,drift:0,stopped:null};
 const detail=[];
 let stop=false,budget=limit;
 // The operation identity of one item is STABLE: derived from the approved manifest and the item, never from this invocation's request id, so an unresolved receipt is met again (and stops the run) instead of being bypassed by a new event.
 const eventOf=item=>'historical-inferred:'+manifest.digest.slice(0,24)+':'+item.key.slice(0,24);
 const read=async item=>{try{return await readExactItem(env,{lid:item.lid,tmdb:item.tmdb,filmId:item.pins.filmId,evidenceKey:item.pins.evidenceKey});}catch(error){return {done:false,unreadable:String(error?.code||'error')};}};
 for(const item of manifest.items){
  const key=item.key;
  // Every failure of ONE item becomes accounting (unknown / stopped), never an exception that discards the progress already counted.
  const exact=await read(item);
  if(exact.done){out.done++;detail.push({key,outcome:'done'});continue;}
  if(exact.unreadable){out.unknown++;out.stopped=out.stopped||{key,reason:exact.unreadable,state:'unknown'};stop=true;detail.push({key,outcome:'unknown',reason:exact.unreadable});continue;}
  if(stop||budget<=0){out.pending++;detail.push({key,outcome:'pending'});continue;}
  let result;
  try{
   result=await applyHistoricalInferredClaim(env,{event:eventOf(item),pair:{letterboxd:item.lid,tmdb:item.tmdb},freeze,pin,candidates,now,approvedPins:manifest.authority,expect:item.pins,noReplay:true});
  }catch(error){
   // A typed failure of this item (including an unsettled exact receipt, `receipt_prior_attempt`): UNKNOWN until read back; never retried under a new event.
   out.unknown++;out.stopped={key,reason:String(error?.code||'error'),state:'unknown'};stop=true;detail.push({key,outcome:'unknown',reason:out.stopped.reason});continue;
  }
  if(result.state==='written'){out.writtenNow++;budget--;detail.push({key,outcome:'written'});continue;}
  const reread=await read(item);
  if(reread.done){out.done++;detail.push({key,outcome:'done',recovered:true});continue;}
  if(result.state==='unknown'||result.state==='deferred'||reread.unreadable){out.unknown++;out.stopped={key,reason:result.reason||result.outcomeState||reread.unreadable||result.state,state:'unknown'};}
  else{out.drift++;out.stopped={key,reason:result.reason||'drift',state:'drift'};}
  stop=true;detail.push({key,outcome:out.stopped.state,reason:out.stopped.reason});
 }
 out.remaining=out.pending+out.unknown+out.drift;
 out.state=out.stopped?'stopped':(out.remaining===0?'complete':'partial');
 return {...out,detail};
}

async function main(argv){
 const args=new Map();
 for(let i=0;i<argv.length;i++){const a=argv[i];if(!a.startsWith('--'))continue;const next=argv[i+1];if(next&&!next.startsWith('--')){args.set(a,next);i++;}else args.set(a,true);}
 const need=name=>{if(!args.get(name))throw new Error('missing '+name);return args.get(name);};
 const readJson=name=>JSON.parse(fs.readFileSync(need(name),'utf8'));
 let env,close=()=>{},candidatesOf=catalogCandidates;
 if(args.get('--binding')==='production'){
  const {openProductionBinding}=await import('./letterboxd-claim-historical-production.mjs');
  const opened=await openProductionBinding(process.env,globalThis.fetch);
  env={DB:opened.binding};
 }else{
  const mod=await import(pathToFileURL(need('--env-module')).href);
  env=await mod.createEnv();if(mod.candidates)candidatesOf=()=>mod.candidates;
 }
 // The cohort is extracted from the ORIGINAL AIR-902 Personal baseline bundle (private file), verified against its section pins and the canonical manifest digest the owner-reviewed H2 pinned.
 const {freezeFromBundle}=await import('../src/historical-inferred-bundle.js');
 const sealed=await freezeFromBundle(readJson('--bundle'),{expectedManifestDigest:need('--expected-bundle-digest'),rawByRecord:args.get('--raw-by-record')?readJson('--raw-by-record'):null});
 if(!sealed.ok){console.log(JSON.stringify({state:'refused',reason:sealed.reason,section:sealed.section}));process.exit(2);}
 const pin=readJson('--pin'),candidates=candidatesOf(env);
 const mode=need('--mode');
 let result,detail=null;
 if(mode==='build'){
  const built=await buildManifest(env,{freeze:sealed.freeze,excluded:sealed.excluded,pin,candidates,executable:need('--executable'),actualExecutable:(await import('node:child_process')).execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),authority:readJson('--authority')});
  if(built.refused){console.log(JSON.stringify({state:'refused',reason:built.refused}));process.exit(2);}
  fs.writeFileSync(need('--manifest-out'),JSON.stringify(built.manifest,null,1),{mode:0o600});
  result=built.aggregate;
 }else if(mode==='execute'){
  const manifest=readJson('--manifest');
  const run=await executeManifest(env,{manifest,freeze:sealed.freeze,pin,candidates,expectedDigest:need('--expected-manifest-digest'),confirmGo:!!args.get('--confirm-go'),requestId:args.get('--request-id')||null,actualExecutable:(await import('node:child_process')).execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),executable:need('--executable'),limit:args.has('--limit')?Number(args.get('--limit')):HISTORICAL_RUN_CAP});
  ({detail,...result}=run);
 }else throw new Error('unknown --mode');
 if(detail&&args.get('--detail-out'))fs.writeFileSync(args.get('--detail-out'),JSON.stringify(detail,null,1),{mode:0o600});
 close();
 console.log(JSON.stringify(result,null,1));
 process.exit(['dry_run','complete'].includes(result.state)?0:2);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main(process.argv.slice(2)).catch(error=>{console.error('error:',error.code||error.message);process.exit(1);});
