#!/usr/bin/env node
// AIR-720 (ADR 0240 decision 7): the measurement harness of the exceptional Events staging. DORMANT: importing it runs nothing.
//
// Both modes run the SAME code path: the real shared publisher, the real reader and the real reaper through `scripts/events-d1-http-env.mjs`, so every request, statement and bound value is counted
// from what is actually sent and the HARD BUDGET (requests, statements, bound values, request bytes, seconds) is enforced BEFORE each request, never after the work returned.
//
//   offline (default)   a fake Cloudflare endpoint over scratch SQLite (the real migrations plus the staged carrier). No network, no credentials. Accounting is `offline-sqlite`: sqlite rows only,
//                       index writes are NOT counted. This is the fixture a provider run must reproduce, not a provider measurement.
//   --provider          an ISOLATED SCRATCH D1 database through the real HTTP API. Accounting additionally carries the provider's own `meta.rows_read` / `meta.rows_written` (index writes included).
//                       Separately gated: it needs an owner-approved scratch database (provisioned by the owner with the real migration chain 0001-0074 (0074 is the numbered staging carrier migrations/0074_event_generation_staging.sql);
//                       this harness refuses a database that does not already hold both). It refuses the production database by uuid and name unconditionally and the production account unless --same-account-scratch repeats the exact scratch name, requires the scratch name to be confirmed on the
//                       command line, and requires every hard limit to be given explicitly.
//
//   node scripts/events-staging-measure.mjs [--refs 1001,5000,20000] [--fills 1,50,200,450]
//   node scripts/events-staging-measure.mjs --provider --confirm-scratch <database-name> --max-requests N --max-statements N --max-bound-values N --max-request-bytes N --max-seconds N [--refs ...]
//     provider also needs: --approved-account <id> --approved-database-id <uuid> --expect-schema <schema_contract version> (the approved identity and schema, repeated; a mismatch is a refusal)
//     environment (provider only): EVENTS_STAGING_SCRATCH_ACCOUNT_ID, EVENTS_STAGING_SCRATCH_API_TOKEN, EVENTS_STAGING_SCRATCH_DATABASE_ID, EVENTS_STAGING_SCRATCH_DATABASE_NAME
import fs from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createHttpD1Env,BudgetExceeded} from './events-d1-http-env.mjs';
import {PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME} from './discovery-production.mjs';
import * as Store from '../src/event-record-store.js';
import * as Reader from '../src/event-record-reader.js';
import {mapLegacyObject} from '../src/event-history-import.js';

