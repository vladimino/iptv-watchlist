#!/usr/bin/env node
// Owner-only operator of AIR-1194: makes Catalog Enrichment (C1) process the TMDB credits of settled Films again, so that the
// deployed Worker fetches the TMDB movie itself and names the Persons that were stored before names were kept (PR #1934).
// It fetches nothing and writes no Person. Its only write is the producer's own inbox signal row `source_changed` / tmdb /
// credits (emitStatement), consumed by the drain under its usual guards: core, localization and Letterboxd rows are not
// reopened. No priority is changed.
// AIR-1287 (--cause air_1287_stale_credits, --films only): the same signal under its own cause arms a listed Film once more, with or without a nameless Person, so that the fresh TMDB list removes the credits it no
// longer names (ADR 0323). DORMANT: merging this file authorizes no run.
//
//   --dry-run   writes NOTHING; reports the Films that would be armed and why the others are not.
//   --apply     needs --confirm apply, --at, --operator-sha256 (of this exact file) and --limit (up to MAX_LIMIT). It never
//               holds more than MAX_OUTSTANDING armed and unfinished Films; run it again as they settle.
//   --withdraw  needs --confirm withdraw and --operator-sha256; closes the signals the drain has not consumed.
//   Selection: every Film by id (--after <filmId> resumes), or exactly --films id,id.
//   --cause     air_1194_credit_names (default) or air_1287_stale_credits; the digest, outstanding count and --withdraw are per cause.
// Idempotent: a Film that already carries the digest of this cause is never armed again (the default cause also skips one that carries the AIR-1287 digest). See docs/runbooks/person-credit-names-rearm.md.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';
import {pacedFetch} from './canonical-person-o2-production.mjs';
import {emitStatement,readControl,readUniversal} from '../src/catalog-enrichment-store.js';
import {createCoordinator} from '../src/upstream-cooldown.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const OPERATOR_PATH=path.join(ROOT,'scripts/person-credit-names-rearm-production.mjs');
export const operatorSha256=()=>createHash('sha256').update(fs.readFileSync(OPERATOR_PATH)).digest('hex');
export const CAUSE='air_1194_credit_names';
export const STALE_CAUSE='air_1287_stale_credits';
const CAUSES=[CAUSE,STALE_CAUSE];
export const MAX_LIMIT=1000;
// Armed rows keep their original due time, so the drain serves them before newer work of their class: the ceiling bounds that wait.
export const MAX_OUTSTANDING=1000;
export const PAGE=200;
export const WRITE_BATCH=50;
export const causeDigest=(filmId,cause=CAUSE)=>createHash('sha256').update(cause+':'+filmId).digest('hex');
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const TERMINAL="('complete','complete_with_gaps')";
const OURS="s.kind='source_changed' AND s.source='tmdb' AND s.part='credits'";
const stop=(reason,details={})=>new OperatorStop(reason,3,details);
const rowsOf=async(db,sql,params=[])=>{const out=await db.prepare(sql).bind(...params).all();if(!Array.isArray(out?.results))throw stop('unknown_state');return out.results;};

// one statement per page, every subquery seeks by film_id (and by the Person id for the names)
const rowsWhere=(source,where)=>`EXISTS (SELECT 1 FROM catalog_enrichment_state r WHERE r.film_id=f.id AND r.part='credits' AND r.source='${source}' AND ${where})`;
const FACTS="SELECT f.id AS film_id,"+
 "(SELECT COUNT(DISTINCT c.person_id) FROM film_person_credit c WHERE c.film_id=f.id AND c.person_id GLOB 'person:tmdb_*' AND NOT EXISTS (SELECT 1 FROM person_alias a WHERE a.person_id=c.person_id) AND NOT EXISTS (SELECT 1 FROM person_record_alias a WHERE a.record_id=c.person_id)) AS nameless,"+
 "EXISTS (SELECT 1 FROM film_redirect x WHERE x.from_id=f.id) AS redirected,"+
 "(SELECT COUNT(*) FROM film_external_id e WHERE e.film_id=f.id AND e.scheme='tmdb' AND e.trusted=1 AND e.conflicting=0) AS tmdb,"+
 "EXISTS (SELECT 1 FROM catalog_enrichment_state x WHERE x.film_id=f.id AND x.part='film' AND x.status='identity_disagreement') AS disagreement,"+
 rowsWhere('tmdb','r.held=1')+" AS held,"+
 rowsWhere('tmdb',`r.status NOT IN ${TERMINAL} AND r.status<>'not_applicable'`)+" AS unfinished,"+
 rowsWhere('tmdb',"r.reason='credits_other_namespace'")+" AS other_namespace,"+
 rowsWhere('letterboxd',"r.status<>'not_applicable'")+" AS letterboxd_rows,"+
 "EXISTS (SELECT 1 FROM film_person_credit c WHERE c.film_id=f.id AND (c.person_id GLOB 'person:actor/*' OR c.person_id GLOB 'person:director/*')) AS letterboxd_credits,"+
 "EXISTS (SELECT 1 FROM catalog_enrichment_member m JOIN catalog_enrichment_scope c ON c.scope=m.scope AND c.enabled=1 WHERE m.film_id=f.id) AS scoped,"+
 `(SELECT s.cause_digest FROM enrichment_signal s WHERE ${OURS} AND s.subject=f.id) AS signal_digest,`+
 `(SELECT s.state FROM enrichment_signal s WHERE ${OURS} AND s.subject=f.id) AS signal_state `+
 "FROM film f WHERE f.id IN (SELECT value FROM json_each(?))";
