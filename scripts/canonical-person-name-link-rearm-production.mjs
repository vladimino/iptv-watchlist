#!/usr/bin/env node
// Owner-only operator of AIR-1013: makes Catalog Enrichment (C1) process the Letterboxd credits of already enriched Films
// again, so that the deployed Worker fetches the Letterboxd page itself and links the Persons (ADR 0276). It fetches
// nothing and matches nothing. Its only write is the producer's own inbox signal row: `source_changed` / letterboxd / credits
// (emitStatement), consumed by the drain under its usual guards. DORMANT: merging this file authorizes no run.
//
//   --dry-run   writes NOTHING; lists the Films that would be armed and why the others are not.
//   --apply     needs --confirm apply, --at, --operator-sha256 (of this exact file) and --limit (up to MAX_LIMIT, so all at
//               once). A Film whose credits rows are already due is only MARKED (a consumed signal; its rows are not touched).
//               Armed and marked Films go to the front of the drain's Film queue (ADR 0291).
//   --withdraw  needs --confirm withdraw and --operator-sha256; deletes the unconsumed signals and lifts the priority of all.
//   Selection: every Film by id (--after <filmId> resumes), or exactly --films id,id.
// Idempotent: a Film that already carries this operator's signal is never armed again. See docs/runbooks/canonical-person-name-link.md.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';
import {pacedFetch} from './canonical-person-o2-production.mjs';
import {readOnly,unbound} from './canonical-person-name-link-production.mjs';
import {readPersonSchema} from '../src/canonical-person-key.js';
import {readTvLinkAnchor} from '../src/canonical-person-name-link.js';
import {emitStatement,FRONT_CAUSE,readControl,readUniversal} from '../src/catalog-enrichment-store.js';
import {createCoordinator} from '../src/upstream-cooldown.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const OPERATOR_PATH=path.join(ROOT,'scripts/canonical-person-name-link-rearm-production.mjs');
export const operatorSha256=()=>createHash('sha256').update(fs.readFileSync(OPERATOR_PATH)).digest('hex');
export const CAUSE=FRONT_CAUSE;
export const WITHDRAWN='air_1013_withdrawn';
// no backlog bound (ADR 0291): every Film may be armed at once; the limit is still explicit
export const MAX_LIMIT=2000;
export const causeDigest=filmId=>createHash('sha256').update(CAUSE+':'+filmId).digest('hex');
// a Film whose rows are already due gets a marker: a consumed signal the drain never runs, so its rows are not touched
export const markDigest=filmId=>createHash('sha256').update(CAUSE+':mark:'+filmId).digest('hex');
const MARK="INSERT INTO enrichment_signal (kind,subject,source,part,version,acked_version,state,cause_digest,cause_ref,armed_at,attempts) VALUES ('source_changed',?,'letterboxd','credits',1,1,'consumed',?,?,?,0) ON CONFLICT (kind,subject,source,part) DO UPDATE SET cause_digest=excluded.cause_digest,cause_ref=excluded.cause_ref WHERE enrichment_signal.state='consumed' AND enrichment_signal.acked_version=enrichment_signal.version";
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const stop=(reason,details={})=>new OperatorStop(reason,3,details);
const OURS="s.kind='source_changed' AND s.source='letterboxd' AND s.part='credits'";

const rowsOf=async(db,sql,params=[])=>{const out=await db.prepare(sql).bind(...params).all();if(!Array.isArray(out?.results))throw stop('unknown_state');return out.results;};
// Armed and not finished: the signal waits, or the Film's credits row it reopened is still due (a transport retry included).
export const outstanding=async db=>Number((await rowsOf(db,`SELECT COUNT(*) AS n FROM enrichment_signal s WHERE ${OURS} AND s.cause_ref=? AND (s.state='pending' OR EXISTS (SELECT 1 FROM catalog_enrichment_state r WHERE r.film_id=s.subject AND r.part='credits' AND r.source='letterboxd' AND r.status='due'))`,[CAUSE]))[0]?.n);

