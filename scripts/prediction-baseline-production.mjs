// AIR-890 (node P10 of ADR 0245): the operator of the observed material-input baseline. Offline, owner-gated, never imported by the Worker.
// Default invocation is inert. `--dry-run` issues SELECT statements only (a writing statement is refused locally) and saves a plan. `--apply` writes exactly the owners of that reviewed plan,
// bound by its digest, with one compare-and-set INSERT per owner: a moved pointer, a moved Film revision or Person authority, or an existing basis writes nothing. A replay writes nothing.
// It writes film_prediction_basis rows of role observed_baseline and nothing else.
//
// Already-proven staleness (ADR 0245 decision 7, case 1): film_metadata_history rows later than the owner's generated_at give the value the Film had at generation. Where that differs from the current
// value, the baseline records the EARLIER value for that fact, so the existing comparison sees `changed` and selection picks the Film up; the baseline is not moved forward over a known change.
// History exists for year, runtime, synopsis and genres only, and only when a stored value was replaced or cleared: an original-title or credits change, and a fact FILLED from blank after generation,
// leave no dated proof, so they are recorded as if present at generation and are not claimed. An owner without generatedAt has nothing proven (counted in the dry run).
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {synopsisLanguageOnly} from '../src/prediction-synopsis-change.js';
import {baselineInsertStatement} from '../src/film-prediction-baseline.js';
import {readModelInputs,persistedBasisOf,personMode} from '../src/prediction-model-input.js';
import {normalizeValue,valueDigest} from '../src/film-metadata-provenance.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {createHttpD1Env} from './events-d1-http-env.mjs';
import {readTarget} from './d1-adapter.mjs';

export const PLAN_VERSION=1;
export const PAGE_FILMS=50;
export const WRITE_BATCH=50;
export const HISTORY_FIELDS=Object.freeze(['year','runtime','synopsis','genres']);
const OWNERS_SQL=`SELECT p.film_id AS film_id,p.version_id AS version_id,v.generated_at AS version_at,p.current_fingerprint_generation_id AS generation_id,g.generated_at AS generation_at
 FROM film_prediction_pointer p
 LEFT JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id
 LEFT JOIN film_prediction_fingerprint_generation g ON g.film_id=p.film_id AND g.generation_event_id=p.current_fingerprint_generation_id
 WHERE p.state='present' AND p.film_id>? ORDER BY p.film_id LIMIT ?`;
const RECORDED_SQL='SELECT film_id,version_id,generation_event_id,role FROM film_prediction_basis WHERE film_id IN (SELECT value FROM json_each(?))';
const HISTORY_SQL="SELECT film_id,field,old_value_text,old_language,new_language,new_value_digest,at FROM film_metadata_history WHERE film_id IN (SELECT value FROM json_each(?)) AND field IN ('year','runtime','synopsis','genres') AND reason<>'merge_discarded' ORDER BY film_id,field,at,id";

// Why a compare-and-set insert wrote nothing, read back after the batch: the state AT THE READBACK, not at the insert.
const POINTER_SQL='SELECT film_id,state,version_id,current_fingerprint_generation_id FROM film_prediction_pointer WHERE film_id IN (SELECT value FROM json_each(?))';
const REVISION_SQL="SELECT id,revision FROM canonical_revision WHERE kind='film' AND id IN (SELECT value FROM json_each(?))";
const AUTHORITY_SQL='SELECT mode,generation FROM canonical_person_authority WHERE id=1';

const fail=(code,extra={})=>Object.assign(new Error(code),{code,...extra});
const rowsOf=async(db,sql,...binds)=>{const result=await db.prepare(sql).bind(...binds).all();if(!result||result.success===false||!Array.isArray(result.results))throw fail('read_incomplete');return result.results;};

// A handle that cannot write: the dry run is SELECT-only by construction, not by convention.
export function readOnlyEnv(env){
 const guard=sql=>{if(!/^\s*(select|with)\b/i.test(sql)||/\b(insert|update|delete|replace\s+into|drop|alter|create|attach|pragma)\b/i.test(sql))throw fail('write_refused_in_read_only_run');};
 return {DB:{prepare(sql){guard(sql);return env.DB.prepare(sql);},batch(){throw fail('write_refused_in_read_only_run');}}};
}

