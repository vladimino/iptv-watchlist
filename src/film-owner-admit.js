// ADR 0337 (AIR-1326): the owner's `film_admit` command, TMDB movie ids only. No writer and no queue of its own: what the catalogue holds is read in sets and answered as it is, the other ids are verified
// against a fresh TMDB movie document and admitted by the one bulk admission. Admissions are independent, so a run answers per id and the same confirmed command is repeated until nothing remains.
import {database,many} from './film-person-authority.js';
import {digestOf} from './canonical-digest.js';
import {TMDB_PARALLEL,callBudget,inTmdbGroups,withOneWake} from './call-budget.js';
import {survivorsOf} from './collections-store.js';
import {SYSTEMIC,TMDB_OWNER_PROOF_KIND,admitTmdbMany,ownerProofDigest} from './film-admission-unified.js';
import {checkTmdbMovie} from './film-movie-check.js';
import {removedFilmIds} from './film-removal.js';
import {admissionRoute,readAdmissionAuthority} from './letterboxd-admission-authority.js';
import {ownerPolicyExcludedTmdb as ownerExcluded} from './presented-film-policy.js';

// The manifest bound: it keeps the request under the 64 KiB cap of MCP and the answer under its 512 KiB cap.
export const FILM_ADMIT_MAX=2000;
// One invocation verifies and admits up to these budgets. The item weight is about twice the D1 queries measured for one bulk admission; 7,500 keeps a quarter of one invocation free.
export const FILM_ADMIT_QUERY_BUDGET=7500,FILM_ADMIT_ITEM_QUERIES=140,FILM_ADMIT_TIME_BUDGET_MS=45000;
const TMDB_ID=/^[1-9]\d{0,11}$/;
const TITLE_SHOWN=80;
// A long preview with long titles would pass the 512 KiB answer cap: its titles are then cut shorter. The room left over is for the answer around the items.
const PREVIEW_ITEM_BYTES=480*1024,SHORTER_TITLES=[40,20,10];
const shown=(title,limit=TITLE_SHOWN)=>title&&title.length>limit?title.slice(0,limit)+'…':title;
const fitted=items=>{
 let out=items;
 for(const limit of SHORTER_TITLES){
  if(new TextEncoder().encode(JSON.stringify(out)).length<=PREVIEW_ITEM_BYTES)break;
  out=items.map(item=>item.title?{...item,title:shown(item.title,limit)}:item);
 }
 return out;
};
const listOf=ids=>JSON.stringify(ids);

// The supplied ids once each, in the supplied order.
export const filmAdmitIds=list=>[...new Set(list)];
export const filmAdmitDigest=ids=>digestOf({action:'film_admit',tmdbIds:filmAdmitIds(ids)});

// What D1 says about the ids, by set reads. -> Map id -> {status:'existing',filmId,removed?,by?} | {status:'refused',reason} | {status:'new'}. `by` is the owner command that admitted the Film.
export async function readAdmissionState(env,ids){
 const db=database(env),out=new Map(),movies=[];
 for(const id of ids)if(TMDB_ID.test(id))movies.push(id);else out.set(id,{status:'refused',reason:'not_a_movie_id'});
 if(!movies.length)return out;
 const claims=await many(db,"SELECT e.scheme,e.value,e.film_id,e.trusted,e.conflicting,e.provenance_json FROM json_each(?) j CROSS JOIN film_external_id e ON e.scheme IN ('tmdb','tmdb_dead') AND e.value=j.value",[listOf(movies)]);
 const retired=new Set((await many(db,"SELECT r.movie_id FROM tmdb_retirement_decision r WHERE r.movie_id IN (SELECT value FROM json_each(?)) AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)",[listOf(movies)])).map(row=>String(row.movie_id)));
 const excluded=new Set((await many(db,"SELECT tmdb_id FROM discovery_admission WHERE media_kind='movie' AND state<>'current' AND tmdb_id IN (SELECT value FROM json_each(?))",[listOf(movies)])).map(row=>String(row.tmdb_id)));
 const survivors=await survivorsOf(db,[...new Set(claims.map(row=>row.film_id))]);
 const removed=await removedFilmIds(env,[...new Set([...survivors.values()].filter(Boolean))]);
 for(const id of movies){
  const rows=claims.filter(row=>row.value===id),live=rows.filter(row=>row.scheme==='tmdb');
  const owner=live.length===1&&Number(live[0].trusted)===1&&Number(live[0].conflicting)===0?survivors.get(live[0].film_id):null;
  if(owner){
   let provenance=null;
   try{provenance=JSON.parse(live[0].provenance_json);}catch{/* another writer's claim */}
   out.set(id,{status:'existing',filmId:owner,...(removed.has(owner)?{removed:true}:{}),...(provenance?.source==='owner_manual'?{by:provenance.commandKey}:{})});
  }else if(live.length)out.set(id,{status:'refused',reason:'identity_conflict'});
  else if(rows.length||retired.has(id))out.set(id,{status:'refused',reason:'tmdb_retired'});
  else if(excluded.has(id))out.set(id,{status:'refused',reason:'film_excluded'});
  else if(ownerExcluded(id))out.set(id,{status:'refused',reason:'policy_excluded'});
  else out.set(id,{status:'new'});
 }
 return out;
}
// The stored title and year of Films, for the answers.
async function filmLabels(env,filmIds){
 if(!filmIds.length)return new Map();
 return new Map((await many(database(env),'SELECT f.id,f.original_title AS title,m.year FROM film f LEFT JOIN film_metadata m ON m.film_id=f.id WHERE f.id IN (SELECT value FROM json_each(?))',[listOf(filmIds)])).map(row=>[row.id,{title:shown(row.title),year:row.year??null}]));
}
const admissionOpen=async env=>admissionRoute(await readAdmissionAuthority(env))==='d1';

