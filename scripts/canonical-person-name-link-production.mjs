#!/usr/bin/env node
// Owner-only operator of the AIR-1013 name link over the Films that were enriched BEFORE ADR 0276 (new Films link in the
// Catalog Enrichment credits step). It holds NO matching or merge logic of its own: the pairs are decided by
// src/domain/person-name-link.js and judged and written by linkFilmCreditNames (src/canonical-person-name-link.js).
// DORMANT until the owner's operation-specific GO: merging this file authorizes no production run.
//
//   --dry-run  writes NOTHING (the binding refuses run and batch, so a challenge is not recorded in the shared cooldown
//              either). The linker runs with canWrite=false: writable pairs are its `deferred` list, everything else
//              is its own verdict. A merge the stored evidence refuses (`merge_unproven`) shows only at apply.
//   --apply    needs --confirm apply, --at, --operator-sha256 (of this exact file) and --limit. Each written Film is read
//              back with a second no-write pass; anything not reported `already` stops the run.
//   Both walk the Films with Letterboxd credits by id (--after <filmId> resumes; `next` in the report is that cursor).
//
// Letterboxd names of one Film: the stored records when every Letterboxd credits row of the Film is `complete` (no name
// gap) and every stored Letterboxd record holds exactly one name; otherwise the Film page through the Worker's own
// fetcher and the shared upstream cooldown. The TMDB response is always read live. A transport answer (challenge, 403,
// 429, 5xx, timeout, active cooldown) stops the run without trying again. See docs/runbooks/canonical-person-name-link.md.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';
import {pacedFetch} from './canonical-person-o2-production.mjs';
import {readPersonSchema} from '../src/canonical-person-key.js';
import {linkFilmCreditNames} from '../src/canonical-person-name-link.js';
import {fetchLetterboxd,fetchTmdb} from '../src/catalog-enrichment-sources.js';
import {createCoordinator} from '../src/upstream-cooldown.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const OPERATOR_PATH=path.join(ROOT,'scripts/canonical-person-name-link-production.mjs');
export const operatorSha256=()=>createHash('sha256').update(fs.readFileSync(OPERATOR_PATH)).digest('hex');
export const MAX_APPLY_FILMS=200;
export const PACE_MS=Object.freeze({letterboxd:2000,tmdb:250});
const CALLER='air-1013-name-link-backfill';
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const stop=(reason,details={})=>new OperatorStop(reason,3,details);

// src/sources.js is a Worker script, so the page parser is evaluated in a sandbox beside the typed TMDB link reader it calls.
export function loadPageTools(){
 const context=vm.createContext({});
 vm.runInContext(['src/domain/tmdb-tv-identity.js','src/sources.js'].map(file=>fs.readFileSync(path.join(ROOT,file),'utf8')).join('\n')+'\nglobalThis.pageTools={parseFilm,attr,extractYear};',context);
 return context.pageTools;
}

// The production binding prepares only with bind(); the shared cooldown also calls first()/all()/run() unbound, and an
// error there reads as "coordination off".
const unbound=db=>({prepare:sql=>{const bind=(...params)=>db.prepare(sql).bind(...params);return {bind,first:()=>bind().first(),all:()=>bind().all(),run:()=>bind().run()};},batch:statements=>db.batch(statements)});
const refuse=()=>{throw stop('dry_run_write');};
const readOnly=db=>({prepare:sql=>{const inner=db.prepare(sql);const guard=statement=>({first:()=>statement.first(),all:()=>statement.all(),run:refuse});return {...guard(inner),bind:(...params)=>guard(inner.bind(...params))};},batch:refuse});

export function pacedSources(fetchImpl,{sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),intervals=PACE_MS}={}){
 const last={};
 return async(url,init)=>{
  const source=new URL(url).hostname.endsWith('themoviedb.org')?'tmdb':'letterboxd';
  const wait=(last[source]??0)+intervals[source]-Date.now();
  if(wait>0)await sleep(wait);
  last[source]=Date.now();
  return fetchImpl(url,init);
 };
}

const rowsOf=async(db,sql,params=[])=>{const out=await db.prepare(sql).bind(...params).all();if(!Array.isArray(out?.results))throw stop('unknown_state');return out.results;};
const LETTERBOXD_RECORD="(c.record_id GLOB 'person:actor/*' OR c.record_id GLOB 'person:director/*')";
const nextFilm=async(db,after)=>(await rowsOf(db,'SELECT c.film_id FROM film_person_credit_record c WHERE c.film_id>? AND '+LETTERBOXD_RECORD+' ORDER BY c.film_id LIMIT 1',[after]))[0]?.film_id??null;
const anchorsOf=async(db,filmId)=>{
 const rows=await rowsOf(db,"SELECT scheme,value FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','letterboxd') AND trusted=1 AND conflicting=0",[filmId]);
 const only=scheme=>{const values=rows.filter(row=>row.scheme===scheme).map(row=>row.value);return values.length===1?values[0]:null;};
 return {tmdb:only('tmdb'),letterboxd:only('letterboxd')};
};