// The basis the Film had at `generatedAt`, where the history proves it differed. `rows` are the Film's history rows in (field, at) order. Pure.
export function basisAtGeneration(current,rows,generatedAt,synopsis=null){
 const basis={...current},changed=[];
 let languageOnly=false;
 if(!generatedAt)return {basis,changed,languageOnly};
 for(const field of HISTORY_FIELDS){
  if(current[field+'_state']!=='present'&&current[field+'_state']!=='missing')continue;
  const first=rows.find(row=>row.field===field&&row.at>generatedAt);
  if(!first)continue;
  let old=null;
  try{old=normalizeValue(field,first.old_value_text==null?null:JSON.parse(first.old_value_text));}catch{continue;} // an unreadable history value proves nothing
  const digest=old===null?null:valueDigest(old);
  if(digest===current[field+'_digest'])continue; // reverted, or a row that did not change the value
  // ADR 0245 Amendment 2: a language-only synopsis change is not material, so the baseline holds the current value
  if(field==='synopsis'&&digest!==null&&current[field+'_state']==='present'&&synopsisLanguageOnly(rows.filter(row=>row.field===field&&row.at>generatedAt),digest,synopsis)){languageOnly=true;continue;}
  basis[field+'_state']=old===null?'missing':'present';
  basis[field+'_digest']=digest;
  basis[field+'_digest_source']=old===null?null:'value';
  changed.push(field);
 }
 return {basis,changed,languageOnly};
}

export const planDigest=plan=>sha256Hex(canonicalJson({version:plan.version,personAuthority:plan.personAuthority,owners:plan.owners}));
const bump=(into,key,by=1)=>{into[key]=(into[key]||0)+by;};

export async function dryRun(env,{now=()=>new Date().toISOString(),filmLimit=Infinity,after='',onProgress=()=>{},read=readModelInputs,pageFilms=PAGE_FILMS}={}){
 const readEnv=readOnlyEnv(env),db=readEnv.DB;
 const [schema]=await rowsOf(db,'SELECT version FROM schema_contract WHERE id=1');
 if(!schema||Number(schema.version)<102)throw fail('schema_behind');
 const personAuthority=await personMode(db);
 const counts={films:0,owners:0,planned:0,plannedVersions:0,plannedGenerations:0,provenStaleOwners:0,provenStaleFilms:0,synopsisLanguageOnlyFilms:0,alreadyGenerated:0,alreadyBaseline:0,unproven:0,ownersWithoutGeneratedAt:0};
 const provenStaleByField={},unprovenReasons={},unknownFactsByField={},owners=[];
 let cursor=after;
 // Owners still without a basis, one group per Film. Films whose every present owner has one are never queued, so none of their model inputs is read.
 // Films are read in full batches rather than per owner page: the reader has a fixed per-call cost, and on a coverage re-run the pending Films are sparse.
 const queue=[];
 const readPending=async films=>{
  const wanted=films.map(group=>group[0].filmId);
  // history is read BEFORE the current facts: a replacement landing in between moves the Film revision the insert is bound to
  const history=new Map();
  for(const row of await rowsOf(db,HISTORY_SQL,JSON.stringify(wanted))){if(!history.has(row.film_id))history.set(row.film_id,[]);history.get(row.film_id).push(row);}
  const observedAt=now(),records=await read(readEnv,wanted);
  const stale=new Set(),languageFilms=new Set();
  for(const item of films.flat()){
   const record=records.get(item.filmId),current=persistedBasisOf(record);
   if(!current||!Number.isInteger(record.revision)){counts.unproven++;bump(unprovenReasons,record?.reason||'not_committable');continue;}
   const {basis,changed,languageOnly}=basisAtGeneration(current,history.get(item.filmId)||[],item.generatedAt,record.fields?.synopsis?.value??null);
   if(languageOnly)languageFilms.add(item.filmId);
   if(changed.length){counts.provenStaleOwners++;stale.add(item.filmId);for(const field of changed)bump(provenStaleByField,field);}
   // no generatedAt: history cannot be dated, so nothing is proven for this owner
   if(!item.generatedAt)counts.ownersWithoutGeneratedAt++;
   for(const [name,value] of Object.entries(basis))if(name.endsWith('_state')&&value==='unknown')bump(unknownFactsByField,name.slice(0,-6));
   owners.push({filmId:item.filmId,kind:item.kind,ownerId:item.ownerId,revision:record.revision,observedAt,basis,provenStale:changed});
   counts.planned++;counts[item.kind==='version'?'plannedVersions':'plannedGenerations']++;
  }
  counts.provenStaleFilms+=stale.size;counts.synopsisLanguageOnlyFilms+=languageFilms.size;
 };
 for(;;){
  const size=Math.min(pageFilms,filmLimit-counts.films);
  if(size<1)break;
  const page=await rowsOf(db,OWNERS_SQL,cursor,size);
  if(!page.length)break;
  cursor=page.at(-1).film_id;
  counts.films+=page.length;
  const ids=JSON.stringify(page.map(row=>row.film_id));
  const recorded=new Map();
  for(const row of await rowsOf(db,RECORDED_SQL,ids)){
   const key=row.film_id+'\0'+(row.version_id??'')+'\0'+(row.generation_event_id??'');
   if(recorded.get(key)!=='generated_with')recorded.set(key,row.role);
  }
  for(const row of page){
   const group=[];
   for(const [kind,ownerId,generatedAt] of [['version',row.version_id,row.version_at],['generation',row.generation_id,row.generation_at]]){
    if(!ownerId)continue;
    counts.owners++;
    const role=recorded.get(row.film_id+'\0'+(kind==='version'?ownerId:'')+'\0'+(kind==='generation'?ownerId:''));
    if(role){counts[role==='generated_with'?'alreadyGenerated':'alreadyBaseline']++;continue;}
    group.push({filmId:row.film_id,kind,ownerId,generatedAt});
   }
   if(group.length)queue.push(group);
  }
  while(queue.length>=PAGE_FILMS)await readPending(queue.splice(0,PAGE_FILMS));
  onProgress({films:counts.films,planned:counts.planned,unproven:counts.unproven,queuedFilms:queue.length});
  if(page.length<size)break;
 }
 if(queue.length){
  await readPending(queue.splice(0));
  onProgress({films:counts.films,planned:counts.planned,unproven:counts.unproven,queuedFilms:0});
 }
 const plan={version:PLAN_VERSION,personAuthority,owners};
 return {...plan,digest:planDigest(plan),counts,provenStaleByField,unprovenReasons,unknownFactsByField,lastFilmId:cursor};
}

