#!/usr/bin/env node
// Owner-only operator of AIR-1101 (AIR-933 G2 residual): makes Catalog Enrichment read the TMDB core of already settled Films
// again, so that the deployed Worker attests `original_title` from the TMDB detail. It fetches nothing and writes no Film fact.
// Its only write is the producer's own inbox signal row `source_changed` / tmdb / core (emitStatement), consumed by the drain
// under its usual guards: credits, localization and the other core source are not reopened. DORMANT: merging authorizes no run.
//
//   --dry-run   writes NOTHING; reports the exact population, what would be armed and why the others are not.
//   --apply     needs --confirm apply, --at, --operator-sha256 (of this exact file) and --limit (up to MAX_LIMIT).
//   --withdraw  needs --confirm withdraw and --operator-sha256; closes the signals the drain has not consumed.
//   Selection: every Film by id (--after <filmId> resumes), or exactly --films id,id.
// Idempotent: a Film that already carries this operator's digest is never armed again. See docs/runbooks/original-title-g2-rearm.md.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';
import {pacedFetch} from './canonical-person-o2-production.mjs';
import {emitStatement,readControl,readUniversal} from '../src/catalog-enrichment-store.js';
import {computeAnchors} from '../src/catalog-enrichment-plan.js';
import {TITLE_SOURCE_ORDER,readTitleSource,titleSourceValueBound} from '../src/title-source-carrier.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const OPERATOR_PATH=path.join(ROOT,'scripts/original-title-g2-rearm-production.mjs');
export const operatorSha256=()=>createHash('sha256').update(fs.readFileSync(OPERATOR_PATH)).digest('hex');
export const CAUSE='air_1101_g2_residual';
export const MAX_LIMIT=8000;
export const PAGE=500;
export const WRITE_BATCH=50;
export const causeDigest=filmId=>createHash('sha256').update(CAUSE+':'+filmId).digest('hex');
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const CYRILLIC=/\p{Script=Cyrillic}/u;
const TERMINAL="('complete','complete_with_gaps')";
const OURS="s.kind='source_changed' AND s.source='tmdb' AND s.part='core'";
const stop=(reason,details={})=>new OperatorStop(reason,3,details);
const parse=text=>{try{return JSON.parse(text);}catch{return null;}};
const rowsOf=async(db,sql,params=[])=>{const out=await db.prepare(sql).bind(...params).all();if(!Array.isArray(out?.results))throw stop('unknown_state');return out.results;};

const FACTS="SELECT f.id AS film_id,f.original_title AS original_title,"+
 "(SELECT d.status FROM film_dimension d WHERE d.film_id=f.id AND d.dimension='identity') AS identity_status,"+
 "(SELECT d.authority FROM film_dimension d WHERE d.film_id=f.id AND d.dimension='identity') AS identity_authority,"+
 "(SELECT d.provenance_json FROM film_dimension d WHERE d.film_id=f.id AND d.dimension='identity') AS provenance_json,"+
 "EXISTS (SELECT 1 FROM film_dimension d WHERE d.film_id=f.id AND d.dimension='metadata' AND (d.status='reviewed' OR COALESCE(d.authority,'')='owner')) AS metadata_locked,"+
 "EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) AS redirected,"+
 "EXISTS (SELECT 1 FROM catalog_enrichment_state x WHERE x.film_id=f.id AND x.part='film' AND x.status='identity_disagreement') AS disagreement,"+
 `EXISTS (SELECT 1 FROM catalog_enrichment_state x WHERE x.film_id=f.id AND x.part='core' AND x.source<>'tmdb' AND x.status IN ${TERMINAL}) AS other_core,`+
 "EXISTS (SELECT 1 FROM catalog_enrichment_member m JOIN catalog_enrichment_scope c ON c.scope=m.scope AND c.enabled=1 WHERE m.film_id=f.id) AS scoped,"+
 "t.held AS held,t.film_json AS core_json,"+
 `(SELECT s.cause_digest FROM enrichment_signal s WHERE ${OURS} AND s.subject=f.id) AS signal_digest,`+
 `(SELECT s.state FROM enrichment_signal s WHERE ${OURS} AND s.subject=f.id) AS signal_state `+
 `FROM film f JOIN catalog_enrichment_state t ON t.film_id=f.id AND t.part='core' AND t.source='tmdb' AND t.slot=0 AND t.status IN ${TERMINAL} WHERE f.id IN (SELECT value FROM json_each(?))`;
