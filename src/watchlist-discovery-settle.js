// ADR 0232 decisions 4, 6 and 7, AIR-743 (S13). The lawful Discovery owner settles due receipts: bounded, ready-first, no deliberate wait.
// Inert while capture is off or the acknowledgement objects are absent (the receipt module reports that). No scheduler, no TMDB call, no write to the replay cursor, lap or rest.
// Identity, stored metadata and the occurrence rules settle from stored state. SHOWINGS settle only from a coverage the caller proves. The chunk passes `lookupCoverage`;
// without a caller every added receipt stays pending (`coverage_pending`), because a title scan is not a bounded path (decision 6) and an empty
// or partial lookup is never proof of availability or absence. Nothing here infers a showing from `film_absent`.

import {notRemoved,removalAware} from './film-removal-sql.js';
import {readSchemaFact} from './schema-fact.js';
import {readAckSchema, acknowledgeChange, withAckSchemaScope} from './watchlist-discovery-ack.js';
import {currentShowingProof} from './watchlist-discovery-coverage.js';
import {usableCoreField, usableCoreReadiness} from './film-readiness.js';
import {anchorDigest, applicableSources, computeAnchors} from './catalog-enrichment-plan.js';

// An unresolved receipt keeps a real due time so the ordinary tick retries it. Interim and non-permanent: nothing here waits on it, a ready receipt is settled in the same chunk.
export const SETTLE_RETRY_MS=60000;
// ADR 0232 decision 6: ten minutes from the closed slot is the ceiling. A receipt that is still pending after it carries a typed breach and is never reported as success.
export const SETTLE_CEILING_MS=600000;
export const SETTLE_SLICE=5;

const iso=ms=>new Date(ms).toISOString();
const database=source=>source&&typeof source.prepare==='function'?source:(source?.DB&&typeof source.DB.prepare==='function'?source.DB:null);
const one=async(db,sql,params=[])=>db.prepare(sql).bind(...params).first();
const many=async(db,sql,params=[])=>{const out=await db.prepare(sql).bind(...params).all();return out?.results??[];};
const DUE="SELECT a.snapshot_id AS snapshot_id, a.kind AS kind, a.lid AS lid, a.watchlist_version AS version, a.identity AS identity, a.programme_generation AS programme, a.revision AS revision, a.closed_at AS ack_closed_at, a.slot_status AS ack_slot_status, s.closed_at AS slot_closed_at, s.status AS slot_status FROM watchlist_discovery_ack a LEFT JOIN letterboxd_slot s ON s.slot_key=a.slot_key WHERE a.state='pending' AND a.due_at<=? ORDER BY a.due_at, a.watchlist_version, a.kind, a.lid LIMIT ?";

// Pure. The first unknown wins. Showings settle only from positive evidence of a complete coverage: an assigned or already held showing, or an absence the coverage itself proved (ADR 0278: an unreleased Film).
export function decideSettlement({occurrence,identity,metadata,coverage,tally}){
 if(occurrence!=='live')return {state:'cancelled',reason:occurrence};
 if(identity.verdict==='ambiguous')return {state:'pending',reason:'identity_ambiguous'};
 if(identity.verdict!=='found')return {state:'pending',reason:'identity_unresolved'};
 if(metadata==='typed_absence')return {state:'pending',reason:'typed_absence',identity:identity.filmId};
 if(metadata!=='ready')return {state:'pending',reason:'metadata_pending',identity:identity.filmId};
 const wait=reason=>({state:'pending',reason,identity:identity.filmId,metadataState:'ready',servingState:'unknown'});
 if(!coverage?.provided)return wait('coverage_pending');
 if(coverage.complete!==true)return wait('coverage_incomplete');
 if(!tally||tally.unknown>0)return wait('showings_unknown');
 if(tally.positive>0)return {state:'settled',reason:null,identity:identity.filmId,metadataState:'ready',servingState:'ready'};
 if(coverage.absentProven===true)return {state:'settled',reason:null,identity:identity.filmId,metadataState:'ready',servingState:'absent'};
 return wait('showings_unknown');
}

