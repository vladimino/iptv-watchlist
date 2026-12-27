// AIR-1117, ADR 0296 decisions 1 to 4: the platform's check of the Russian names of important programme People. One bounded pass of the Person lane, run by the Person executor.
// INERT unless the owner sets `PERSON_NAME_CHECK=on`: nothing is read and no model is called. Without the storage table of the check it is inert too.
// A pass makes at most ONE model request. It writes verdicts only (`person_name_check`), never a name and never an owner decision.
// Queue, computed on read: an important Person whose current name is not the owner's and has no finished row for exactly that name.
import {notRemoved} from './film-removal-sql.js';
import {database,many,one} from './film-person-authority.js';
import {controlGuard,personLeaseGuard} from './catalog-enrichment-plan.js';
import {nameFactOf,preferredName} from './domain/canonical-person-read-model.js';
import {declaredLanguage} from './localization-resolution.js';
import {retryAt} from './person-enrichment-plan.js';
import {runBatch,requestFor,MAX_BATCH} from './person-enrichment-ai.js';
import {NAME_CHECK_VERSION,FIRST_VOICE,SECOND_VOICE,THIRD_VOICE,OMITTED_CAP,BROKEN_CAP,inputName,voicesOf,nextVoice,decideVerdict} from './domain/person-name-check.js';

export const STATE_PROJECTION='person_name_check';
export const LEAD_ACTORS=3;
// at most 20 requests a minute per model
export const CALL_INTERVAL_MS=3000;
// after a whole look that found nothing to do, the queue is not computed again for this long
export const REST_MS=10*60e3;
// a Person whose answers failed this often is asked alone, so that the broken-response cap can be reached
export const ALONE_AFTER=2;
export const nameCheckOn=env=>env?.PERSON_NAME_CHECK==='on';
const CHUNK=500;

const PROGRAMME_FILMS="SELECT DISTINCT film_id FROM published_epg_member WHERE programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open' AND programme_run_id IS NOT NULL) AND kind IN ('programme','watchlist') AND "+notRemoved('published_epg_member.film_id');
// ADR 0296 decision 1: every director of a programme Film, and its first LEAD_ACTORS distinct billed actors
export const IMPORTANT_SQL=`WITH films AS (${PROGRAMME_FILMS}),
 billed AS (SELECT c.person_id,ROW_NUMBER() OVER (PARTITION BY c.film_id ORDER BY MIN(c.source_ordinal),c.person_id) AS place FROM films f CROSS JOIN film_person_credit_record c ON c.film_id=f.film_id AND c.role='actor' GROUP BY c.film_id,c.person_id)
 SELECT person_id FROM billed WHERE place<=? UNION SELECT c.person_id FROM films f CROSS JOIN film_person_credit_record c ON c.film_id=f.film_id AND c.role='director' ORDER BY person_id`;
const DIMENSION_SQL="SELECT r.person_id AS holder,d.person_id AS record_id,d.status,d.source,d.authority,d.value,d.provenance_json,d.updated_at AS observed_at FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value CROSS JOIN person_dimension d ON d.person_id=r.record_id AND d.dimension='localization'";
const SOURCE_SQL="SELECT r.person_id AS holder,s.person_id AS record_id,s.source,s.value,s.source_version,s.provenance_json,s.observed_at,CASE WHEN json_valid(s.provenance_json) AND json_type(s.provenance_json,'$.scope')='array' AND EXISTS (SELECT 1 FROM json_each(s.provenance_json,'$.scope') k WHERE k.value NOT IN (SELECT m.record_id FROM person_record m WHERE m.person_id=r.person_id)) THEN 1 ELSE 0 END AS scope_spans FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value CROSS JOIN person_localization_source s ON s.person_id=r.record_id";
const ALIAS_SQL="SELECT r.person_id AS holder,a.record_id,a.value,a.type FROM json_each(?) j CROSS JOIN person_record r ON r.person_id=j.value CROSS JOIN person_record_alias a ON a.record_id=r.record_id AND a.kind='name'";
const ROWS_SQL='SELECT * FROM person_name_check WHERE person_id IN (SELECT value FROM json_each(?))';
const COLUMNS=['person_id','checked_name','input_name','prompt_version','verdict','proposal','model','first_done','first_proposal','first_omitted','first_broken','second_omitted','second_broken','failures','retry_at','updated_at'];

const absent=error=>/no such table: (main\.)?person_name_check/i.test(String(error?.cause?.message||error?.message||error));
const chunks=list=>Array.from({length:Math.ceil(list.length/CHUNK)},(_,i)=>list.slice(i*CHUNK,(i+1)*CHUNK));
async function manyOf(handle,sql,ids){
 const out=[];
 for(const chunk of chunks(ids))out.push(...await many(handle,sql,[JSON.stringify(chunk)]));
 return out;
}
const grouped=(rows,into=new Map())=>{for(const row of rows){if(!into.has(row.holder))into.set(row.holder,[]);into.get(row.holder).push(row);}return into;};