// The production binding prepares only with bind(); the shared cooldown also calls first()/all()/run() unbound, and an
// error there reads as "coordination off".
const unbound=db=>({prepare:sql=>{const bind=(...params)=>db.prepare(sql).bind(...params);return {bind,first:()=>bind().first(),all:()=>bind().all(),run:()=>bind().run()};},batch:statements=>db.batch(statements)});
const refuse=()=>{throw stop('dry_run_write');};
const readOnly=db=>({prepare:sql=>{const inner=db.prepare(sql);const guard=statement=>({first:()=>statement.first(),all:()=>statement.all(),run:refuse});return {...guard(inner),bind:(...params)=>guard(inner.bind(...params))};},batch:refuse});

// -> {reason} (not armed) or the facts of an eligible Film
export function classify(facts,{universal,cause=CAUSE}){
 // AIR-1287 re-reads a listed Film for the credits TMDB dropped, whether or not a Person lacks a name
 if(cause===CAUSE&&!Number(facts.nameless))return {reason:'no_nameless_person'};
 if(Number(facts.redirected))return {reason:'redirected'};
 // the two causes share one inbox row, so an AIR-1287 digest also answers for AIR-1194: that re-read named the Persons
 if([cause,STALE_CAUSE].some(known=>facts.signal_digest===causeDigest(facts.film_id,known)))return {reason:'already_armed'};
 if(facts.signal_state==='pending')return {reason:'signal_pending'};
 if(Number(facts.tmdb)!==1)return {reason:'no_tmdb_anchor'};
 if(Number(facts.disagreement))return {reason:'identity_disagreement'};
 if(Number(facts.held))return {reason:'held'};
 // an unfinished row is already the producer's work (it names the Persons on that pass), and a blocked one is left alone
 if(Number(facts.unfinished))return {reason:'unfinished'};
 // the Film's credits come from Letterboxd: a TMDB pass would not be chosen
 if(Number(facts.letterboxd_rows))return {reason:'letterboxd_credit_source'};
 if(Number(facts.other_namespace))return {reason:'other_namespace'};
 if(!universal&&!Number(facts.scoped))return {reason:'no_enabled_scope'};
 // with stored Letterboxd credits the same step also asks the Letterboxd page, for the name link
 return {filmId:facts.film_id,nameless:Number(facts.nameless),link:!!Number(facts.letterboxd_credits)};
}

async function* pages(db,{films,after}){
 if(films){for(let i=0;i<films.length;i+=PAGE)yield films.slice(i,i+PAGE);return;}
 let cursor=after;
 for(;;){
  const ids=(await rowsOf(db,`SELECT film_id FROM catalog_enrichment_state WHERE film_id>? AND part='credits' AND source='tmdb' AND slot=0 AND status IN ${TERMINAL} ORDER BY film_id LIMIT ${PAGE}`,[cursor])).map(row=>row.film_id);
  if(ids.length)yield ids;
  if(ids.length<PAGE)return;
  cursor=ids.at(-1);
 }
}