// -> the complete Letterboxd credit list from D1, or null when D1 cannot prove it is complete and named.
export async function storedCredits(db,filmId){
 const state=await rowsOf(db,"SELECT status,reason FROM catalog_enrichment_state WHERE film_id=? AND part='credits' AND source='letterboxd' AND status<>'not_applicable'",[filmId]);
 if(!state.length||state.some(row=>row.status!=='complete'||row.reason))return null;
 const rows=await rowsOf(db,"SELECT DISTINCT c.record_id,c.role,a.value AS name FROM film_person_credit_record c LEFT JOIN person_record_alias a ON a.record_id=c.record_id AND a.kind='name' WHERE c.film_id=? AND "+LETTERBOXD_RECORD,[filmId]);
 const names=new Map();
 for(const row of rows){const key=row.record_id+'\n'+row.role;if(!names.has(key))names.set(key,[]);if(row.name)names.get(key).push(row.name);}
 if(!names.size||[...names.values()].some(list=>new Set(list).size!==1))return null;
 return [...names].map(([key,list])=>{const [recordId,role]=key.split('\n');return {role,key:recordId.slice(recordId.indexOf('/')+1),name:list[0],nameOnly:false};});
}

const VERDICTS=['already','skipped','conflicts','failed'];
export async function backfill({db,writeDb,env,apply,at,after='',limit=null,fetchImpl=fetch,tools=loadPageTools(),sleep}){
 const schema=await readPersonSchema({DB:db});
 if(schema.verdict!=='ready'||schema.mode!=='canonical')throw stop('person_authority_not_canonical',{verdict:schema.verdict,mode:schema.mode??null});
 if(!env.TMDB_API_READ_ACCESS_TOKEN)throw stop('tmdb_token_missing');
 const coordinator=createCoordinator({DB:apply?writeDb:db},{caller:CALLER,traffic:false});
 const sourceFetch=pacedSources(fetchImpl,sleep?{sleep}:{});
 const linkEnv={DB:apply?writeDb:db};
 const totals={films:0,stored:0,fetched:0,writable:0,linked:0,claimed:0,already:0,skipped:0,conflicts:0,ambiguous:0,failed:0};
 const films=[],writablePairs=new Set();
 let cursor=after,stopped=null,done=false;
 while(limit===null||totals.films<limit){
  const filmId=await nextFilm(db,cursor);
  if(!filmId){done=true;break;}
  const entry={filmId};
  const skip=reason=>{entry.reason=reason;films.push(entry);totals.films++;cursor=filmId;};
  const anchors=await anchorsOf(db,filmId);
  if(!anchors.tmdb){skip('no_trusted_tmdb');continue;}
  let letterboxd=await storedCredits(db,filmId),fromPage=false;
  if(!letterboxd){
   if(!anchors.letterboxd){skip('no_letterboxd_anchor');continue;}
   const cooling=await coordinator.peek('letterboxd');
   if(cooling.skip||cooling.wouldSkip){stopped={source:'letterboxd',reason:'upstream_cooldown',filmId};break;}
   const page=await fetchLetterboxd({DB:linkEnv.DB},{lid:anchors.letterboxd,tmdbAnchor:anchors.tmdb,coordinator,fetchImpl:sourceFetch,tools});
   if(page.status==='transport'){stopped={source:'letterboxd',reason:page.reason,filmId};break;}
   if(page.status!=='ok'||page.credits.status!=='ok'){skip('letterboxd_'+(page.status!=='ok'?page.reason:'credits_unreadable'));continue;}
   letterboxd=page.credits.items;fromPage=true;
  }
  const answer=await fetchTmdb(env,{id:anchors.tmdb,coordinator,fetchImpl:sourceFetch});
  if(answer.status==='transport'){stopped={source:'tmdb',reason:answer.reason,filmId};break;}
  if(answer.httpStatus===401)throw stop('tmdb_token_rejected');
  if(answer.status!=='ok'||answer.credits.status!=='ok'){skip('tmdb_'+(answer.status!=='ok'?answer.reason:'credits_unreadable'));continue;}
  totals[fromPage?'fetched':'stored']++;
  const input={filmId,tmdbId:anchors.tmdb,letterboxd,tmdb:answer.credits.items,at};
  const result=await linkFilmCreditNames(linkEnv,apply?input:{...input,canWrite:async()=>false});
  if(result.state==='unanchored'){skip('unanchored');continue;}
  if(result.state!=='done')throw stop('link_'+result.state,{filmId,failed:result.failed,filmsDone:totals.films,next:cursor,writtenBefore:totals.linked+totals.claimed});
  for(const name of VERDICTS){totals[name]+=result[name].length;if(result[name].length)entry[name]=result[name];}
  totals.ambiguous+=result.ambiguous.length;if(result.ambiguous.length)entry.ambiguous=result.ambiguous;
  for(const name of ['linked','claimed'])if(result[name].length){totals[name]+=result[name].length;entry[name]=result[name];}
  if(!apply){
   if(result.deferred.length){entry.writable=result.deferred;totals.writable+=result.deferred.length;for(const pair of result.deferred)writablePairs.add(pair.slug+'\n'+pair.tmdbId);}
  }else{
   if(result.failed.length)stopped={source:'d1',reason:'link_write_failed',filmId};
   const written=[...result.linked,...result.claimed];
   if(written.length){
    const back=await linkFilmCreditNames({DB:db},{...input,canWrite:async()=>false});
    const missing=written.filter(pair=>!back.already.some(item=>item.slug===pair.slug&&item.tmdbId===pair.tmdbId));
    if(back.state!=='done'||missing.length)stopped={source:'d1',reason:'readback_mismatch',filmId,missing};
    entry.readback=missing.length?'mismatch':'ok';
   }
   if(stopped){films.push(entry);break;}
  }
  films.push(entry);totals.films++;cursor=filmId;
 }
 return {operation:apply?'apply':'dry-run',complete:done&&!stopped,stopped,next:cursor,totals:{...totals,...(apply?{}:{writablePairs:writablePairs.size})},films};
}

