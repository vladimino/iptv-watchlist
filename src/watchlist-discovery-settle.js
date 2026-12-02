// ADR 0232 decisions 4, 6 and 7, AIR-697. The lawful Discovery owner settles due receipts: bounded, ready-first, no deliberate wait.
// Inert while capture is off or schema is below 59 (the receipt module reports that). No scheduler, no TMDB call, no write to the replay cursor, lap or rest.
// Identity comes from the trusted Letterboxd claim, core metadata from the stored Film metadata, showings from the EXISTING resolver rows and the EXISTING guarded slot insert
// (`assign`). A title lookup selects candidates; it is never proof of absence. Absence needs the generation's Discovery queue proven drained by the caller.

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

const DUE="SELECT a.snapshot_id AS snapshot_id, a.kind AS kind, a.lid AS lid, a.watchlist_version AS version, a.identity AS identity, a.programme_generation AS programme, a.revision AS revision, a.closed_at AS ack_closed_at, a.slot_status AS ack_slot_status, a.breach AS breach, s.closed_at AS slot_closed_at, s.status AS slot_status FROM watchlist_discovery_ack a LEFT JOIN letterboxd_slot s ON s.slot_key=a.slot_key WHERE a.state='pending' AND a.due_at<=? ORDER BY a.due_at, a.watchlist_version, a.kind, a.lid LIMIT ?";

// Pure. The first unknown wins; a typed terminal outcome is only reached when every relevant slot is resolved.
export function decideSettlement({member,identity,metadata,slots,drained}){
 if(!member)return {state:'cancelled',reason:'removed'};
 if(identity.verdict==='ambiguous')return {state:'pending',reason:'identity_ambiguous'};
 if(identity.verdict!=='found')return {state:'pending',reason:'identity_unresolved'};
 if(metadata!=='ready')return {state:'pending',reason:'metadata_pending',identity:identity.filmId};
 if(slots.unknown>0)return {state:'pending',reason:'showings_unknown',identity:identity.filmId,metadataState:'ready',servingState:'unknown'};
 if(slots.resolved>0)return {state:'settled',reason:null,identity:identity.filmId,metadataState:'ready',servingState:slots.assigned>0?'ready':'absent'};
 // No candidate resolved to a showing. Absent only with proven coverage; an empty lookup alone is unknown.
 if(drained===true)return {state:'settled',reason:null,identity:identity.filmId,metadataState:'ready',servingState:'absent'};
 return {state:'pending',reason:'showings_unknown',identity:identity.filmId,metadataState:'ready',servingState:'unknown'};
}

async function isMember(db,lid){
 return Boolean(await one(db,"SELECT 1 AS n FROM watchlist_current c JOIN watchlist_snapshot s ON s.version=c.version JOIN watchlist_member m ON m.snapshot_id=s.snapshot_id WHERE c.id=1 AND m.lid=? LIMIT 1",[lid]));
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
 if(!row)return {ready:false,year:null};
 let genres=[];
 try{genres=JSON.parse(row.genres_json);}catch{genres=[];}
 const ready=positive(row.year)&&positive(row.runtime)&&nonBlank(row.synopsis)&&nonBlank(row.poster)&&nonBlank(row.url)&&Array.isArray(genres)&&genres.length>0&&genres.every(nonBlank);
 return {ready,year:positive(row.year)?row.year:null};
}

// Trusted title, aliases and localizations of the Film, normalized by the caller's rule.
async function titleKeys(db,filmId,normalize){
 const values=[
  (await one(db,'SELECT original_title AS value FROM film WHERE id=?',[filmId]))?.value,
  ...(await many(db,'SELECT value FROM film_alias WHERE film_id=?',[filmId])).map(row=>row.value),
  ...(await many(db,'SELECT value FROM film_localization_source WHERE film_id=?',[filmId])).map(row=>row.value),
 ];
 return [...new Set(values.filter(nonBlank).map(value=>normalize(value)).filter(nonBlank))].slice(0,40);
}

// The bounded candidate lookup of decision 6. It selects active observations of the pinned generation by normalized title and, when both years are known, equal year.
// It scans the active residence once per ready Film, at most SETTLE_SLICE per chunk; an index would be an optimization behind its own migration gate.
async function candidates(db,programme,keys,year){
 if(!keys.length)return [];
 const marks=keys.map(()=>'?').join(',');
 return many(db,"SELECT o.observation_key AS key, o.year AS year, d.status AS status, d.media_kind AS media_kind, d.film_id AS film_id FROM discovery_observation o LEFT JOIN discovery_decision d ON d.observation_key=o.observation_key WHERE o.source_key='active' AND o.residence='active' AND o.seen_in_latest=1 AND o.programme_run_id=? AND o.normalized_title IN ("+marks+") AND (o.year IS NULL OR ? IS NULL OR o.year=?)",[programme,...keys,year,year]);
}

const ASSIGNED_OUTCOMES=new Set(['assigned','present']);
const RESOLVED_SKIPS=new Set(['evidence_drift','slot_taken','slot_absent','film_absent']);