// The reasons mirror the four guards of baselineInsertStatement, in this order when several hold.
async function refusalReasons(db,items,personAuthority){
 const ids=JSON.stringify([...new Set(items.map(item=>item.filmId))]);
 const recorded=await rowsOf(db,RECORDED_SQL,ids),pointers=new Map((await rowsOf(db,POINTER_SQL,ids)).map(row=>[row.film_id,row]));
 const revisions=new Map((await rowsOf(db,REVISION_SQL,ids)).map(row=>[row.id,Number(row.revision)]));
 const [authority]=await rowsOf(db,AUTHORITY_SQL);
 const authorityMoved=!authority||authority.mode!==personAuthority.mode||Number(authority.generation)!==Number(personAuthority.generation);
 return items.map(item=>{
  const version=item.kind==='version',pointer=pointers.get(item.filmId);
  if(recorded.some(row=>row.film_id===item.filmId&&(version?row.version_id:row.generation_event_id)===item.ownerId))return 'already_has_basis';
  if(pointer?.state!=='present'||(version?pointer.version_id:pointer.current_fingerprint_generation_id)!==item.ownerId)return 'pointer_moved';
  if((revisions.get(item.filmId)??0)!==item.revision)return 'film_revision_moved';
  if(authorityMoved)return 'person_authority_moved';
  return 'unexplained';
 });
}