const AT='2026-12-05T10:00:00.000Z';
const pad=(text,length)=>(text+'х'.repeat(length)).slice(0,length);
// A final report or CLI line never carries a raw error message. Only OWNED values are shown: a finite set of typed codes of our own modules, our own `Refusal` (a class, not a message shape) and the numeric budget message. Everything else is the fixed
// fallback `unclassified:<error class>` (class from a finite set). The raw message stays inside the process for the Store's own classification and is never serialized.
export class Refusal extends Error{constructor(message){super(message);this.name='Refusal';}}
const OWNED_CODES=new Set(['write_uncertain','event_record_unavailable','event_record_contended','event_record_incomplete','event_record_inconsistent','event_record_moved','event_record_not_read_back','event_record_schema_absent','event_record_schema_invalid','event_record_schema_unreadable','event_stage_in_progress','event_stage_schema_absent','event_stage_attempt_required','event_stage_budget_invalid','event_stage_not_required','event_authority_stale','event_identity_conflict','event_inline_bound_exceeded','event_witness_unmatched','event_invalid_details','event_invalid_id','event_invalid_occurred_at','event_invalid_phase','event_invalid_ref','event_invalid_source','event_invalid_type','event_invalid_witness']);
const ERROR_CLASSES=new Set(['Error','TypeError','RangeError','SyntaxError','ReferenceError']);
export const errorToken=error=>{const code=error?.code;if(typeof code==='string'&&OWNED_CODES.has(code))return code;const name=ERROR_CLASSES.has(error?.name)?error.name:'Error';return 'unclassified:'+name;};
// The one safe text boundary: a Refusal or BudgetExceeded message (both built by this module from fixed text and controlled numbers) or a fixed `<prefix>: <token>`.
export const safeMessage=(error,prefix)=>error instanceof BudgetExceeded||error instanceof Refusal?String(error.message):prefix+': '+errorToken(error);
const preflightReason=error=>safeMessage(error,'preflight failed');
// Producer-shaped: the legacy `watchlist` object the EPG producer freezes (`added` and `removed` films: id, title, year, tmdb, and for a removed film a confirmed rating) mapped by the SAME mapper the history import and
// the run-record visibility module use. The real run-record/outbox carrier belongs to the integration PR; the witness below is a checkpoint-shaped compare-and-set stand-in until it is linked.
class MeasurementStopped extends Error{constructor(at){super('measurement stopped at: '+at);this.name='MeasurementStopped';}}
export function producerEvent({added,removed,fills=0,id='run-measure-watchlist',titleLength=28}){
 const film=(prefix,i)=>({id:`${prefix}${i}`,title:pad(`Фильм ${prefix}${i}`,titleLength),year:1950+(i%75),tmdb:String(100000+i)});
 const addedFilms=Array.from({length:added},(_,i)=>film('a',i));
 const removedFilms=Array.from({length:removed},(_,i)=>({...film('r',i),...(i<fills?{rating:3+(i%3)*0.5,ratingObservedAt:'2026-12-05T12:00:00.000Z'}:{})}));
 // The mapper refuses an Event above the INLINE bound (that is the import path's rule), so a wide producer object is mapped in slices of the SAME legacy shape and the slices are joined with continuing ordinals.
 const SLICE=900,mappedRefs=[];
 let details=null;
 const mapSlice=(a,r,first)=>{
  const body={id,type:'watchlist',at:AT,total:added+removed,baseline:false,added:a,removed:r};
  const mapped=mapLegacyObject(Store.legacyKeyOf(id,AT),new TextEncoder().encode(JSON.stringify(body)));
  if(!mapped.ok)throw new Error('producer fixture is not mappable: '+JSON.stringify(mapped));
  if(first)details=mapped.event.details;
  return mapped.event.refs;
 };
 const roles={};
 const take=(list,isRemoved)=>{for(let at=0;at<list.length||at===0;at+=SLICE){
  const part=list.slice(at,at+SLICE);
  const refs=isRemoved?mapSlice([],part,details===null):mapSlice(part,[],details===null);
  for(const ref of refs){roles[ref.role]=roles[ref.role]??0;mappedRefs.push({...ref,ord:roles[ref.role]++});}
  if(!list.length)break;
 }};
 take(addedFilms,false);take(removedFilms,true);
 return {id,type:'watchlist',occurredAt:AT,details:details??{},refs:mappedRefs,sources:[]};
}
const witness=(env,id)=>({statement:env.DB.prepare("UPDATE measure_checkpoint SET state='delivered' WHERE id=? AND state='pending'").bind(id),changes:1,settled:{sql:"SELECT state='delivered' FROM measure_checkpoint WHERE id=?",binds:[id]}});