// -> {reason} (not armed) or {tmdb | tmdbTv, mark, rows} (`mark`: rows already due, only marked; else the credits rows the consumed signal reopens)
export async function examine(db,filmId,{universal}){
 const state=await rowsOf(db,'SELECT part,source,slot,status,reason,held FROM catalog_enrichment_state WHERE film_id=? ORDER BY part,source,slot',[filmId]);
 const rows=state.filter(row=>row.part==='credits'&&row.source==='letterboxd'&&row.status!=='not_applicable');
 if(!rows.length)return {reason:'no_letterboxd_credits_row'};
 if((await rowsOf(db,'SELECT 1 AS x FROM film_redirect WHERE from_id=?',[filmId])).length)return {reason:'redirected'};
 const signal=(await rowsOf(db,`SELECT s.cause_digest AS digest,s.cause_ref AS cause,s.state AS state FROM enrichment_signal s WHERE ${OURS} AND s.subject=?`,[filmId]))[0];
 const mark=rows.some(row=>['due','deferred_repair'].includes(row.status));
 if(signal?.cause===CAUSE||(!mark&&[causeDigest(filmId),markDigest(filmId)].includes(signal?.digest)))return {reason:'already_armed'};
 if(mark&&signal?.state==='pending')return {reason:'signal_pending'};
 const anchors=await rowsOf(db,"SELECT scheme,value FROM film_external_id WHERE film_id=? AND scheme IN ('tmdb','letterboxd') AND trusted=1 AND conflicting=0",[filmId]);
 const only=scheme=>{const values=anchors.filter(row=>row.scheme===scheme).map(row=>row.value);return values.length===1?values[0]:null;};
 // a Film admitted as TMDB TV is linked through its lone trusted TV id (ADR 0283)
 const tv=only('tmdb')?null:await readTvLinkAnchor(db,filmId);
 if(!only('tmdb')&&!tv)return {reason:'no_trusted_tmdb'};
 if(!only('letterboxd'))return {reason:'no_letterboxd_anchor'};
 if(state.some(row=>row.status==='identity_disagreement'))return {reason:'identity_disagreement'};
 if(rows.some(row=>Number(row.held)===1))return {reason:'held'};
 // an unfinished row is already the producer's work (it links on that pass) and is only marked; a blocked row, and an occupancy gap (reopened by the producer itself), are left alone
 if(!rows.every(row=>['complete','complete_with_gaps','due','deferred_repair'].includes(row.status)&&!['credits_other_namespace','owner_blocked'].includes(row.reason)))return {reason:'not_complete'};
 if(!universal&&!(await rowsOf(db,'SELECT 1 AS x FROM catalog_enrichment_member m JOIN catalog_enrichment_scope c ON c.scope=m.scope AND c.enabled=1 WHERE m.film_id=? LIMIT 1',[filmId])).length)return {reason:'no_enabled_scope'};
 return {...(tv?{tmdbTv:tv}:{tmdb:only('tmdb')}),mark,rows:rows.map(row=>({slot:Number(row.slot),status:row.status}))};
}

async function* walk(db,{films,after}){
 if(films){yield* films;return;}
 let cursor=after;
 for(;;){
  const page=await rowsOf(db,"SELECT DISTINCT film_id FROM catalog_enrichment_state WHERE film_id>? AND part='credits' AND source='letterboxd' AND status<>'not_applicable' ORDER BY film_id LIMIT 500",[cursor]);
  for(const row of page)yield row.film_id;
  if(page.length<500)return;
  cursor=page.at(-1).film_id;
 }
}