// Read only. Each id with what stands now; a new one also with the title and year TMDB answers. An id the time budget did not reach is `unverified`: nothing is promised about it.
export async function previewFilmAdmission(env,{tmdbIds},{readMovie,timeBudget=env.FILM_ADMIT_TIME_BUDGET_MS??FILM_ADMIT_TIME_BUDGET_MS}){
 const ids=filmAdmitIds(tmdbIds),state=await readAdmissionState(env,ids),started=Date.now();
 const labels=await filmLabels(env,ids.map(id=>state.get(id).filmId).filter(Boolean));
 const read=new Map(),fresh=ids.filter(id=>state.get(id).status==='new');
 for(let at=0;at<fresh.length&&(!at||Date.now()-started<timeBudget);at+=TMDB_PARALLEL)
  await inTmdbGroups(fresh.slice(at,at+TMDB_PARALLEL),async id=>read.set(id,await checkTmdbMovie(env,id,readMovie)));
 const items=ids.map(id=>{
  const {status,filmId,removed,reason}=state.get(id);
  if(status==='existing')return {tmdbId:id,status,filmId,...(removed?{removed}:{}),...labels.get(filmId)};
  if(status==='refused')return {tmdbId:id,status,reason};
  const checked=read.get(id);
  if(!checked)return {tmdbId:id,status:'unverified'};
  if(checked.title)return {tmdbId:id,status:'new',title:shown(checked.title),year:checked.year};
  return checked.pending?{tmdbId:id,status:'unavailable',reason:checked.pending}:{tmdbId:id,status:'refused',reason:checked.reason};
 });
 return {admission:await admissionOpen(env)?'open':'closed',requested:tmdbIds.length,totals:totalsOf(items),items:fitted(items)};
}
const totalsOf=items=>items.reduce((out,item)=>({...out,[item.status??item.outcome]:(out[item.status??item.outcome]??0)+1}),{});

// The result of one admitted input.
function admittedOutcome(out){
 if(out.outcome==='admitted')return {outcome:'admitted',filmId:out.id};
 if((out.outcome==='present'||out.outcome==='attached')&&out.id)return {outcome:'already_exists',filmId:out.id};
 if(out.outcome==='conflict'||out.outcome==='refused')return {outcome:'refused',reason:out.reason||out.outcome};
 if(out.outcome==='unknown')return {outcome:'unknown',reason:out.reason||out.errorClass||'unknown'};
 return {outcome:'temporary',reason:out.errorClass||out.reason||out.outcome};
}
// The facts of the read document the proof binds: the stable ones, so a repeated read of an unchanged movie gives the same proof.
const documentDigest=movie=>digestOf({id:String(movie.id),originalTitle:movie.original_title??null,title:movie.title??null,releaseDate:movie.release_date??null,runtime:movie.runtime??null,genreIds:(movie.genres||[]).map(genre=>genre.id).sort((a,b)=>a-b),adult:movie.adult===true});

