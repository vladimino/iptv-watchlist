#!/usr/bin/env node
// Owner-only operator of migration 0058 (the inert Canonical Person schema, ADR 0236 card O1, AIR-760). DORMANT: merging it authorizes nothing. `--apply` is the single guarded schema-only production
// write of the owner's exact L3 GO (D1 schema v57 -> v58) and nothing else: no flag, Task, marker change, reconciliation, claim enforcement, activation or any other migration. Modeled on the verified
// 0036 and 0038 operators.
//
//   --status   (default) strictly read-only: pinned target identity, the SHA-256 and Git blob of the exact bytes of migrations/0058, schema_contract, the ten Person tables, nine indexes and 45 triggers
//              by exact name, the Film/Person authority marker, the four legacy Person table counts, the decision and its reason.
//   --apply    --target iptv --confirm apply --migration-sha256 <full SHA-256 from status>: ONE atomic D1 batch of the 68 statements migrationStatements() (the CASE-aware splitter of
//              scripts/published-epg-production.mjs) extracts from the unchanged file, then an independent readback. Never split, never retried: an unclear answer is `write_uncertain` and the operator
//              stops. The splitter of scripts/metadata-cache-production.mjs cuts a trigger body at its inner `;` and is NOT used.
//
// Rollback is forward-only (a new numbered migration with its own GO). It is NOT part of this operator.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter,D1Error} from './d1-backfill.mjs';
import {createPublishedBinding,migrationStatements,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {PERSON_OBJECTS} from '../src/canonical-person-store.js';
// The strict read transport of the identity writer operator: every read must be exactly ONE successful statement result carrying the rows array (a malformed HTTP 200 is an error, never an empty table) and a
// read that states a written row is refused. `exactBinding` calls `adapter.allStrict` on the UNDERLYING adapter because the write tracker drops the `exact` option.
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const MIGRATION_PATH=path.join(ROOT,'migrations/0058_canonical_person.sql');
// The migration pinned INDEPENDENTLY of the status/apply pin the caller passes: the exact bytes of migrations/0058 (Git blob b96e1cbf7b9975fe789f994f148cefe218c7a152 on PR #1254 c664afc, AIR-777 S1b: the revised unapplied 0058 of ADR 0242, 31325 bytes).
export const APPROVED_SHA256='1dbe29d39641d765b33138f206521cc2df761547eb9a6ddb088807d565a519c2';
export const APPROVED_GIT_BLOB='b96e1cbf7b9975fe789f994f148cefe218c7a152';
export const EXPECTED_STATEMENTS=68;
export const OBJECT_COUNTS=Object.freeze({tables:10,indexes:9,triggers:45});
export const DATA_TABLES=Object.freeze(PERSON_OBJECTS.tables.filter(name=>name!=='canonical_person_authority'&&name!=='canonical_person_cas'));
export const LEGACY_TABLES=Object.freeze(['person','person_external_id','person_alias','film_person_credit']);
const OPTIONS={'--target':'target','--confirm':'confirm','--migration-sha256':'migrationSha256'};
const sha256=value=>createHash('sha256').update(value).digest('hex');

export const migrationBytes=()=>fs.readFileSync(MIGRATION_PATH);
const gitBlob=bytes=>createHash('sha1').update(Buffer.concat([Buffer.from('blob '+bytes.length+'\0'),bytes])).digest('hex');
export const migrationSha256=(bytes=migrationBytes())=>sha256(bytes);
// Fails closed unless the bytes are exactly the approved file (both pins).
export const approved=(bytes=migrationBytes())=>sha256(bytes)===APPROVED_SHA256&&gitBlob(bytes)===APPROVED_GIT_BLOB;
// The statements of the REST batch: exactly those migrationStatements() extracts, each checked for its kind and position.
export function migrationSql(bytes=migrationBytes()){
 if(!approved(bytes))throw new OperatorStop('migration_not_approved',3);
 const statements=migrationStatements(bytes.toString('utf8'));
 const kind=pattern=>statements.filter(sql=>pattern.test(sql)).length;
 const shaped=statements.length===EXPECTED_STATEMENTS
  &&/^INSERT INTO schema_contract\b/i.test(statements[0]||'')
  &&/^UPDATE schema_contract\b[\s\S]*\bWHERE id = 1 AND version = 57$/i.test(statements[statements.length-1]||'')
  &&kind(/^CREATE TABLE\b/i)===OBJECT_COUNTS.tables&&kind(/^CREATE INDEX\b/i)===OBJECT_COUNTS.indexes&&kind(/^CREATE TRIGGER\b/i)===OBJECT_COUNTS.triggers
  &&kind(/^INSERT INTO canonical_person_authority\b/i)===1&&kind(/^INSERT INTO canonical_person_cas\b/i)===1
  &&kind(/^(INSERT INTO schema_contract|UPDATE schema_contract)\b/i)===2
  &&!statements.some(sql=>!/^CREATE TRIGGER\b/i.test(sql)&&/\b(COMMIT|DROP|ATTACH|DELETE|ALTER|PRAGMA)\b/i.test(sql));
 if(!shaped)throw new OperatorStop('migration_refused',3);
 return statements;
}

const rowsOf=async(binding,sql)=>{
 const rows=(await binding.prepare(sql).bind().all()).results;
 if(!Array.isArray(rows))throw new OperatorStop('unknown_state',3);
 return rows;
};
// A count, version or generation is validated BEFORE any coercion: null, undefined, a string or a negative number is an unreadable state, never zero (the zero-shadow proof depends on it).
const num=value=>{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw new OperatorStop('unknown_state',3);return value;};
// A singleton read: no row is null, two rows are an error, never "row 0".
const singleton=async(binding,sql)=>{const rows=await rowsOf(binding,sql);if(rows.length>1)throw new OperatorStop('not_singleton',3);return rows[0]??null;};
export async function readState(binding){
 try{
  const contract=(await rowsOf(binding,'SELECT id, version FROM schema_contract ORDER BY id, version')).map(row=>({id:num(row.id),version:num(row.version)}));
  const master=await rowsOf(binding,"SELECT type, name FROM sqlite_master WHERE type IN ('table','index','trigger')");
  const names=type=>new Set(master.filter(row=>row.type===type).map(row=>row.name));
  const tables=names('table'),indexes=names('index'),triggers=names('trigger');
  const one=sql=>singleton(binding,sql);
  const state={
   contract,schemaVersion:contract.length===1&&contract[0].id===1?contract[0].version:null,
   tables:PERSON_OBJECTS.tables.filter(name=>tables.has(name)).length,indexes:PERSON_OBJECTS.indexes.filter(name=>indexes.has(name)).length,triggers:PERSON_OBJECTS.triggers.filter(name=>triggers.has(name)).length,
   predecessor:tables.has('event_publication'),filmPersonMarker:null,personAuthority:null,fence:null,shadowRows:null,legacy:null,
  };
  if(tables.has('film_person_authority')){const row=await one('SELECT mode, cutover, generation FROM film_person_authority WHERE id=1');state.filmPersonMarker=row?{mode:row.mode,cutover:row.cutover??null,generation:num(row.generation)}:null;}
  if(tables.has('canonical_person_authority')){const row=await one('SELECT mode, generation FROM canonical_person_authority WHERE id=1');state.personAuthority=row?{mode:row.mode,generation:num(row.generation)}:null;}
  if(tables.has('canonical_person_cas'))state.fence=num((await one('SELECT COUNT(*) AS n FROM canonical_person_cas WHERE id=1'))?.n);
  if(DATA_TABLES.every(name=>tables.has(name)))state.shadowRows=num((await one('SELECT '+DATA_TABLES.map(name=>'(SELECT COUNT(*) FROM '+name+')').join(' + ')+' AS n'))?.n);
  if(LEGACY_TABLES.every(name=>tables.has(name))){
   const row=await one('SELECT '+LEGACY_TABLES.map(name=>'(SELECT COUNT(*) FROM '+name+') AS '+name).join(', '));
   state.legacy=Object.fromEntries(LEGACY_TABLES.map(name=>[name,num(row?.[name])]));
  }
  return state;
 }catch(error){
  if(error instanceof OperatorStop)throw error;
  throw new OperatorStop('unknown_state',3);
 }
}
const objectsFound=state=>state.tables+state.indexes+state.triggers;
const objectsTotal=OBJECT_COUNTS.tables+OBJECT_COUNTS.indexes+OBJECT_COUNTS.triggers;
export function applyDecision(state){
 if(state.schemaVersion===null)return 'schema_contract_unexpected';
 if(state.schemaVersion===58)return objectsFound(state)===objectsTotal?'already_applied':'partial_schema';
 if(state.schemaVersion!==57)return 'schema_unexpected';
 if(objectsFound(state)>0||state.personAuthority||state.fence!==null)return 'partial_schema';
 if(!state.predecessor)return 'predecessor_incomplete';
 if(!state.filmPersonMarker||state.filmPersonMarker.cutover!=='open')return 'film_person_marker_unexpected';
 if(!state.legacy)return 'state_unreadable';
 return 'apply';
}
export const view=state=>state?({schemaVersion:state.schemaVersion,schemaContractRows:state.contract.length,tables:state.tables+'/'+OBJECT_COUNTS.tables,indexes:state.indexes+'/'+OBJECT_COUNTS.indexes,triggers:state.triggers+'/'+OBJECT_COUNTS.triggers,predecessor0057:state.predecessor,filmPersonMarker:state.filmPersonMarker,personAuthority:state.personAuthority,fence:state.fence,shadowRows:state.shadowRows,legacy:state.legacy}):null;

// The readback of a committed apply: foreign keys. Problems are named, never the data.
export async function readShape(binding){
 const problems=[];
 if((await rowsOf(binding,'PRAGMA foreign_key_check')).length)problems.push('foreign_key_check');
 return {problems};
}

async function write(binding,statements,ctx){
 ctx.track('unknown');
 try{await binding.batch(statements);}
 catch(error){
  // The binding itself refused (limits): nothing was sent.
  if(error instanceof OperatorStop){ctx.track('none');throw error;}
  let after=null;try{after=await readState(binding);}catch{after=null;}
  // Only a PROVEN statement rejection with the state read back unchanged (still v57, no Person object) may end as "not applied". Everything else stays write_uncertain and is never retried.
  const clean=error instanceof D1Error&&error.kind==='statement'&&Boolean(after)&&after.schemaVersion===57&&objectsFound(after)===0&&!after.personAuthority;
  ctx.track(clean?'none':'unknown');
  throw new OperatorStop(clean?'statement_failed':'write_uncertain',3,{state:view(after)});
 }
}

export async function execute(command,{binding,ctx={track:()=>{}},params={},bytes=migrationBytes()}){
 const before=await readState(binding);
 const digest=migrationSha256(bytes);
 const decision=approved(bytes)?applyDecision(before):'migration_not_approved';
 if(command==='status')return {operation:'status',writes:false,writeState:'none',migrationSha256:digest,statements:approved(bytes)?migrationSql(bytes).length:null,approvedGitBlob:APPROVED_GIT_BLOB,approvedSha256Match:approved(bytes),decision,...view(before)};
 if(params.migrationSha256!==digest)throw new OperatorStop('migration_sha256_mismatch',3);
 if(decision!=='apply')throw new OperatorStop(decision,3);
 // The statements are sent as the PRE-RENDERED texts of the unchanged file, never through `bind()`: three CHECK constraints hold the GLOB wildcard `?` (`'person:?*'`), which `renderSql` would read as a missing parameter.
 await write(binding,migrationSql(bytes).map(text=>({text})),ctx);
 let after,shape;
 try{after=await readState(binding);shape=await readShape(binding);}
 catch{ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{reason:'readback_unreadable'});}
 const problems=[...shape.problems];
 if(after.schemaVersion!==58)problems.push('schema_version');
 if(after.tables!==OBJECT_COUNTS.tables||after.indexes!==OBJECT_COUNTS.indexes||after.triggers!==OBJECT_COUNTS.triggers)problems.push('objects');
 if(JSON.stringify(after.personAuthority)!==JSON.stringify({mode:'legacy',generation:0}))problems.push('person_authority');
 if(after.fence!==1)problems.push('fence');
 if(after.shadowRows!==0)problems.push('shadow_rows');
 if(JSON.stringify(after.legacy)!==JSON.stringify(before.legacy))problems.push('legacy_changed');
 if(JSON.stringify(after.filmPersonMarker)!==JSON.stringify(before.filmPersonMarker))problems.push('changed:filmPersonMarker');
 if(problems.length){ctx.track('unknown');throw new OperatorStop('write_uncertain',3,{reason:'readback_mismatch',problems,state:view(after)});}
 ctx.track('committed');
 return {operation:'apply',writes:true,writeState:'committed',migrationSha256:digest,statements:EXPECTED_STATEMENTS,before:view(before),after:view(after)};
}