// The production binding prepares only with bind(); the shared cooldown also calls first()/all()/run() unbound, and an
// error there reads as "coordination off".
const unbound=db=>({prepare:sql=>{const bind=(...params)=>db.prepare(sql).bind(...params);return {bind,first:()=>bind().first(),all:()=>bind().all(),run:()=>bind().run()};},batch:statements=>db.batch(statements)});
const refuse=()=>{throw stop('dry_run_write');};
const readOnly=db=>({prepare:sql=>{const inner=db.prepare(sql);const guard=statement=>({first:()=>statement.first(),all:()=>statement.all(),run:refuse});return {...guard(inner),bind:(...params)=>guard(inner.bind(...params))};},batch:refuse});
// every trusted anchor row with the two facts computeAnchors needs (another owner, an active retirement)
const ANCHORS="SELECT e.film_id AS film_id,e.scheme AS scheme,e.value AS value,e.trusted AS trusted,e.conflicting AS conflicting,EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme=e.scheme AND o.value=e.value AND o.trusted=1 AND o.film_id<>e.film_id) AS other_owner,EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE e.scheme='tmdb' AND r.film_id=e.film_id AND r.movie_id=e.value AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)) AS retired FROM film_external_id e WHERE e.film_id IN (SELECT value FROM json_each(?)) AND e.scheme IN ('tmdb','letterboxd') AND e.trusted=1";

// The include predicate of the AIR-933 evidence (Residual population). -> {reason} (not armed) or the facts of an eligible Film.
export function classify(facts,anchorRows,{universal}){
 const strong=facts.identity_authority==='owner'?'owner_kept':facts.identity_status==='reviewed'?'reviewed_kept':null;
 if(Number(facts.redirected))return {reason:'core_tmdb_inapplicable'};
 const tmdb=computeAnchors(anchorRows.map(row=>({...row,otherOwner:!!row.other_owner,retired:!!row.retired}))).tmdb;
 if(strong)return {reason:strong};
 if(!tmdb)return {reason:'no_tmdb_anchor'};
 const title=facts.original_title??'';
 const carrier=readTitleSource({provenance_json:facts.provenance_json});
 const rank=TITLE_SOURCE_ORDER.indexOf(carrier?.source);
 if(rank>=0&&rank<TITLE_SOURCE_ORDER.indexOf('tmdb'))return {reason:'higher_ranked_carrier'};
 if(carrier?.source==='tmdb'&&titleSourceValueBound(carrier,title,tmdb.value))return {reason:'already_attested'};
 // AIR-933 code already re-read TMDB and found no original title: asking again changes nothing
 if(parse(facts.core_json)?.coverage?.originalTitle?.outcome==='missing')return {reason:'tmdb_has_no_original'};
 if(facts.signal_digest===causeDigest(facts.film_id))return {reason:'already_armed'};
 if(facts.signal_state==='pending')return {reason:'signal_pending'};
 if(Number(facts.held))return {reason:'held'};
 if(Number(facts.disagreement))return {reason:'identity_disagreement'};
 if(Number(facts.metadata_locked))return {reason:'metadata_locked'};
 if(!universal&&!Number(facts.scoped))return {reason:'no_enabled_scope'};
 return {filmId:facts.film_id,cyrillic:CYRILLIC.test(title),blank:!title.trim(),carrier:carrier?.source??null,otherCore:!!Number(facts.other_core)};
}

async function* pages(db,{films,after}){
 if(films){for(let i=0;i<films.length;i+=PAGE)yield films.slice(i,i+PAGE);return;}
 let cursor=after;
 for(;;){
  const ids=(await rowsOf(db,`SELECT film_id FROM catalog_enrichment_state WHERE film_id>? AND part='core' AND source='tmdb' AND slot=0 AND status IN ${TERMINAL} ORDER BY film_id LIMIT ${PAGE}`,[cursor])).map(row=>row.film_id);
  if(ids.length)yield ids;
  if(ids.length<PAGE)return;
  cursor=ids.at(-1);
 }
}

// Armed and not finished: the signal waits, or the core/tmdb row it reopened is not settled yet.
export const outstanding=async db=>Number((await rowsOf(db,`SELECT COUNT(*) AS n FROM enrichment_signal s WHERE ${OURS} AND s.cause_ref=? AND (s.state='pending' OR EXISTS (SELECT 1 FROM catalog_enrichment_state r WHERE r.film_id=s.subject AND r.part='core' AND r.source='tmdb' AND r.status NOT IN ${TERMINAL} AND r.status<>'not_applicable'))`,[CAUSE]))[0]?.n);