// Exact occurrence. A later change or receipt of the same lid supersedes this one (add v1, remove v2, re-add v3: v1 is superseded and never settles on v3's membership); the later occurrence has its own
// receipt. Without a later one, the lid must still be a member of the current snapshot, otherwise it was removed.
async function occurrenceOf(db,row){
 const later=await one(db,"SELECT 1 AS n FROM watchlist_discovery_ack WHERE lid=? AND watchlist_version>? UNION ALL SELECT 1 AS n FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id WHERE c.lid=? AND s.version>? LIMIT 1",[row.lid,Number(row.version),row.lid,Number(row.version)]);
 if(later)return 'superseded';
 const member=await one(db,"SELECT 1 AS n FROM watchlist_current c JOIN watchlist_snapshot s ON s.version=c.version JOIN watchlist_member m ON m.snapshot_id=s.snapshot_id WHERE c.id=1 AND m.lid=? LIMIT 1",[row.lid]);
 return member?'live':'removed';
}

// The trusted Letterboxd claim of a lid, followed through at most one redirect. A conflicting claim is ambiguity, a missing one is unresolved.
async function resolveIdentity(db,lid){
 const claims=await removalAware(sql=>many(db,sql("SELECT e.film_id AS film_id, e.trusted AS trusted, e.conflicting AS conflicting, NOT "+notRemoved('e.film_id')+" AS removed FROM film_external_id e WHERE e.scheme='letterboxd' AND e.value=?"),[lid]));
 if(!claims.length)return {verdict:'unresolved'};
 if(claims.some(claim=>claim.conflicting===1)||claims.filter(claim=>claim.trusted===1).length>1)return {verdict:'ambiguous'};
 const trusted=claims.find(claim=>claim.trusted===1);
 if(!trusted)return {verdict:'unresolved'};
 const redirect=await removalAware(sql=>one(db,sql('SELECT r.to_film_id AS to_film_id, NOT '+notRemoved('r.to_film_id')+' AS removed FROM film_redirect r WHERE r.from_id=?'),[trusted.film_id]));
 return {verdict:'found',filmId:redirect?.to_film_id||trusted.film_id,removed:Number(redirect?redirect.removed:trusted.removed)===1};
}