// Every verified candidate of this Film goes through the existing guarded assignment. A candidate resolved to another Film is not ours. A candidate with no verified decision is unknown.
async function resolveShowings(db,filmId,found,assign){
 const tally={assigned:0,resolved:0,unknown:0};
 for(const item of found){
  if(item.status==='verified'&&item.media_kind==='movie'&&item.film_id&&item.film_id!==filmId)continue;
  if(item.status!=='verified'||item.media_kind!=='movie'||item.film_id!==filmId){tally.unknown++;continue;}
  let result;
  try{result=await assign(item.key);}catch{tally.unknown++;continue;}
  if(!result||result.reason==='stale_run'||result.reason==='decision_changed'||result.reason==='observation_inactive'){tally.unknown++;continue;}
  const assigned=Object.entries(result.outcomes||{}).some(([name,count])=>ASSIGNED_OUTCOMES.has(name)&&count>0);
  const skippedUnknown=(result.skipped||[]).some(skip=>!RESOLVED_SKIPS.has(skip.reason));
  if(skippedUnknown){tally.unknown++;continue;}
  tally.resolved++;
  if(assigned)tally.assigned++;
 }
 return tally;
}

// Settles at most `limit` due receipts. A receipt that is not ready is rescheduled with a durable due time and never blocks a later ready one. Never throws.
export async function settleReadyReceipts(source,{leaseId,programmeGeneration,normalize,assign,drained=false,clock=Date.now,limit=SETTLE_SLICE}={}){
 const db=database(source);
 const out={ok:true,settled:0,cancelled:0,pending:0,refused:0};
 try{
  const schema=await readAckSchema(source);
  if(!schema.ok)return schema;
  if(!schema.present)return {ok:true,outcome:'absent',...out};
  if(typeof leaseId!=='string'||!leaseId||typeof programmeGeneration!=='string'||!programmeGeneration||typeof normalize!=='function'||typeof assign!=='function')return {ok:false,reason:'shape'};
  const wake=await one(db,"SELECT mode FROM watchlist_discovery_wake WHERE id=1");
  if(wake?.mode!=='capture')return {ok:true,outcome:'off',...out};
  const due=await many(db,DUE,[iso(clock()),Math.max(1,Math.min(25,Number(limit)||SETTLE_SLICE))]);
  for(const row of due){
   const now=clock();
   let revision=Number(row.revision),identity=row.identity,programme=row.programme;
   const write=async fields=>{
    const result=await acknowledgeChange(source,{snapshotId:row.snapshot_id,kind:row.kind,lid:row.lid,version:Number(row.version),programmeGeneration,expectedIdentity:identity,expectedProgramme:programme,expectedRevision:revision,...fields},{leaseId,now:clock()});
    if(result.ok){revision+=1;identity=fields.identity??identity;programme=programmeGeneration;}
    return result;
   };
   const closedAt=row.ack_closed_at||row.slot_closed_at||null;
   const breach=closedAt&&now-Date.parse(closedAt)>SETTLE_CEILING_MS?'ceiling':null;
   const retry=(reason,extra={})=>write({state:'pending',dueAt:iso(now+SETTLE_RETRY_MS),reason,breach,identity:extra.identity??identity,metadataState:extra.metadataState??null,servingState:extra.servingState??null});
   // A pending receipt of an earlier generation is carried to the pinned one (decision 5). The same call also retries it.
   let result;
   if(row.kind==='removed'){result=await write({state:'cancelled',reason:'removal',identity:null});}
   else{
    const member=await isMember(db,row.lid);
    const found=member?await resolveIdentity(db,row.lid):{verdict:'unresolved'};
    const meta=member&&found.verdict==='found'?await metadataReady(db,found.filmId):{ready:false,year:null};
    let slots={assigned:0,resolved:0,unknown:0};
    if(member&&found.verdict==='found'&&meta.ready){
     const keys=await titleKeys(db,found.filmId,normalize);
     slots=await resolveShowings(db,found.filmId,await candidates(db,programmeGeneration,keys,meta.year),assign);
    }
    const decision=decideSettlement({member,identity:found,metadata:meta.ready?'ready':'pending',slots,drained});
    if(decision.state==='cancelled')result=await write({state:'cancelled',reason:decision.reason,identity:null});
    else if(decision.state==='settled'&&closedAt&&(row.ack_slot_status||row.slot_status)&&(row.slot_status==='finished'||row.ack_slot_status==='finished'))result=await write({state:'settled',identity:decision.identity,metadataState:decision.metadataState,servingState:decision.servingState,breach,reason:null});
    else result=await retry(decision.state==='settled'?'slot_unfinished':decision.reason,decision);
   }
   if(!result.ok){out.refused++;break;}
   if(result.ok&&row.kind==='removed')out.cancelled++;
   else if(result.ok){
    const stored=await one(db,'SELECT state FROM watchlist_discovery_ack WHERE snapshot_id=? AND kind=? AND lid=? AND watchlist_version=?',[row.snapshot_id,row.kind,row.lid,Number(row.version)]);
    if(stored?.state==='settled')out.settled++;else if(stored?.state==='cancelled')out.cancelled++;else out.pending++;
   }
  }
  return out;
 }catch{return {ok:false,reason:'unavailable',...out};}
}