export async function rearm({db,writeDb,apply,at,after='',films=null,limit=null}){
 const control=await readControl({DB:db});
 if(control?.state!=='active')throw stop('catalog_enrichment_not_active',{state:control?.state??null});
 const capability=await readUniversal({DB:db});
 if(capability.schema==='malformed'||capability.schema==='unavailable')throw stop('universal_'+capability.schema);
 const before=await outstanding(db);
 // `terminal` is the population looked at, `residual` the unattested rows eligible now; the sub-counts describe the eligible ones
 const totals={terminal:0,eligible:0,armed:0,cyrillic:0,blank:0,legacyTmdbCarrier:0,withoutOtherCore:0},skipped={},list=[];
 let cursor=after,armedThrough=after,stopped=null,done=true;
 for await(const ids of pages(db,{films,after})){
  const json=JSON.stringify(ids);
  const facts=new Map((await rowsOf(db,FACTS,[json])).map(row=>[row.film_id,row]));
  const anchors=new Map();
  for(const row of await rowsOf(db,ANCHORS,[json])){if(!anchors.has(row.film_id))anchors.set(row.film_id,[]);anchors.get(row.film_id).push(row);}
  const chosen=[];
  for(const filmId of ids){
   if(limit!==null&&totals.eligible>=limit){done=false;break;}
   const row=facts.get(filmId);
   const found=row?classify(row,anchors.get(filmId)??[],{universal:capability.enabled}):{reason:'core_tmdb_inapplicable'};
   if(row)totals.terminal++;
   if(found.reason){skipped[found.reason]=(skipped[found.reason]||0)+1;if(films)list.push({filmId,reason:found.reason});cursor=filmId;continue;}
   totals.eligible++;
   if(found.cyrillic)totals.cyrillic++;
   if(found.blank)totals.blank++;
   if(found.carrier==='tmdb')totals.legacyTmdbCarrier++;
   if(!found.otherCore)totals.withoutOtherCore++;
   chosen.push(filmId);cursor=filmId;
   if(films)list.push(found);
  }
  if(apply)for(let i=0;i<chosen.length&&!stopped;i+=WRITE_BATCH){
   const part=chosen.slice(i,i+WRITE_BATCH);
   try{
    await writeDb.batch(part.map(filmId=>{const [sql,params]=emitStatement({kind:'source_changed',subject:filmId,source:'tmdb',part:'core',digest:causeDigest(filmId),cause:CAUSE,at});return writeDb.prepare(sql).bind(...params);}));
    const back=new Map((await rowsOf(db,`SELECT s.subject AS film_id,s.cause_digest AS digest FROM enrichment_signal s WHERE ${OURS} AND s.subject IN (SELECT value FROM json_each(?))`,[JSON.stringify(part)])).map(row=>[row.film_id,row.digest]));
    const wrong=part.find(filmId=>back.get(filmId)!==causeDigest(filmId));
    if(wrong)stopped={reason:'readback_mismatch',filmId:wrong};
    else{totals.armed+=part.length;armedThrough=part.at(-1);}
   }catch(error){stopped={reason:normalize(error).reason,filmId:part[0]};}
  }
  if(!stopped)armedThrough=cursor;
  if(stopped||!done)break;
 }
 return {operation:apply?'apply':'dry-run',complete:done&&!stopped,stopped,...(films?{films:list}:{next:apply?armedThrough:cursor}),universal:capability.enabled,outstandingBefore:before,totals,skipped};
}

// Closes the signals the drain has not consumed and frees their digest, so a later apply may arm them again. A consumed signal
// has already reopened its row, which then settles by itself in the ordinary order.
export async function withdraw({db,writeDb}){
 const where="kind='source_changed' AND source='tmdb' AND part='core' AND cause_ref=? AND state='pending'";
 const films=(await rowsOf(db,`SELECT subject FROM enrichment_signal WHERE ${where} ORDER BY subject`,[CAUSE])).map(row=>row.subject);
 await writeDb.prepare(`UPDATE enrichment_signal SET state='consumed',acked_version=version,cause_digest=NULL,retry_at=NULL WHERE ${where}`).bind(CAUSE).run();
 const left=Number((await rowsOf(db,`SELECT COUNT(*) AS n FROM enrichment_signal WHERE ${where}`,[CAUSE]))[0].n);
 return {operation:'withdraw',complete:left===0,stopped:left===0?null:{reason:'readback_mismatch'},withdrawn:films.length,outstanding:await outstanding(db)};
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
 if(parsed.limit!==undefined&&(!/^[1-9]\d{0,3}$/.test(parsed.limit)||Number(parsed.limit)>MAX_LIMIT))usage();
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