// The displayed name of each Person that is not the owner's, with the model that wrote it. A Person without a name is not checked.
async function currentNames(handle,ids){
 const facts=grouped((await manyOf(handle,DIMENSION_SQL,ids)).map(row=>({holder:row.holder,fact:nameFactOf({...row,origin:'dimension'},declaredLanguage)})));
 grouped((await manyOf(handle,SOURCE_SQL,ids)).map(row=>({holder:row.holder,fact:nameFactOf({...row,origin:'source'},declaredLanguage)})),facts);
 const out=new Map();
 for(const [id,list] of facts){
  const name=preferredName(list.map(item=>item.fact));
  if(name.value===null||name.tier==='owner')continue;
  out.set(id,{name:name.value,writer:name.tier==='ai'?name.evidence?.model??null:null});
 }
 return out;
}
const blank=(personId,checkedName,input,now)=>({person_id:personId,checked_name:checkedName,input_name:input,prompt_version:NAME_CHECK_VERSION,verdict:null,proposal:null,model:null,first_done:0,first_proposal:null,first_omitted:0,first_broken:0,second_omitted:0,second_broken:0,failures:0,retry_at:null,updated_at:now});
const firstOf=row=>row.first_done?{proposal:row.first_proposal}:null;
// An unfinished row holds in `model` the opening voice its first_* columns belong to. When the writer of the unchanged name now calls for another one, the row starts again: an answer is never read as another model's.
const sameOpening=(row,writer)=>(row.model??(row.first_done?FIRST_VOICE:voicesOf(writer)[0]))===voicesOf(writer)[0];

// -> {inputless: rows to store without a model, waiting: {model: [{row,writer}]}, found: how many People still need the check}
async function queue(handle,{now}){
 const ids=(await many(handle,IMPORTANT_SQL,[LEAD_ACTORS])).map(row=>row.person_id);
 const stored=new Map((await manyOf(handle,ROWS_SQL,ids)).map(row=>[row.person_id,row]));
 const names=await currentNames(handle,ids);
 const open=[],fresh=[];
 let pending=0;
 for(const id of ids){
  const current=names.get(id);
  if(!current)continue;
  const row=stored.get(id);
  if(row&&row.checked_name===current.name&&row.verdict!==null)continue;
  pending++;
  if(row&&row.checked_name===current.name&&row.prompt_version===NAME_CHECK_VERSION&&sameOpening(row,current.writer)){
   if(!row.retry_at||row.retry_at<=now)open.push({row,writer:current.writer});
  }else fresh.push({id,...current});
 }
 const inputless=[];
 const aliases=grouped(await manyOf(handle,ALIAS_SQL,fresh.map(item=>item.id)));
 for(const item of fresh){
  const input=inputName((aliases.get(item.id)||[]).map(row=>({value:row.value,type:row.type,recordId:row.record_id})));
  const row=blank(item.id,item.name,input,now);
  if(input===null)inputless.push({...row,verdict:'doubt'});
  else open.push({row,writer:item.writer});
 }
 const waiting={};
 for(const entry of open){
  const model=nextVoice({current:entry.row.checked_name,writer:entry.writer,first:firstOf(entry.row)});
  // a row left open although nothing is to be asked (the writer of its name changed) is settled from what it holds
  if(model===null)inputless.push({...entry.row,...decideVerdict({current:entry.row.checked_name,writer:entry.writer,answers:[{model:voicesOf(entry.writer)[0],answer:entry.row.first_proposal}]}),updated_at:now});
  else(waiting[model]||=[]).push(entry);
 }
 return {inputless,waiting,found:pending};
}

const guards=({generation,leaseId,now})=>{
 const control=controlGuard(generation),lease=personLeaseGuard(leaseId,now);
 return {sql:`${control.sql} AND ${lease.sql} AND EXISTS (SELECT 1 FROM catalog_enrichment_scope WHERE scope='person' AND activated=1 AND enabled=1)`,params:[...control.params,...lease.params]};
};
async function writeRows(handle,rows,context){
 if(!rows.length)return 0;
 const guard=guards(context);
 const sql=`INSERT INTO person_name_check (${COLUMNS.join(',')}) SELECT ${COLUMNS.map(column=>`json_extract(j.value,'$.${column}')`).join(',')} FROM json_each(?) j WHERE ${guard.sql} ON CONFLICT(person_id) DO UPDATE SET ${COLUMNS.slice(1).map(column=>column+'=excluded.'+column).join(',')} RETURNING person_id`;
 return (await handle.prepare(sql).bind(JSON.stringify(rows),...guard.params).all()).results?.length??0;
}
async function readState(handle){
 const row=await one(handle,'SELECT summary_json FROM projection_run WHERE projection=?',[STATE_PROJECTION]);
 try{const value=JSON.parse(row?.summary_json??'null');if(value&&typeof value==='object')return {restUntil:value.restUntil??null,models:value.models??{}};}catch{/* an unreadable state starts again */}
 return {restUntil:null,models:{}};
}
async function writeState(handle,state,context){
 const guard=guards(context);
 const written=await handle.prepare(`INSERT INTO projection_run (projection,summary_json) SELECT ?,? WHERE ${guard.sql} ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json RETURNING projection`)
  .bind(STATE_PROJECTION,JSON.stringify(state),...guard.params).all();
 return Boolean(written.results?.length);
}