const OPTIONS={'--target':'target','--confirm':'confirm','--operator-sha256':'operatorSha256','--at':'at','--after':'after','--limit':'limit'};
export function parseArgs(argv){
 const usage=(reason='usage')=>{throw new OperatorStop(reason,2);};
 const args=argv.slice(2),parsed={},commands=[];
 for(let index=0;index<args.length;index++){
  const arg=args[index];
  if(arg==='--dry-run'||arg==='--apply'){commands.push(arg.slice(2));continue;}
  const next=args[index+1];
  if(!OPTIONS[arg]||next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)usage();
  parsed[OPTIONS[arg]]=next;index++;
 }
 if(commands.length!==1)usage();
 const [command]=commands;
 if(parsed.target!==PRODUCTION_DATABASE_NAME)usage(parsed.target===undefined?'target_required':'target_invalid');
 if(parsed.limit!==undefined&&!/^[1-9]\d{0,3}$/.test(parsed.limit))usage();
 const params={after:parsed.after??'',limit:parsed.limit===undefined?null:Number(parsed.limit)};
 if(command==='apply'){
  if(parsed.confirm!=='apply')usage('confirm');
  if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||'')||!ISO.test(parsed.at||'')||params.limit===null||params.limit>MAX_APPLY_FILMS)usage();
  params.at=parsed.at;params.operatorSha256=parsed.operatorSha256;
 }else if(parsed.confirm!==undefined||parsed.at!==undefined||parsed.operatorSha256!==undefined)usage();
 return {command,params};
}

export async function runNameLinkProduction({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null}={}){
 const ctx={writeState:'none',bookmark:null};
 try{
  const {command,params}=parseArgs(argv);
  const apply=command==='apply';
  if(apply&&params.operatorSha256!==operatorSha256())throw stop('operator_sha256_mismatch');
  let binding,target=null,paced=null;
  if(deps)binding=deps.binding;
  else{
   target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw stop('account_mismatch');
   paced=pacedFetch(fetchImpl);
   const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:accountedFetch(paced),retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw stop('target_identity_mismatch');
   binding=exactBinding(createPublishedBinding(trackProductionWrites(adapter,ctx)),adapter);
   if(apply)ctx.bookmark=await readBookmark(target,paced);
  }
  const result=await backfill({db:readOnly(unbound(binding)),writeDb:apply?unbound(binding):null,env,apply,at:params.at??new Date().toISOString(),after:params.after,limit:params.limit,fetchImpl,tools:deps?.tools,sleep:deps?.sleep});
  let afterMark=null;
  if(apply&&target)try{afterMark=await readBookmark(target,paced);}catch{afterMark=null;}
  return {exit:result.stopped?3:0,result:{...result,operatorSha256:operatorSha256(),...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(afterMark?{bookmarkAfter:afterMark}:{})}};
 }catch(error){
  const stopError=normalize(error);
  return {exit:stopError.exit,result:{reason:stopError.reason,writeState:ctx.writeState,...(stopError.details&&Object.keys(stopError.details).length?{details:stopError.details}:{})}};
 }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const {exit,result}=await runNameLinkProduction();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