// Armed and not finished: the signal waits, or a credits/tmdb row is due (a transport retry included). A stopped row does not count.
export const outstanding=async(db,cause=CAUSE)=>Number((await rowsOf(db,`SELECT COUNT(*) AS n FROM enrichment_signal s WHERE ${OURS} AND s.cause_ref=? AND (s.state='pending' OR EXISTS (SELECT 1 FROM catalog_enrichment_state r WHERE r.film_id=s.subject AND r.part='credits' AND r.source='tmdb' AND r.status IN ('due','deferred_repair')))`,[cause]))[0]?.n);

export async function rearm({db,writeDb,apply,at,after='',films=null,limit=null,cause=CAUSE}){
 if(!CAUSES.includes(cause)||(cause===STALE_CAUSE&&!films))throw stop('usage');
 const control=await readControl({DB:db});
 if(control?.state!=='active')throw stop('catalog_enrichment_not_active',{state:control?.state??null});
 const capability=await readUniversal({DB:db});
 if(capability.schema==='malformed'||capability.schema==='unavailable')throw stop('universal_'+capability.schema);
 const cooling=await createCoordinator({DB:db},{caller:'air-1194-credit-names-rearm',traffic:false}).peek('tmdb');
 const cooldown=!!(cooling.skip||cooling.wouldSkip);
 const before=await outstanding(db,cause);
 // `nameless` counts Film-Person pairs: a Person of two Films is counted twice
 const totals={examined:0,eligible:0,armed:0,nameless:0,linkFilms:0},skipped={},list=[];
 const room=apply?Math.max(0,MAX_OUTSTANDING-before):Infinity;
 const bound=Math.min(limit??Infinity,room);
 let cursor=after,armedThrough=after,done=true;
 let stopped=apply&&cooldown?{reason:'tmdb_cooldown'}:apply&&!room?{reason:'outstanding_ceiling'}:null;
 if(stopped)done=false;
 else for await(const ids of pages(db,{films,after})){
  const facts=new Map((await rowsOf(db,FACTS,[JSON.stringify(ids)])).map(row=>[row.film_id,row]));
  const chosen=[];
  for(const filmId of ids){
   if(totals.eligible>=bound){done=false;break;}
   const row=facts.get(filmId);
   const found=row?classify(row,{universal:capability.enabled,cause}):{reason:'no_film'};
   totals.examined++;cursor=filmId;
   if(found.reason){skipped[found.reason]=(skipped[found.reason]||0)+1;if(films)list.push({filmId,reason:found.reason});continue;}
   totals.eligible++;totals.nameless+=found.nameless;if(found.link)totals.linkFilms++;
   chosen.push(filmId);list.push(found);
  }
  if(apply)for(let i=0;i<chosen.length&&!stopped;i+=WRITE_BATCH){
   const part=chosen.slice(i,i+WRITE_BATCH);
   try{
    await writeDb.batch(part.map(filmId=>{const [sql,params]=emitStatement({kind:'source_changed',subject:filmId,source:'tmdb',part:'credits',digest:causeDigest(filmId,cause),cause,at});return writeDb.prepare(sql).bind(...params);}));
    const back=new Map((await rowsOf(db,`SELECT s.subject AS film_id,s.cause_digest AS digest FROM enrichment_signal s WHERE ${OURS} AND s.subject IN (SELECT value FROM json_each(?))`,[JSON.stringify(part)])).map(row=>[row.film_id,row.digest]));
    const wrong=part.find(filmId=>back.get(filmId)!==causeDigest(filmId,cause));
    if(wrong)stopped={reason:'readback_mismatch',filmId:wrong};
    else{totals.armed+=part.length;armedThrough=part.at(-1);}
   }catch(error){stopped={reason:normalize(error).reason,filmId:part[0]};}
  }
  if(!stopped)armedThrough=cursor;
  if(stopped||!done)break;
 }
 return {operation:apply?'apply':'dry-run',cause,complete:done&&!stopped,stopped,...(films?{}:{next:apply?armedThrough:cursor}),universal:capability.enabled,cooldown,outstandingBefore:before,totals,skipped,films:list};
}