export async function runCases({env,stats,sizes,fillCounts,mode,hooks={},diagnostics=null}){
 const report=[];
 const snap=()=>({...stats});
 const diff=(a,b)=>({requests:b.requests-a.requests,statements:b.statements-a.statements,boundValues:b.boundValues-a.boundValues,requestBytes:b.requestBytes-a.requestBytes,providerRowsRead:b.providerRowsRead-a.providerRowsRead,providerRowsWritten:b.providerRowsWritten-a.providerRowsWritten});
 // `expectOwed`: the case INTENTIONALLY interrupts (a small budget); an owed result is then the expected outcome, anything else owed is an uncompleted measurement. A hard budget exhaustion or an uncertain write stops the
 // whole sequence (dependent cases never run on an unknown state) and the partial accounting is kept.
 let stoppedAt=null;
 // Sanitized phase tokens for the failed-dispatch diagnostic (fixed fixture facts only: phase, size, fill count; never ids or text).
 const at=context=>{if(diagnostics)diagnostics.begin(context);};
 const attribute=error=>diagnostics?diagnostics.attribute(error):{correlation:'none',dispatch:null};
 // Only a PROVEN dispatch is named `dispatch`; the last failed dispatch of the step otherwise is a `candidateDispatch` (never a cause).
 const attributed=error=>{const found=attribute(error);return {dispatch:found.correlation==='proven'?found.dispatch:null,...(found.correlation==='candidate'?{candidateDispatch:found.dispatch}:{}),dispatchCorrelation:found.correlation};};
 const run=async(label,work,{expectOwed=false,expect=null}={})=>{
  if(stoppedAt)throw new MeasurementStopped(stoppedAt);
  at({phase:'case',case:label});
  const before=snap(),start=process.hrtime.bigint();
  let value,stopped=null,uncertain=false,owed=false,uncertainError=null;
  try{value=await work();}
  catch(error){
   if(error instanceof BudgetExceeded)stopped={budget:error.what,limit:error.limit};
   else if(error?.code==='write_uncertain'){uncertain=true;uncertainError=error;}
   else if(error?.code==='event_stage_in_progress'){owed=true;value={owed:true,progress:error.progress,calls:error.calls};}
   else throw error;
  }
  // Expected outcomes are validated, not only the absence of exceptions: an intentional interruption that did not interrupt, or a case whose own predicate fails, is NOT a completed measurement.
  const unconfirmed=Boolean(value?.readbackUnconfirmed);
  const unmet=expectOwed?!owed:(owed||unconfirmed||(expect&&!stopped&&!uncertain&&!expect(value)));
  const complete=!stopped&&!uncertain&&!unmet;
  const entry={case:label,complete,...(owed&&expectOwed?{intentionalInterruption:true}:{}),seconds:Number((Number(process.hrtime.bigint()-start)/1e9).toFixed(3)),...diff(before,snap()),...(stopped?{stoppedByBudget:stopped}:{}),...(uncertain?{uncertainWrite:true,...attributed(uncertainError)}:{}),...(diagnostics?{acknowledged:diagnostics.snapshot()}:{}),...(unconfirmed?{committedUnconfirmed:true}:{}),...(unmet&&!stopped&&!uncertain&&!unconfirmed?{expectationUnmet:true}:{}),value};
  report.push(entry);
  if(!complete){stoppedAt=label;throw new MeasurementStopped(label);}
  return entry;
 };
 const result=()=>({mode,status:stoppedAt?'incomplete':'complete',...(stoppedAt?{stoppedAt}:{}),accounting:mode==='provider'?'provider (meta.rows_read / meta.rows_written include index writes)':'offline-sqlite (statements, bound values and bytes are exact; sqlite rows only, no index writes, no provider meta)', stats:{...stats},...(diagnostics?{diagnostics:diagnostics.summary()}:{}),report});
 try{
 at({phase:'setup',step:'checkpoint-table'});
 await env.DB.prepare("CREATE TABLE IF NOT EXISTS measure_checkpoint (id TEXT PRIMARY KEY, state TEXT NOT NULL)").run();
 for(const n of sizes){
  const removed=Math.max(...fillCounts,2),added=Math.max(n-removed,0);
  const base=id=>producerEvent({added,removed,id});
  const id=`run-${n}-watchlist`;
  at({phase:'setup',step:'checkpoint-row',refs:n});
  await env.DB.prepare("INSERT OR REPLACE INTO measure_checkpoint (id,state) VALUES (?,'pending')").bind(id).run();
  const pick=item=>({outcome:item.outcome,seq:item.seq,committed:item.committed??false,...(item.readbackUnconfirmed?{readbackUnconfirmed:true}:{})});
  const widthOf=Math.max(...fillCounts,2)+Math.max(n-Math.max(...fillCounts,2),0);
  await run(`${n} refs: interrupted by a small budget, then resumed (durable progress, no prefix replay)`,()=>Store.publishEvent(env,base(id),{stageBudget:8,witness:[witness(env,id)]}),{expectOwed:true});
  await run(`${n} refs: resumed and finalized with the checked checkpoint witness`,async()=>pick(await Store.publishEvent(env,base(id),{stageBudget:Number.MAX_SAFE_INTEGER,witness:[witness(env,id)]})),{expect:value=>value.outcome==='published'});
  await run(`${n} refs: visible replay (counter-based, no stored child read)`,async()=>pick(await Store.publishEvent(env,base(id),{stageBudget:Number.MAX_SAFE_INTEGER,witness:[witness(env,id)]})),{expect:value=>value.outcome==='replayed'});
  const feed=await run(`${n} refs: reader, first page`,async()=>{const page=await Reader.readEventFeed(env,{});const event=page.events.find(item=>item.id===id);return {refs:event.refs.length,more:Boolean(event.refsMore),rev:event.rev};},{expect:value=>value.refs>0});
  await run(`${n} refs: reader, every continuation page`,async()=>{
   let page=(await Reader.readEventFeed(env,{})).events.find(item=>item.id===id),total=page.refs.length,more=page.refsMore,pages=1;
   while(more){const next=await Reader.readEventRefs(env,{id,role:more.role,ord:more.ord,expectRev:page.rev});total+=next.refs.length;more=next.more;pages++;}
   return {total,pages};
  },{expect:value=>value.total===widthOf});
  for(const fills of fillCounts){
   const mid=`run-${n}-fill-${fills}-watchlist`;
   // A setup publication whose commit is not confirmed by its read-back is NOT a usable seed for the mutation measured next: the harness stops here with the typed committed-but-unconfirmed result, exactly as a measured case does.
   at({phase:'setup',step:'fill-seed',refs:n,fills});
   const seeded=await Store.publishEvent(env,producerEvent({added,removed,id:mid}),{stageBudget:Number.MAX_SAFE_INTEGER});
   if(seeded?.readbackUnconfirmed){stoppedAt=`setup seed ${mid}`;report.push({case:`setup seed ${mid} (outside a measured case)`,complete:false,committedUnconfirmed:true});throw new MeasurementStopped(stoppedAt);}
   await run(`${n} refs: ${fills} removed films rated in one atomic mutation (one revision)`,async()=>{
    const result=await Store.publishEvent(env,producerEvent({added,removed,fills,id:mid}),{stageBudget:Number.MAX_SAFE_INTEGER});
    return {outcome:result.outcome,rev:result.rev,...(result.readbackUnconfirmed?{readbackUnconfirmed:true}:{})};
   },{expect:value=>value.outcome==='mutated'});
  }
  void feed;
 }
 if(hooks.reaper){await hooks.reaper(run,at);}
 }catch(error){
  if(error instanceof MeasurementStopped)return result();
  // A hard exhaustion or an uncertain write outside a measured case (setup writes, reaper setup) keeps its typed reason and its STOP category; anything else is a harness failure. The report so far is kept.
  if(error instanceof BudgetExceeded||error?.code==='write_uncertain'){stoppedAt=stoppedAt??'setup';report.push({case:'setup (outside a measured case)',complete:false,...(error instanceof BudgetExceeded?{stoppedByBudget:{budget:error.what,limit:error.limit}}:{uncertainWrite:true,...attributed(error)})});return result();}
  stoppedAt=stoppedAt??'harness';
  // The shared Store normalizes an unrecognized provider error to `event_record_unavailable`; the HTTP boundary kept the sanitized record of the failed dispatch (numbers and allow-listed tokens only).
  // `measuredCasesComplete` and the phase tell whether the failure sat inside a measured case or outside one (setup) after completed cases. A dispatch the boundary did not record is stated, not guessed.
  report.push({case:'harness failure',complete:false,error:errorToken(error),measuredCasesComplete:report.filter(item=>item.complete).length,phase:diagnostics?.context?{...diagnostics.context}:null,...attributed(error)});
  return {...result(),status:'failed'};
 }
 return result();
}