// Usable core metadata is ADR 0244 decision 7 (`usableCoreReadiness`), not a count of nonempty columns. The facts are the same indexed rows the enrichment drain reads, keyed by `film.id`.
// A terminal `core` part with one usable field is ready; populated fields without a terminal core are not; a typed source absence is reported as itself. The pin is the exact read-set the commit fence re-checks.
const CORE_NAMES=['year','runtime','synopsis','poster','url','genres'];
const PROBE_SQL="SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_show' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%' AND sql LIKE '%canonical_film_id%')+(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_stage_row' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%') AS n";
async function typedAbsent(rows,anchors){
 try{
  const computed=computeAnchors(anchors||[]);
  const sources=applicableSources(computed).filter(source=>source!=='wikidata');
  if(!sources.length)return new Set();
  const digest=await anchorDigest(computed);
  let common=null;
  for(const source of sources){
   const row=rows.find(item=>item.source===source&&(item.status==='complete'||item.status==='complete_with_gaps'));
   if(!row||row.digest!==digest)return new Set();
   let absent;try{absent=typeof row.absent==='string'?JSON.parse(row.absent):row.absent;}catch{return new Set();}
   if(!Array.isArray(absent))return new Set();
   common=common===null?new Set(absent):new Set([...common].filter(name=>absent.includes(name)));
  }
  return common||new Set();
 }catch{return new Set();}
}
function fieldsOf(meta,absent){
 const out={};
 const unproved=name=>absent.has(name)?{status:'absent',typedAbsence:true}:{status:'unknown'};
 for(const name of ['year','runtime','synopsis','poster','url']){const value=meta?.[name];out[name]=value===null||value===undefined?unproved(name):{status:'present',value};}
 let genres;try{genres=meta?JSON.parse(meta.genres_json):null;}catch{genres=undefined;}
 out.genres=genres===undefined?{status:'unknown'}:genres===null?unproved('genres'):{status:'present',value:genres};
 return out;
}
async function readCore(db,filmId){
 const [alias,coreRows,meta,anchorRows]=await Promise.all([
  one(db,"SELECT 1 AS n FROM film_external_id WHERE film_id=? AND trusted=1 AND conflicting=0 AND scheme IN ('tmdb','tmdb_tv','letterboxd') LIMIT 1",[filmId]),
  many(db,"SELECT source, slot, status, updated_at, json_extract(film_json,'$.coverage.anchorDigest') AS coverage_digest, json_extract(film_json,'$.coverage.absent') AS coverage_absent, json_extract(film_json,'$.refresh') AS refresh FROM catalog_enrichment_state WHERE part='core' AND film_id=?",[filmId]),
  one(db,'SELECT year, runtime, synopsis, poster, url, genres_json FROM film_metadata WHERE film_id=?',[filmId]),
  many(db,"SELECT e.scheme AS scheme, e.value AS value, e.trusted AS trusted, e.conflicting AS conflicting, EXISTS (SELECT 1 FROM film_external_id o WHERE o.scheme=e.scheme AND o.value=e.value AND o.trusted=1 AND o.film_id<>e.film_id) AS other_owner, EXISTS (SELECT 1 FROM tmdb_retirement_decision r WHERE e.scheme='tmdb' AND r.film_id=e.film_id AND r.movie_id=e.value AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)) AS retired FROM film_external_id e WHERE e.film_id=? AND e.scheme IN ('tmdb','tmdb_tv','letterboxd') AND e.trusted=1",[filmId]),
 ]);
 const rows=coreRows.map(row=>({source:row.source,slot:Number(row.slot),status:row.status,updatedAt:row.updated_at,digest:row.coverage_digest,absent:row.coverage_absent}));
 const fields=fieldsOf(meta,await typedAbsent(rows,anchorRows.map(row=>({scheme:row.scheme,value:row.value,trusted:row.trusted,conflicting:row.conflicting,otherOwner:!!row.other_owner,retired:!!row.retired}))));
 const counted=rows.filter(row=>row.status!=='not_applicable');
 // ADR 0338: a refresh reopening counts as an earned core; the pin below keeps the stored status
 const earned=counted.map((row,index)=>Number(coreRows.filter(item=>item.status!=='not_applicable')[index].refresh)===1?{...row,status:'complete'}:row);
 const terminal=earned.filter(row=>row.status==='complete'||row.status==='complete_with_gaps');
 const typedAll=CORE_NAMES.every(name=>fields[name]?.typedAbsence===true);
 const usable=CORE_NAMES.some(name=>fields[name]?.status==='present'&&usableCoreField(name,fields[name].value));
 const state=usableCoreReadiness({stableAlias:!!alias,core:{rows:(usable||typedAll)&&terminal.length?terminal:earned},fields}).state;
 const pin={year:meta?.year??null,runtime:meta?.runtime??null,synopsis:meta?.synopsis??null,poster:meta?.poster??null,url:meta?.url??null,genresJson:meta?.genres_json??null,coreCount:counted.length,coreJson:JSON.stringify(counted.map(row=>({source:row.source,slot:row.slot,status:row.status,updatedAt:row.updatedAt})))};
 return {state,pin};
}

// Positive evidence only. `assigned` and `present` are showings of this Film (the guard is bound to the Film the candidate was selected for). `slot_taken` and `evidence_drift` are the guard's own
// proof that this slot is not this Film's showing. Everything else, `film_absent` included, and an empty or malformed result, is unknown.
const POSITIVE=['assigned','present'];
const NOT_OURS=new Set(['evidence_drift','slot_taken']);
export function classifyAssignment(result){
 if(!result||typeof result!=='object'||!result.outcomes||typeof result.outcomes!=='object'||!Array.isArray(result.skipped))return 'unknown';
 if(result.reason!==null&&result.reason!==undefined)return 'unknown';
 if(result.skipped.some(skip=>!NOT_OURS.has(skip?.reason)))return 'unknown';
 if(POSITIVE.some(name=>Number(result.outcomes[name])>0))return 'positive';
 return result.skipped.length>0?'not_ours':'unknown';
}

async function resolveShowings(filmId,keys,assign,shouldStop){
 const tally={positive:0,resolved:0,unknown:0};
 for(const key of keys){
  if(typeof shouldStop==='function'&&shouldStop())return {tally,stopped:true};
  let result;
  try{result=await assign(key,filmId);}catch{tally.unknown++;continue;}
  if(result?.reason==='stopped')return {tally,stopped:true};
  const kind=classifyAssignment(result);
  if(kind==='positive'){tally.positive++;tally.resolved++;}
  else if(kind==='not_ours')tally.resolved++;
  else tally.unknown++;
 }
 if(typeof shouldStop==='function'&&shouldStop())return {tally,stopped:true};
 return {tally};
}