export function parseArgs(argv){
 const args=argv.slice(2);
 const commands=args.filter(arg=>arg==='--status'||arg==='--apply');
 if(commands.length>1)throw new OperatorStop('usage',2);
 const parsed={};
 for(let index=0;index<args.length;index++){
  const arg=args[index];
  if(commands.includes(arg))continue;
  if(!OPTIONS[arg])throw new OperatorStop('usage',2);
  const next=args[index+1];
  if(next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)throw new OperatorStop('usage',2);
  parsed[OPTIONS[arg]]=next;index++;
 }
 const command=commands[0]?commands[0].slice(2):'status';
 if(parsed.target===undefined){
  if(command!=='status')throw new OperatorStop('target_required',2);
  return {report:{configured:false,writes:false,writeState:'none'}};
 }
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 if(command==='status'){if(parsed.confirm!==undefined||parsed.migrationSha256!==undefined)throw new OperatorStop('usage',2);return {command,params:{}};}
 if(parsed.confirm!=='apply')throw new OperatorStop('confirm',2);
 if(!/^[0-9a-f]{64}$/.test(parsed.migrationSha256||''))throw new OperatorStop('usage',2);
 return {command,params:{migrationSha256:parsed.migrationSha256}};
}

export async function runCanonicalPerson0058Production({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null}={}){
 const ctx={writeState:'none',bookmark:null,track(state){ctx.writeState=state;}};
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  let binding,target=null;
  if(deps)({binding}=deps);
  else{
   target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw new OperatorStop('account_mismatch',3);
   // retries:0 — no request of this operator is ever repeated automatically (a write never is anyway).
   const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:accountedFetch(fetchImpl),retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
   binding=exactBinding(createPublishedBinding(trackProductionWrites(adapter,{writeState:'none'})),adapter);
   if(parsed.command==='apply')ctx.bookmark=await readBookmark(target,fetchImpl);
  }
  const result=await execute(parsed.command,{binding,ctx,params:parsed.params});
  let after=null;
  if(parsed.command==='apply'&&target)try{after=await readBookmark(target,fetchImpl);}catch{after=null;}
  return {exit:0,result:{...result,...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(after?{bookmarkAfter:after}:{})}};
 }catch(error){
  const stop=normalize(error);
  const writeState=ctx.writeState==='committed'||ctx.writeState==='unknown'?ctx.writeState:'none';
  return {exit:stop.exit,result:{reason:stop.reason,writeState,writes:writeState==='committed'?true:writeState==='unknown'?null:false,...(writeState!=='none'?{retry:false}:{}),...(stop.details&&Object.keys(stop.details).length?{details:stop.details}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runCanonicalPerson0058Production();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