export async function applyPlan(env,plan,{digest,now=()=>new Date().toISOString(),maxWrites=Infinity,onProgress=()=>{}}={}){
 if(plan?.version!==PLAN_VERSION||!Array.isArray(plan.owners)||!plan.personAuthority)throw fail('plan_invalid');
 if(typeof digest!=='string'||digest!==planDigest(plan))throw fail('plan_digest_mismatch');
 if(!(maxWrites===Infinity||(Number.isInteger(maxWrites)&&maxWrites>0)))throw fail('max_writes_invalid');
 const db=env.DB,result={attempted:0,written:0,notWritten:0,notWrittenByReason:{},remaining:plan.owners.length};
 const recordedAt=now();
 while(result.attempted<plan.owners.length&&result.written<maxWrites){
  const slice=plan.owners.slice(result.attempted,result.attempted+Math.min(WRITE_BATCH,maxWrites-result.written));
  const statements=slice.map(item=>{
   const [sql,binds]=baselineInsertStatement({filmId:item.filmId,[item.kind==='version'?'versionId':'generationEventId']:item.ownerId,basis:item.basis,observedAt:item.observedAt,recordedAt,revision:item.revision,personAuthority:plan.personAuthority});
   return db.prepare(sql).bind(...binds);
  });
  const answers=await db.batch(statements);
  if(!Array.isArray(answers)||answers.length!==slice.length)throw fail('write_unproven');
  const refused=[];
  for(const [at,answer] of answers.entries()){
   const changes=answer?.meta?.changes;
   if(!Number.isInteger(changes))throw fail('write_unproven');
   // meta.changes counts the inserted row; a guard that refused is zero
   if(changes>0)result.written++;else{result.notWritten++;refused.push(slice[at]);}
  }
  if(refused.length){
   // diagnostic only: the batch has already committed, so a failed readback is counted and never stops the apply
   const reasons=await refusalReasons(db,refused,plan.personAuthority).catch(()=>refused.map(()=>'reason_unread'));
   for(const reason of reasons)bump(result.notWrittenByReason,reason);
  }
  result.attempted+=slice.length;result.remaining=plan.owners.length-result.attempted;
  onProgress({...result,notWrittenByReason:{...result.notWrittenByReason}});
 }
 return result;
}

const BOOLEAN=['dry-run','apply'],VALUED=['target','confirm','plan','plan-digest','max-writes','film-limit','after'];
export function parseArgs(argv){
 const out={};
 for(let at=0;at<argv.length;at++){
  const name=argv[at].replace(/^--/,'');
  if(!argv[at].startsWith('--'))throw fail('unknown_argument');
  if(BOOLEAN.includes(name))out[name]=true;
  else if(VALUED.includes(name)&&argv[at+1]!==undefined)out[name]=argv[++at];
  else throw fail('unknown_argument');
 }
 return out;
}

export async function main(argv,{envFactory=productionEnv,stdout=process.stdout,stderr=process.stderr}={}){
 const args=parseArgs(argv);
 if(!args['dry-run']&&!args.apply){stdout.write(JSON.stringify({ok:true,inert:true,usage:'--dry-run --target iptv --plan <file> | --apply --target iptv --confirm baseline-write --plan <file> --plan-digest <sha256>'})+'\n');return 0;}
 if(args['dry-run']&&args.apply)throw fail('one_mode_only');
 if(args.target!=='iptv')throw fail('target_required');
 if(!args.plan)throw fail('plan_file_required');
 const onProgress=state=>stderr.write(JSON.stringify(state)+'\n');
 if(args.apply){
  if(args.confirm!=='baseline-write')throw fail('confirm_required');
  if(!args['plan-digest'])throw fail('plan_digest_required');
  const plan=JSON.parse(fs.readFileSync(args.plan,'utf8'));
  const handle=envFactory();
  const result=await applyPlan(handle.env,plan,{digest:args['plan-digest'],maxWrites:args['max-writes']===undefined?Infinity:Number(args['max-writes']),onProgress});
  stdout.write(JSON.stringify({ok:true,mode:'apply',planDigest:args['plan-digest'],...result,provider:handle.stats})+'\n');
  return 0;
 }
 const handle=envFactory();
 const plan=await dryRun(handle.env,{filmLimit:args['film-limit']===undefined?Infinity:Number(args['film-limit']),after:args.after||'',onProgress});
 fs.writeFileSync(args.plan,JSON.stringify(plan),{mode:0o600});
 const {owners,...summary}=plan;
 stdout.write(JSON.stringify({ok:true,mode:'dry-run',planFile:path.resolve(args.plan),...summary,provider:handle.stats})+'\n');
 return 0;
}

// Quantity budgets sized for the whole corpus; pacing stays under the Cloudflare REST API limit (1200 requests per five minutes, shared with other callers of the token).
function productionEnv(){
 const target=readTarget();
 return createHttpD1Env({endpoint:'https://api.cloudflare.com/client/v4',accountId:target.accountId,apiToken:target.apiToken,databaseId:target.databaseId,
  budget:{requests:300000,statements:400000,boundValues:5000000,requestBytes:512*1024*1024,seconds:Infinity},retries:4,minIntervalMs:260,rateLimitWaitsMs:[30000,60000,120000,300000]});
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 main(process.argv.slice(2)).then(code=>{process.exitCode=code;},error=>{process.stdout.write(JSON.stringify({ok:false,code:error.code||'failed',message:String(error.message).slice(0,200)})+'\n');process.exitCode=1;});
}