// Closes the signals the drain has not consumed and frees their digest, so a later apply may arm them again. A consumed signal
// has already reopened its rows, which then settle by itself in the ordinary order.
export async function withdraw({db,writeDb,cause=CAUSE}){
 const where="kind='source_changed' AND source='tmdb' AND part='credits' AND cause_ref=? AND state='pending'";
 const films=(await rowsOf(db,`SELECT subject FROM enrichment_signal WHERE ${where} ORDER BY subject`,[cause])).map(row=>row.subject);
 await writeDb.prepare(`UPDATE enrichment_signal SET state='consumed',acked_version=version,cause_digest=NULL,retry_at=NULL WHERE ${where}`).bind(cause).run();
 const left=Number((await rowsOf(db,`SELECT COUNT(*) AS n FROM enrichment_signal WHERE ${where}`,[cause]))[0].n);
 return {operation:'withdraw',cause,complete:left===0,stopped:left===0?null:{reason:'readback_mismatch'},withdrawn:films.length,outstanding:await outstanding(db,cause)};
}

const OPTIONS={'--target':'target','--confirm':'confirm','--operator-sha256':'operatorSha256','--at':'at','--after':'after','--limit':'limit','--films':'films','--cause':'cause'};
export function parseArgs(argv){
 const usage=(reason='usage')=>{throw new OperatorStop(reason,2);};
 const args=argv.slice(2),parsed={},commands=[];
 for(let index=0;index<args.length;index++){
  const arg=args[index];
  if(['--dry-run','--apply','--withdraw'].includes(arg)){commands.push(arg.slice(2));continue;}
  const next=args[index+1];
  if(!OPTIONS[arg]||next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)usage();
  parsed[OPTIONS[arg]]=next;index++;
 }
 if(commands.length!==1)usage();
 const [command]=commands;
 if(parsed.target!==PRODUCTION_DATABASE_NAME)usage(parsed.target===undefined?'target_required':'target_invalid');
 if(parsed.limit!==undefined&&(!/^[1-9]\d{0,3}$/.test(parsed.limit)||Number(parsed.limit)>MAX_LIMIT))usage();
 if(parsed.films!==undefined&&parsed.after!==undefined)usage();
 const films=parsed.films===undefined?null:[...new Set(parsed.films.split(','))];
 if(films&&films.some(id=>!id.startsWith('film:')))usage();
 const cause=parsed.cause??CAUSE;
 if(!CAUSES.includes(cause))usage();
 if(cause===STALE_CAUSE&&command!=='withdraw'&&!films)usage('films_required');
 const params={cause,after:parsed.after??'',films,limit:parsed.limit===undefined?null:Number(parsed.limit)};
 if(command==='dry-run'){
  if(parsed.confirm!==undefined||parsed.at!==undefined||parsed.operatorSha256!==undefined)usage();
  return {command,params};
 }
 if(parsed.confirm!==command)usage('confirm');
 if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))usage();
 params.operatorSha256=parsed.operatorSha256;
 if(command==='apply'){
  if(!ISO.test(parsed.at||'')||params.limit===null)usage();
  params.at=parsed.at;
 }else if(films||parsed.after!==undefined||parsed.limit!==undefined||parsed.at!==undefined)usage();
 return {command,params};
}

export async function runRearmProduction({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null}={}){
 const ctx={writeState:'none',bookmark:null};
 try{
  const {command,params}=parseArgs(argv);
  const writes=command!=='dry-run';
  if(writes&&params.operatorSha256!==operatorSha256())throw stop('operator_sha256_mismatch');
  let binding;
  if(deps)binding=deps.binding;
  else{
   const target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw stop('account_mismatch');
   const paced=pacedFetch(fetchImpl);
   const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:accountedFetch(paced),retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw stop('target_identity_mismatch');
   binding=exactBinding(createPublishedBinding(trackProductionWrites(adapter,ctx)),adapter);
   if(writes)ctx.bookmark=await readBookmark(target,paced);
  }
  const db=readOnly(unbound(binding)),writeDb=writes?unbound(binding):null;
  const result=command==='withdraw'?await withdraw({db,writeDb,cause:params.cause}):await rearm({db,writeDb,apply:writes,...params,at:params.at??null});
  return {exit:result.stopped?3:0,result:{...result,writeState:ctx.writeState,operatorSha256:operatorSha256(),...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{})}};
 }catch(error){
  const stopError=normalize(error);
  return {exit:stopError.exit,result:{reason:stopError.reason,writeState:ctx.writeState,...(stopError.details&&Object.keys(stopError.details).length?{details:stopError.details}:{})}};
 }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const {exit,result}=await runRearmProduction();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