export async function reaperCase(env,run,at=()=>{}){
 const ev={id:'run-abandoned-watchlist',type:'watchlist',occurredAt:AT,details:{outcome:'ok'},refs:Array.from({length:1100},(_,i)=>({role:'added',ord:i,sourceKind:'letterboxd',sourceRef:`ab-${i}`,title:`Фильм ${i}`,year:2000,tmdb:String(200000+i)})),sources:[]};
 at({phase:'setup',step:'reaper-seed'});
 try{await Store.publishEvent(env,ev,{stageBudget:6});}catch(error){if(error?.code!=='event_stage_in_progress')throw error;}
 return run('reaper: abandoned open set reaped in bounded steps',async()=>{let steps=0,last;do{last=await Store.reapAbandonedStage(env,{olderThan:'9999-01-01T00:00:00.000Z'});steps++;}while(!last.done&&steps<1000);return {steps,done:Boolean(last.done)};},{expect:value=>value.done===true});
}

// A numeric pin or limit must be given as an explicit positive integer string: a bare flag (boolean true) or anything else is a refusal, never a value.
const strictInt=value=>typeof value==='string'&&/^[1-9][0-9]*$/.test(value)&&Number.isSafeInteger(Number(value))?Number(value):null;
export function providerTarget(env,flags){
 const accountId=String(env.EVENTS_STAGING_SCRATCH_ACCOUNT_ID||'').trim(),databaseId=String(env.EVENTS_STAGING_SCRATCH_DATABASE_ID||'').trim(),name=String(env.EVENTS_STAGING_SCRATCH_DATABASE_NAME||'').trim(),apiToken=String(env.EVENTS_STAGING_SCRATCH_API_TOKEN||'').trim();
 if(!/^[0-9a-f]{32}$/.test(accountId)||!/^[0-9a-f-]{36}$/.test(databaseId)||!name||!apiToken)throw new Refusal('provider mode needs EVENTS_STAGING_SCRATCH_ACCOUNT_ID, _DATABASE_ID, _DATABASE_NAME and _API_TOKEN');
 if(databaseId===PRODUCTION_DATABASE_ID||name===PRODUCTION_DATABASE_NAME||!/scratch/i.test(name))throw new Refusal('refused: the target is production or its name does not say scratch');
 if(flags['confirm-scratch']!==name)throw new Refusal('refused: --confirm-scratch must repeat the scratch database name');
 // Owner decision (AIR-720, 13 Dec 2026): the cross-account default stays. The production ACCOUNT is accepted only with an explicit same-account opt-in that repeats the exact scratch name; the production database uuid and name above are refused unconditionally, opt-in or not.
 if(accountId===PRODUCTION_ACCOUNT_ID&&flags['same-account-scratch']!==name)throw new Refusal('refused: the target is in the production account; a same-account scratch needs --same-account-scratch repeating the exact scratch database name');
 // The identity is pinned TWICE and independently: the environment names the target, the command line repeats the identity the owner approved. A mismatch is a refusal, never a correction.
 if(String(flags['approved-account']||'')!==accountId||String(flags['approved-database-id']||'')!==databaseId)throw new Refusal('refused: --approved-account and --approved-database-id must repeat the exact approved scratch identity');
 const expectSchema=strictInt(flags['expect-schema']);
 if(expectSchema===null)throw new Refusal('refused: --expect-schema must name the approved schema_contract version');
 const budget={};
 for(const key of ['requests','statements','bound-values','request-bytes','seconds']){
  const value=strictInt(flags['max-'+key]);
  if(value===null)throw new Refusal('refused: --max-'+key+' must be given explicitly');
  budget[key.replace(/-(\w)/g,(_,c)=>c.toUpperCase())]=value;
 }
 return {accountId,databaseId,name,apiToken,budget,expectSchema};
}
// The scratch target is pinned by what it HOLDS, not by a name: the 0059 chain plus the staged carrier, the Events authority open on D1, and an EMPTY Events namespace (a repeated run would otherwise measure stale rows).
// The provider's own record of the database, read ONCE through the budgeted metadata call of the HTTP stand-in: the uuid and name the PROVIDER reports must equal the approved identity. A budget or deadline stop is typed (BudgetExceeded), any other failure is a refusal.
export async function requireProviderIdentity(target,metadata){
 let result;
 try{result=await metadata();}
 catch(error){if(error instanceof BudgetExceeded)throw error;throw new Refusal('refused: the provider metadata of the scratch database could not be read');}
 if(result.uuid!==target.databaseId||result.name!==target.name)throw new Refusal('refused: the provider reports a different database than the approved scratch identity');
 return {uuid:result.uuid,name:result.name};
}
// The supported scratch contract: the isolated fixture holds the Events authority open on d1 at generation 1 (the one-way d1 switch). Anything else is refused before any setup write.
const SCRATCH_AUTHORITY={mode:'d1',generation:1};
async function requireSchema(env,expectSchema){
 const contract=await env.DB.prepare("SELECT version FROM schema_contract WHERE id=1").first().catch(error=>{if(error instanceof BudgetExceeded||error?.code==='write_uncertain')throw error;return null;});
 if(!contract||Number(contract.version)!==expectSchema)throw new Refusal('refused: the scratch schema_contract version is not the approved '+expectSchema);
 if(!await Store.stagingSchemaInstalled(env))throw new Refusal('refused: the scratch database does not hold the 0059 chain plus the staged carrier');
 const marker=await env.DB.prepare("SELECT mode,generation FROM event_authority WHERE id=1").first().catch(error=>{if(error instanceof BudgetExceeded||error?.code==='write_uncertain')throw error;return null;});
 if(!marker||marker.mode!==SCRATCH_AUTHORITY.mode||typeof marker.generation!=='number'||marker.generation!==SCRATCH_AUTHORITY.generation)throw new Refusal('refused: the scratch database does not have the Events authority open on d1 at generation 1');
 const used=await env.DB.prepare("SELECT (SELECT count(*) FROM event_record) AS records,(SELECT count(*) FROM event_stage) AS stages").first();
 if(Number(used.records)!==0||Number(used.stages)!==0)throw new Refusal('refused: the scratch Events namespace is not empty (use a fresh database)');
}
export function parseFlags(args){const flags={};for(let i=0;i<args.length;i++){if(args[i].startsWith('--')){const key=args[i].slice(2);flags[key]=args[i+1]&&!args[i+1].startsWith('--')?args[++i]:true;}}return flags;}