// One bounded run of a confirmed command. `progress` is {refused:{id:reason},tried:[id]} of the earlier runs and is updated here: a final refusal is not read again, and an id that failed temporarily
// is taken after the untried ones. Nothing starts after `expiresAt`. -> {state,stopped,totals,remaining,items}
export async function runFilmAdmission(rawEnv,{tmdbIds,commandKey},{readMovie,expiresAt,progress}){
 return withOneWake(rawEnv,env=>admissionRun(env,{tmdbIds,commandKey},{readMovie,expiresAt,progress}));
}
async function admissionRun(env,{tmdbIds,commandKey},{readMovie,expiresAt,progress}){
 const ids=filmAdmitIds(tmdbIds),manifestDigest=await filmAdmitDigest(ids),state=await readAdmissionState(env,ids),results=new Map();
 for(const id of ids){
  const {status,filmId,removed,reason,by}=state.get(id);
  if(status==='existing')results.set(id,by===commandKey?{outcome:'admitted',filmId}:{outcome:'already_exists',filmId,...(removed?{removed}:{})});
  else if(status==='refused')results.set(id,{outcome:'refused',reason});
  else if(progress.refused[id])results.set(id,{outcome:'refused',reason:progress.refused[id]});
 }
 const tried=new Set(progress.tried),open=ids.filter(id=>!results.has(id)),queue=[...open.filter(id=>!tried.has(id)),...open.filter(id=>tried.has(id))];
 const budget=callBudget({queries:env.FILM_ADMIT_QUERY_BUDGET??FILM_ADMIT_QUERY_BUDGET,ms:env.FILM_ADMIT_TIME_BUDGET_MS??FILM_ADMIT_TIME_BUDGET_MS});
 const expired=()=>!(Date.now()<=expiresAt);
 // Films another writer admitted first, possibly an overlapping run of this same command: the claim decides, read after the pass.
 const present=new Map();
 let stopped=queue.length&&!await admissionOpen(env)?'letterboxd_admission_closed':null;
 for(let at=0;!stopped&&at<queue.length;){
  if(expired()){stopped='confirmation_expired';break;}
  const picked=[];
  while(picked.length<TMDB_PARALLEL&&at<queue.length&&budget.take(FILM_ADMIT_ITEM_QUERIES))picked.push(queue[at++]);
  if(!picked.length){stopped='call_budget';break;}
  const inputs=[];
  await inTmdbGroups(picked,async id=>{
   const checked=await checkTmdbMovie(env,id,readMovie);
   if(checked.pending){results.set(id,{outcome:'temporary',reason:checked.pending});return;}
   if(!checked.title){results.set(id,{outcome:'refused',reason:checked.reason});return;}
   const facts={tmdb:id,commandKey,manifestDigest,documentDigest:await documentDigest(checked.movie),title:checked.title};
   inputs.push({tmdb:id,proof:{...facts,kind:TMDB_OWNER_PROOF_KIND,source:'owner_manual',canonicalIdentity:'tmdb:'+id,proofDigest:await ownerProofDigest(facts)}});
  });
  if(expired()){stopped='confirmation_expired';break;}
  if(!inputs.length)continue;
  try{
   const done=await admitTmdbMany(env,inputs,{deadline:expiresAt});
   for(const {index,...out} of done.results){
    const outcome=admittedOutcome(out),{tmdb}=inputs[index];
    if(outcome.outcome==='already_exists')present.set(tmdb,outcome);else results.set(tmdb,outcome);
   }
   // Without a stop, a Film has no result only when the deadline passed before its chunk started.
   if(!done.stopped&&done.results.length<inputs.length)stopped='confirmation_expired';
   if(done.stopped){
    if(SYSTEMIC.has(done.stopped.code))stopped=done.stopped.code;
    else for(const {tmdb} of inputs)if(!results.has(tmdb)&&!present.has(tmdb))results.set(tmdb,{outcome:'temporary',reason:done.stopped.code});
   }
  }catch(error){
   const code=typeof error?.code==='string'?error.code:'failed';
   if(SYSTEMIC.has(code))stopped=code;else for(const {tmdb} of inputs)results.set(tmdb,{outcome:'temporary',reason:code});
  }
 }
 // Those, and a write whose reply was lost (a stopped pass), are read back: the claim names the command that admitted it.
 const unanswered=ids.filter(id=>!results.has(id));
 if(unanswered.length){
  const now=await readAdmissionState(env,unanswered);
  for(const id of unanswered){
   const {status,filmId,removed,by}=now.get(id);
   if(status==='existing')results.set(id,by===commandKey?{outcome:'admitted',filmId}:{outcome:'already_exists',filmId,...(removed?{removed}:{})});
   else if(present.has(id))results.set(id,present.get(id));
  }
 }
 for(const [id,{outcome,reason}] of results){
  if(outcome==='refused')progress.refused[id]=reason;
  if(outcome==='temporary'||outcome==='unknown')tried.add(id);
 }
 progress.tried=[...tried];
 const items=ids.map(id=>({tmdbId:id,...results.get(id)??{outcome:'not_processed'}}));
 const remaining=items.filter(item=>['not_processed','temporary','unknown'].includes(item.outcome)).length;
 return {state:remaining?'partial':'finished',stopped,totals:totalsOf(items),remaining,...(remaining?{next:'Call admin_execute step "run" again with the same confirmation.'}:{}),items};
}
// The readback of a command: the Films its ids name now.
export async function readFilmAdmission(env,{tmdbIds}){
 const state=await readAdmissionState(env,filmAdmitIds(tmdbIds));
 return {films:[...state].filter(([,row])=>row.status==='existing').map(([id,row])=>[id,row.filmId])};
}