// The outcome of one model request for one row: the next stored row. `batch` is runBatch's answer, `alone` whether the Person was the only one asked.
function settle({row,writer},{model,batch,alone,now}){
 const [opening]=voicesOf(writer);
 const voice=model===opening?'first':'second';
 const accepted=batch.accepted.find(item=>item.id===row.person_id);
 // a readable entry about this Person that is null, low confidence or not a Russian name is this voice's answer
 const unusable=batch.rejected.some(item=>item.id===row.person_id&&['null_name','low_confidence','empty','too_long','not_cyrillic','mixed_script','bad_characters','too_many_words'].includes(item.reason));
 const next={...row,model:opening,failures:0,retry_at:null,updated_at:now};
 let answer=accepted?accepted.value:null;
 if(!accepted&&!unusable){
  if(batch.attempted.includes(row.person_id))next[voice+'_omitted']++;
  else if(alone&&batch.unusable)next[voice+'_broken']++;
  if(next[voice+'_omitted']<OMITTED_CAP&&next[voice+'_broken']<BROKEN_CAP){
   next.failures=row.failures+1;next.retry_at=retryAt(now,next.failures);
   return next;
  }
  answer=null;
 }
 const answers=voice==='first'?[{model,answer}]:[{model:opening,answer:row.first_proposal},{model,answer}];
 if(voice==='first'){next.first_done=1;next.first_proposal=answer;}
 const decided=decideVerdict({current:row.checked_name,writer,answers});
 return decided?{...next,...decided}:next;
}

// ONE pass. -> {ran:false, reason} or {ran:true, model, asked, confirmed, doubts, cost, unusable, failed}
export async function runNameCheck(env,{runner,generation,leaseId,now}){
 if(!nameCheckOn(env))return {ran:false,reason:'off'};
 if(typeof runner!=='function')return {ran:false,reason:'ai_off'};
 const handle=database(env),context={generation,leaseId,now};
 const state=await readState(handle);
 if(state.restUntil&&state.restUntil>now)return {ran:false,reason:'resting'};
 let due;
 try{due=await queue(handle,{now});}catch(error){if(absent(error))return {ran:false,reason:'no_schema'};throw error;}
 const settled=await writeRows(handle,due.inputless.slice(0,MAX_BATCH),context);
 const idle=model=>{const own=state.models[model];return !own||((!own.retryAt||own.retryAt<=now)&&(!own.lastAt||Date.parse(now)-Date.parse(own.lastAt)>=CALL_INTERVAL_MS));};
 // the models that close checks first (gemma also opens those of names DeepSeek wrote), so that a started check finishes before a new one begins
 const model=[SECOND_VOICE,THIRD_VOICE,FIRST_VOICE].find(name=>due.waiting[name]?.length&&idle(name));
 if(!model){
  if(!due.found)await writeState(handle,{...state,restUntil:new Date(Date.parse(now)+REST_MS).toISOString()},context);
  return {ran:false,reason:Object.keys(due.waiting).length?'rate':'none',settled};
 }
 const list=due.waiting[model];
 const together=list.filter(entry=>entry.row.failures<ALONE_AFTER).slice(0,MAX_BATCH);
 const picked=together.length?together:list.slice(0,1);
 const own={...state.models[model],lastAt:now};
 const models={...state.models,[model]:own};
 // stored before the request: a thrown or lost request is still rate limited. A refused guard sends nothing.
 if(!await writeState(handle,{restUntil:null,models},context))return {ran:false,reason:'guarded_out',settled};
 let batch;
 try{batch=await runBatch({runner,model,request:requestFor(model),items:picked.map(entry=>({id:entry.row.person_id,original:entry.row.input_name}))});}
 catch(error){
  // a failed call (transport, quota, rate limit, a retired or missing model) is no verdict and no attempt: the model waits
  const failures=(own.failures||0)+1;
  await writeState(handle,{restUntil:null,models:{...models,[model]:{...own,failures,retryAt:retryAt(now,failures)}}},context);
  try{console.warn(JSON.stringify({event:'person_name_check_call_failed',model,failures}));}catch{/* logging never changes the outcome */}
  return {ran:false,reason:'call_failed',model,settled};
 }
 if(own.failures)await writeState(handle,{restUntil:null,models:{...models,[model]:{lastAt:now}}},context);
 const next=picked.map(entry=>settle(entry,{model,batch,alone:picked.length===1,now}));
 const written=await writeRows(handle,next,context);
 const count=verdict=>written?next.filter(row=>row.verdict===verdict).length:0;
 return {ran:true,model,asked:picked.length,confirmed:count('confirmed'),doubts:count('doubt'),settled,cost:batch.cost,unusable:batch.unusable};
}