export async function main(args,env=process.env,{fetchImpl=fetch,offlineFactory=null}={}){
 const flags=parseFlags(args);
 const sizes=String(flags.refs??'1001,5000,20000').split(',').map(Number).filter(n=>Number.isInteger(n)&&n>2);
 const fillCounts=String(flags.fills??'1,50,200,450').split(',').map(Number).filter(n=>Number.isInteger(n)&&n>0);
 if(flags.provider){
  const target=providerTarget(env,flags);
  const {env:db,stats,metadata,diagnostics}=createHttpD1Env({endpoint:'https://api.cloudflare.com/client/v4',accountId:target.accountId,apiToken:target.apiToken,databaseId:target.databaseId,fetchImpl,budget:target.budget});
  // Preflight keeps its captured diagnostics: every return carries the same sanitized summary and the dispatch (if any) the refusal is attributable to.
  const stopped=(status,stoppedAt,error)=>({mode:'provider',status,...(stoppedAt?{stoppedAt}:{}),reason:preflightReason(error),stats:{...stats},diagnostics:diagnostics.summary(),...(({dispatch,correlation})=>({dispatch:correlation==='proven'?dispatch:null,...(correlation==='candidate'?{candidateDispatch:dispatch}:{}),dispatchCorrelation:correlation}))(diagnostics.attribute(error)),phase:diagnostics.context?{...diagnostics.context}:null,report:[]});
  diagnostics.begin({phase:'preflight',step:'identity'});
  try{await requireProviderIdentity(target,metadata);}catch(error){return error instanceof BudgetExceeded?stopped('incomplete','preflight',error):stopped('refused',null,error);}
  diagnostics.begin({phase:'preflight',step:'schema'});
  try{await requireSchema(db,target.expectSchema);}catch(error){return error instanceof BudgetExceeded||error?.code==='write_uncertain'?stopped('incomplete','preflight',error):stopped('refused',null,error);}
  return runCases({env:db,stats,diagnostics,sizes,fillCounts,mode:'provider',hooks:{reaper:async(run,at)=>{await reaperCase(db,run,at);}}});
 }
 // offline: a fake endpoint over scratch SQLite, the same shim, the same hard budget (defaults generous but finite)
 const {fakeOfflineWorld}=offlineFactory?{fakeOfflineWorld:offlineFactory}:await import('./events-staging-offline-world.mjs');
 const world=await fakeOfflineWorld({budget:{requests:Number(flags['max-requests']??20000),statements:Number(flags['max-statements']??400000),boundValues:Number(flags['max-bound-values']??40000000),requestBytes:Number(flags['max-request-bytes']??2e9),seconds:Number(flags['max-seconds']??3000)}});
 return runCases({env:world.env,stats:world.stats,diagnostics:world.diagnostics,sizes,fillCounts,mode:'offline',hooks:{reaper:async(run,at)=>{await reaperCase(world.env,run,at);}}});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 main(process.argv.slice(2)).then(result=>{console.log(JSON.stringify(result,null,1));if(result.status==='incomplete')process.exit(2);if(result.status==='failed'||result.status==='refused')process.exit(1);},error=>{console.error(safeMessage(error,'measurement failed'));process.exit(error instanceof BudgetExceeded?2:1);});
}
void fs;void fileURLToPath;
