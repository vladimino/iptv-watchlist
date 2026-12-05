// ADR 0232 decisions 4, 6 and 7, AIR-697. The lawful Discovery owner settles due receipts: bounded, ready-first, no deliberate wait.
// Inert while capture is off or schema is below 59 (the receipt module reports that). No scheduler, no TMDB call, no write to the replay cursor, lap or rest.
// This slice settles identity, stored metadata and the occurrence rules. It settles SHOWINGS only from a coverage the caller proves: `candidatesFor` is the seam of the next slice (the indexed,
// bounded candidate path and the existing resolver). Without it every added receipt stays pending (`coverage_pending`), because a title scan is not a bounded path (decision 6) and an empty
// or partial lookup is never proof of availability or absence. Nothing here infers a showing from `film_absent`.

import {readAckSchema, acknowledgeChange} from './watchlist-discovery-ack.js';

// An unresolved receipt keeps a real due time so the ordinary tick retries it. Interim and non-permanent: nothing here waits on it, a ready receipt is settled in the same chunk.
export const SETTLE_RETRY_MS=60000;
// ADR 0232 decision 6: ten minutes from the closed slot is the ceiling. A receipt that is still pending after it carries a typed breach and is never reported as success.
export const SETTLE_CEILING_MS=600000;
export const SETTLE_SLICE=5;

const iso=ms=>new Date(ms).toISOString();
const database=source=>source&&typeof source.prepare==='function'?source:(source?.DB&&typeof source.DB.prepare==='function'?source.DB:null);
const one=async(db,sql,params=[])=>db.prepare(sql).bind(...params).first();
const many=async(db,sql,params=[])=>{const out=await db.prepare(sql).bind(...params).all();return out?.results??[];};
const nonBlank=value=>typeof value==='string'&&value.trim().length>0;
const positive=value=>Number.isInteger(value)&&value>0;

const DUE="SELECT a.snapshot_id AS snapshot_id, a.kind AS kind, a.lid AS lid, a.watchlist_version AS version, a.identity AS identity, a.programme_generation AS programme, a.revision AS revision, a.closed_at AS ack_closed_at, a.slot_status AS ack_slot_status, s.closed_at AS slot_closed_at, s.status AS slot_status FROM watchlist_discovery_ack a LEFT JOIN letterboxd_slot s ON s.slot_key=a.slot_key WHERE a.state='pending' AND a.due_at<=? ORDER BY a.due_at, a.watchlist_version, a.kind, a.lid LIMIT ?";

// Pure. The first unknown wins. Showings settle only from positive evidence of a complete coverage: an assigned or already held showing, or an absence the coverage itself proved.
export function decideSettlement({occurrence,identity,metadata,coverage,tally}){
 if(occurrence!=='live')return {state:'cancelled',reason:occurrence};
 if(identity.verdict==='ambiguous')return {state:'pending',reason:'identity_ambiguous'};
 if(identity.verdict!=='found')return {state:'pending',reason:'identity_unresolved'};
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
 const claims=await many(db,"SELECT film_id, trusted, conflicting FROM film_external_id WHERE scheme='letterboxd' AND value=?",[lid]);
 if(!claims.length)return {verdict:'unresolved'};
 if(claims.some(claim=>claim.conflicting===1)||claims.filter(claim=>claim.trusted===1).length>1)return {verdict:'ambiguous'};
 const trusted=claims.find(claim=>claim.trusted===1);
 if(!trusted)return {verdict:'unresolved'};
 const redirect=await one(db,'SELECT to_film_id FROM film_redirect WHERE from_id=?',[trusted.film_id]);
 return {verdict:'found',filmId:redirect?.to_film_id||trusted.film_id};
}