export async function rearm({db,writeDb,apply,at,after='',films=null,limit=null}){
 const schema=await readPersonSchema({DB:db});
 if(schema.verdict!=='ready'||schema.mode!=='canonical')throw stop('person_authority_not_canonical',{verdict:schema.verdict,mode:schema.mode??null});
 const control=await readControl({DB:db});
 if(control?.state!=='active')throw stop('catalog_enrichment_not_active',{state:control?.state??null});
 const capability=await readUniversal({DB:db});
 if(capability.schema==='malformed'||capability.schema==='unavailable')throw stop('universal_'+capability.schema);
 const cooling=await createCoordinator({DB:db},{caller:'air-1013-name-link-rearm',traffic:false}).peek('letterboxd');
 const cooldown=!!(cooling.skip||cooling.wouldSkip);
 const before=await outstanding(db);
 const totals={examined:0,eligible:0,armed:0,marked:0},skipped={},list=[];
 let cursor=after,stopped=null,done=true;
 if(apply&&cooldown)stopped={reason:'letterboxd_cooldown'};
 if(stopped)done=false;
 else for await(const filmId of walk(db,{films,after})){
  if(limit!==null&&totals.eligible>=limit){done=false;break;}
  try{
   const found=await examine(db,filmId,{universal:capability.enabled});
   totals.examined++;
   if(found.reason){skipped[found.reason]=(skipped[found.reason]||0)+1;if(films)list.push({filmId,reason:found.reason});cursor=filmId;continue;}
   totals.eligible++;
   const entry={filmId,...found};
   if(apply){
    const digest=found.mark?markDigest(filmId):causeDigest(filmId);
    const [sql,params]=found.mark?[MARK,[filmId,digest,CAUSE,at]]:emitStatement({kind:'source_changed',subject:filmId,source:'letterboxd',part:'credits',digest,cause:CAUSE,at});
    await writeDb.prepare(sql).bind(...params).run();
    const back=(await rowsOf(db,`SELECT s.cause_digest AS digest,s.cause_ref AS cause,s.state AS state FROM enrichment_signal s WHERE ${OURS} AND s.subject=?`,[filmId]))[0];
    entry.readback=back?.digest===digest&&back.cause===CAUSE?back.state:'mismatch';
    if(entry.readback==='mismatch'){list.push(entry);stopped={reason:'readback_mismatch',filmId};done=false;break;}
    totals[found.mark?'marked':'armed']++;
   }
   list.push(entry);cursor=filmId;
  }catch(error){stopped={reason:normalize(error).reason,filmId};done=false;break;}
 }
 return {operation:apply?'apply':'dry-run',complete:done&&!stopped,stopped,...(films?{}:{next:cursor}),outstandingBefore:before,cooldown,totals,skipped,films:list};
}

// Deletes the signals the drain never consumed and lifts the priority of every other one (a consumed signal has already reopened its rows, which then settle by themselves in the ordinary order).
export async function withdraw({db,writeDb}){
 const where="kind='source_changed' AND source='letterboxd' AND part='credits' AND cause_ref=? AND state='pending' AND acked_version=0";
 const films=(await rowsOf(db,`SELECT subject FROM enrichment_signal WHERE ${where} ORDER BY subject`,[CAUSE])).map(row=>row.subject);
 await writeDb.prepare(`DELETE FROM enrichment_signal WHERE ${where}`).bind(CAUSE).run();
 await writeDb.prepare("UPDATE enrichment_signal SET cause_ref=? WHERE kind='source_changed' AND source='letterboxd' AND part='credits' AND cause_ref=?").bind(WITHDRAWN,CAUSE).run();
 const left=(await rowsOf(db,"SELECT COUNT(*) AS n FROM enrichment_signal WHERE kind='source_changed' AND source='letterboxd' AND part='credits' AND cause_ref=?",[CAUSE]))[0].n;
 return {operation:'withdraw',complete:Number(left)===0,stopped:Number(left)===0?null:{reason:'readback_mismatch'},withdrawn:films,outstanding:await outstanding(db)};
}

const OPTIONS={'--target':'target','--confirm':'confirm','--operator-sha256':'operatorSha256','--at':'at','--after':'after','--limit':'limit','--films':'films'};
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
 if(parsed.limit!==undefined&&!/^[1-9]\d{0,3}$/.test(parsed.limit))usage();
 if(parsed.films!==undefined&&parsed.after!==undefined)usage();
 const films=parsed.films===undefined?null:[...new Set(parsed.films.split(','))];
 if(films&&films.some(id=>!id.startsWith('film:')))usage();
 const params={after:parsed.after??'',films,limit:parsed.limit===undefined?null:Number(parsed.limit)};
 if(command==='dry-run'){
  if(parsed.confirm!==undefined||parsed.at!==undefined||parsed.operatorSha256!==undefined)usage();
  return {command,params};
 }
 if(parsed.confirm!==command)usage('confirm');
 if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))usage();
 params.operatorSha256=parsed.operatorSha256;
 if(command==='apply'){
  if(!ISO.test(parsed.at||'')||params.limit===null||params.limit>MAX_LIMIT)usage();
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
   if(writes)ctx.bookmark=await readBookmark(target,paced);
  }
  const db=readOnly(unbound(binding)),writeDb=writes?unbound(binding):null;
  const result=command==='withdraw'?await withdraw({db,writeDb}):await rearm({db,writeDb,apply:writes,...params,at:params.at??null});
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