// Settles at most `limit` due receipts. A receipt that is not ready is rescheduled with a durable due time and never blocks a later ready one. Never throws; a failure keeps its reason and the progress so far.
export async function settleReadyReceipts(source,{leaseId,programmeGeneration,assign,candidatesFor=null,clock=Date.now,limit=SETTLE_SLICE,shouldStop=null,beforeUnit=null,timedCommit=null,binding=null}={}){
 source=withAckSchemaScope(source);
 const db=database(source);
 const out={settled:0,cancelled:0,pending:0,refused:0};
 try{
  const schema=await readAckSchema(source);
  if(!schema.ok)return {...out,...schema};
  if(!schema.present)return {...out,ok:true,outcome:'absent'};
  if(typeof leaseId!=='string'||!leaseId||typeof programmeGeneration!=='string'||!programmeGeneration||typeof assign!=='function')return {...out,ok:false,reason:'shape'};
  const wake=await one(db,"SELECT mode FROM watchlist_discovery_wake WHERE id=1");
  if(wake?.mode!=='capture')return {...out,ok:true,outcome:'off'};
  const due=await many(db,DUE,[iso(clock()),Math.max(1,Math.min(25,Number(limit)||SETTLE_SLICE))]);
  // Fail closed: without the typed columns no receipt is judged or settled.
  if((await readSchemaFact(db,'published_epg.source_refs',async()=>Number((await one(db,PROBE_SQL))?.n),n=>n===2))!==2)return {...out,ok:false,reason:'source_refs_absent'};
  for(const row of due){
   if(typeof shouldStop==='function'&&shouldStop())break;
   if(typeof beforeUnit==='function')await beforeUnit();
   const now=clock();
   let revision=Number(row.revision),identity=row.identity,programme=row.programme;
   // The immutable receipt contract (migration 0059): a stored identity is never changed or cleared, and a terminal transition keeps the stored programme generation. So a terminal write of a receipt pinned
   // to an earlier generation is preceded by a lawful pending re-pin, and every write carries the stored identity unless it binds one for the first time.
   const send=async fields=>{
    const result=await acknowledgeChange(source,{snapshotId:row.snapshot_id,kind:row.kind,lid:row.lid,version:Number(row.version),programmeGeneration,expectedIdentity:identity,expectedProgramme:programme,expectedRevision:revision,...fields},{leaseId,now:clock(),shouldStop,timedCommit,beforeBatch:beforeUnit});
    if(result.ok){revision+=1;identity=fields.identity??identity;programme=programmeGeneration;}
    return result;
   };
   const halted=()=>typeof shouldStop==='function'&&shouldStop();
   const write=async fields=>{
    if(halted())return {ok:false,reason:'stopped'};
    if(fields.state!=='pending'&&programme!==programmeGeneration){
     const pinned=await send({state:'pending',dueAt:iso(clock()),reason:'repinned',identity});
     if(!pinned.ok)return pinned;
     if(halted())return {ok:false,reason:'stopped'};
    }
    if(halted())return {ok:false,reason:'stopped'};
    return send({...fields,identity:identity??fields.identity??null});
   };
   const closedAt=row.ack_closed_at||row.slot_closed_at||null;
   const finished=row.slot_status==='finished'||row.ack_slot_status==='finished';
   const breach=closedAt&&now-Date.parse(closedAt)>SETTLE_CEILING_MS?'ceiling':null;
   let result,expected;
   if(row.kind==='removed'){expected='cancelled';result=await write({state:'cancelled',reason:'removal'});}
   else{
    const occurrence=await occurrenceOf(db,row);
    const found=occurrence==='live'?await resolveIdentity(db,row.lid):{verdict:'unresolved'};
    // A trusted claim that moved after an identity was bound is detected BEFORE any metadata, coverage or assignment work: nothing is assigned for a Film the receipt no longer names.
    // ADR 0311: a removed Film that returns to the Watchlist keeps its membership and gets no Discovery work: the receipt ends here, so it is not asked again every minute.
    if(found.removed){expected='cancelled';result=await write({state:'cancelled',reason:'film_removed'});}
    else{
    const moved=occurrence==='live'&&identity!==null&&found.verdict==='found'&&found.filmId!==identity;
    let core=null;
    if(!moved&&occurrence==='live'&&found.verdict==='found'){
     if(typeof shouldStop==='function'&&shouldStop())break;
     try{core=await readCore(db,found.filmId);}catch{core={state:'unsettled',pin:null};}
    }
    const metadata=core?.state==='ready'?'ready':core?.state==='typed_absence'?'typed_absence':'pending';
    let coverage={provided:false},tally=null,nextDueMs=null,cov=null;
    if(metadata==='ready'&&typeof candidatesFor==='function'){
     if(typeof shouldStop==='function'&&shouldStop())break;
     try{cov=await candidatesFor(found.filmId,{programmeGeneration});}catch{cov=null;}
     if(cov?.reason==='stopped'||halted())break;
     if(cov&&cov.complete===true&&Array.isArray(cov.keys)){
      coverage={provided:true,complete:true,absentProven:cov.absentProven===true};
      const shown=await resolveShowings(found.filmId,cov.keys,assign,shouldStop);
      tally=shown.tally;
      if(shown.stopped||halted())break;
      // Candidates the resolver has not verified for this Film are unknown, never absence; for an unreleased Film (ADR 0278) they cannot be its showing. A held row the binder does not prove is unknown for every Film.
      // A showing the generation already holds is the assigned side only: it does not complete coverage.
      if(cov.unreleased!==true)tally.unknown+=Number.isInteger(cov.unresolved)&&cov.unresolved>0?cov.unresolved:0;
      if(cov.heldUnverified===true&&tally.positive===0)tally.unknown++;
      if(cov.held===true){tally.positive++;tally.resolved++;}
      if(Number.isFinite(cov.nextDueMs))nextDueMs=cov.nextDueMs;
      // A verified assignment in this chunk is not yet a held row of the lookup. Prove it with the binder after the write, without another title scan, and only settle when that tuple is still current.
      const proved=typeof cov.plan==='string'&&cov.plan&&typeof cov.validitySql==='string'&&cov.validitySql;
      if(tally.positive>0&&!proved){
       if(halted())break;
       let proof=null;
       try{proof=await currentShowingProof(source,{filmId:found.filmId,programmeGeneration,shouldStop,binding});}catch{proof=null;}
       if(proof?.reason==='stopped'||halted())break;
       if(proof?.complete===true&&typeof proof.plan==='string'&&proof.plan&&typeof proof.validitySql==='string')cov={...cov,plan:proof.plan,validitySql:proof.validitySql};
      }
     }else coverage={provided:true,complete:false};
    }
    let decision=decideSettlement({occurrence,identity:found,metadata,coverage,tally});
    // A trusted claim that moved after an identity was bound is never written over the receipt: it stays pending, typed, with the stored identity, until an owner-reviewed path decides.
    if(moved)decision={state:'pending',reason:'identity_changed',identity};
    const canonicalProof=typeof cov?.plan==='string'&&cov.plan&&typeof cov?.validitySql==='string'&&cov.validitySql;
    if(decision.state==='settled'&&decision.servingState==='ready'&&!canonicalProof)decision={state:'pending',reason:'showings_unknown',identity:decision.identity,metadataState:'ready',servingState:'unknown'};
    if(halted())break;
    if(decision.state==='cancelled'){expected='cancelled';result=await write({state:'cancelled',reason:decision.reason});}
    else if(decision.state==='settled'&&closedAt&&finished){expected='settled';result=await write({state:'settled',identity:decision.identity,metadataState:decision.metadataState,servingState:decision.servingState,breach,reason:null,occurrenceLive:true,identityLive:true,servingGuard:decision.servingState==='ready'?{filmId:decision.identity,pin:core?.pin??null,plan:cov.plan,validitySql:cov.validitySql}:null});}
    else{expected='pending';result=await write({state:'pending',dueAt:iso(Math.max(now+SETTLE_RETRY_MS,nextDueMs||0)),reason:decision.state==='settled'?'slot_unfinished':decision.reason,breach,identity:decision.identity??identity,metadataState:decision.metadataState??null,servingState:decision.servingState??null});}
    }
   }
   if(result.reason==='stopped')break;
   if(!result.ok){out.refused++;if(result.reason==='conflict')continue;return {...out,ok:false,reason:result.reason};}
   out[expected]++;
  }
  return {...out,ok:true};
 }catch{return {...out,ok:false,reason:'unavailable'};}
}