// Core metadata: year, runtime, synopsis, poster, url and genres, each usable by the same rule as the Film readiness contract. Anything else is not ready, never proved absent here.
async function metadataReady(db,filmId){
 const row=await one(db,'SELECT year, runtime, synopsis, poster, url, genres_json FROM film_metadata WHERE film_id=?',[filmId]);
 if(!row)return false;
 let genres=[];
 try{genres=JSON.parse(row.genres_json);}catch{genres=[];}
 return positive(row.year)&&positive(row.runtime)&&nonBlank(row.synopsis)&&nonBlank(row.poster)&&nonBlank(row.url)&&Array.isArray(genres)&&genres.length>0&&genres.every(nonBlank);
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

async function resolveShowings(filmId,keys,assign){
 const tally={positive:0,resolved:0,unknown:0};
 for(const key of keys){
  let result;
  try{result=await assign(key,filmId);}catch{tally.unknown++;continue;}
  const kind=classifyAssignment(result);
  if(kind==='positive'){tally.positive++;tally.resolved++;}
  else if(kind==='not_ours')tally.resolved++;
  else tally.unknown++;
 }
 return tally;
}

// Settles at most `limit` due receipts. A receipt that is not ready is rescheduled with a durable due time and never blocks a later ready one. Never throws; a failure keeps its reason and the progress so far.
export async function settleReadyReceipts(source,{leaseId,programmeGeneration,assign,candidatesFor=null,clock=Date.now,limit=SETTLE_SLICE}={}){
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
  for(const row of due){
   const now=clock();
   let revision=Number(row.revision),identity=row.identity,programme=row.programme;
   // The immutable receipt contract (migration 0059): a stored identity is never changed or cleared, and a terminal transition keeps the stored programme generation. So a terminal write of a receipt pinned
   // to an earlier generation is preceded by a lawful pending re-pin, and every write carries the stored identity unless it binds one for the first time.
   const send=async fields=>{
    const result=await acknowledgeChange(source,{snapshotId:row.snapshot_id,kind:row.kind,lid:row.lid,version:Number(row.version),programmeGeneration,expectedIdentity:identity,expectedProgramme:programme,expectedRevision:revision,...fields},{leaseId,now:clock()});
    if(result.ok){revision+=1;identity=fields.identity??identity;programme=programmeGeneration;}
    return result;
   };
   const write=async fields=>{
    if(fields.state!=='pending'&&programme!==programmeGeneration){
     const pinned=await send({state:'pending',dueAt:iso(clock()),reason:'repinned',identity});
     if(!pinned.ok)return pinned;
    }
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
    const moved=occurrence==='live'&&identity!==null&&found.verdict==='found'&&found.filmId!==identity;
    const ready=!moved&&occurrence==='live'&&found.verdict==='found'?await metadataReady(db,found.filmId):false;
    let coverage={provided:false},tally=null,nextDueMs=null;
    if(ready&&typeof candidatesFor==='function'){
     let cov=null;
     try{cov=await candidatesFor(found.filmId,{programmeGeneration});}catch{cov=null;}
     if(cov&&cov.complete===true&&Array.isArray(cov.keys)){
      coverage={provided:true,complete:true,absentProven:cov.absentProven===true};
      tally=await resolveShowings(found.filmId,cov.keys,assign);
      // Candidates the resolver has not verified for this Film are unknown, never absence; a showing the generation already holds is positive evidence (the authoritative D1 rows).
      tally.unknown+=Number.isInteger(cov.unresolved)&&cov.unresolved>0?cov.unresolved:0;
      if(cov.held===true){tally.positive++;tally.resolved++;}
      if(Number.isFinite(cov.nextDueMs))nextDueMs=cov.nextDueMs;
     }else coverage={provided:true,complete:false};
    }
    let decision=decideSettlement({occurrence,identity:found,metadata:ready?'ready':'pending',coverage,tally});
    // A trusted claim that moved after an identity was bound is never written over the receipt: it stays pending, typed, with the stored identity, until an owner-reviewed path decides.
    if(moved)decision={state:'pending',reason:'identity_changed',identity};
    if(decision.state==='cancelled'){expected='cancelled';result=await write({state:'cancelled',reason:decision.reason});}
    else if(decision.state==='settled'&&closedAt&&finished){expected='settled';result=await write({state:'settled',identity:decision.identity,metadataState:decision.metadataState,servingState:decision.servingState,breach,reason:null,occurrenceLive:true,identityLive:true,servingGuard:decision.servingState==='ready'?{filmId:decision.identity}:null});}
    else{expected='pending';result=await write({state:'pending',dueAt:iso(Math.max(now+SETTLE_RETRY_MS,nextDueMs||0)),reason:decision.state==='settled'?'slot_unfinished':decision.reason,breach,identity:decision.identity??identity,metadataState:decision.metadataState??null,servingState:decision.servingState??null});}
   }
   if(!result.ok){out.refused++;if(result.reason==='conflict')continue;return {...out,ok:false,reason:result.reason};}
   out[expected]++;
  }
  return {...out,ok:true};
 }catch{return {...out,ok:false,reason:'unavailable'};}
}
