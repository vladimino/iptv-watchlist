// AIR-1310: the merge of obvious duplicate People (one full name and one shared Film), ADR 0296 amendment.
// INERT unless the owner sets `PERSON_AUTO_MERGE=on`: nothing is read. The owner's pause of `people` holds it.
// One call judges the People of EVERY programme Film against the whole catalogue and hands each eligible group to the ordinary reversible merge writer (basis `co_credit`, its ledger and undo), with no
// cap of its own on Films or merges. What can end it early is the platform: the D1 queries of one invocation (10 000 on Workers Paid, shared with the rest of the firing) or an overloaded D1. The
// groups found are stored (`projection_run`) before the first merge, so the next firing merges the rest without judging again.
// It runs in the quiet `11-59/15` firings (`quietFiring`), not in the hourly tick, whose end meets an overloaded D1. Once done it rests until another programme run is published. No upstream or model call.
import {database,many,one} from './film-person-authority.js';
import {backgroundHeld} from './background-pause.js';
import {adminLiveFilmIds} from './admin-live-reader.js';
import {readPersonSchema} from './canonical-person-key.js';
import {readyVerdict,READY_SQL} from './person-search-index-access.js';
import {mergePersons} from './canonical-person-membership.js';
import {failureMessage,ownerRefusalFence,readFilmPeople,readNamesakes,readSameFilmFacts,readSameTmdbGroups,russianOrNone} from './person-same-film-facts.js';
import {evidenceDigest,judgeSameFilmName,judgeSameTmdbId} from './domain/canonical-person-membership.js';

export const PERSON_DUPLICATE_PROJECTION='person_duplicate_merge';
// The version of the merge rules (AIR-1311 added: a Person with no Film; one TMDB id on two People; the Russian-name rule): a state judged under another one is judged again, once.
export const PERSON_DUPLICATE_RULE=3;
export const personAutoMergeOn=env=>env?.PERSON_AUTO_MERGE==='on';

const RUN_SQL="SELECT programme_run_id AS id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open'";
// the programme members, as the Admin queue reads them; one index range of published_epg_member_film
const FILM_SQL="SELECT DISTINCT film_id FROM published_epg_member WHERE programme_run_id=? AND kind='programme' AND film_id>'' ORDER BY film_id";
// Which of these People a merge has retired since the groups were stored.
const RETIRED_SQL='SELECT r.from_id AS id FROM json_each(?) j CROSS JOIN person_redirect r ON r.from_id=j.value';
const REVISIONS_SQL="SELECT id,revision FROM canonical_revision WHERE kind='person' AND id IN (SELECT value FROM json_each(?))";
// The platform refusing the invocation or D1 refusing load: not the group's fault, so it is tried again.
const PLATFORM_STOP=/too many (api requests|subrequests|queries|requests)|overloaded|queued for too long/i;
const platformStop=error=>{for(let cause=error,depth=0;cause&&depth<5;cause=cause.cause,depth+=1)if(PLATFORM_STOP.test(String(cause.message??cause)))return true;return false;};

async function readState(db){
 const row=await one(db,'SELECT summary_json FROM projection_run WHERE projection=?',[PERSON_DUPLICATE_PROJECTION]);
 try{const value=JSON.parse(row?.summary_json??'null');if(value&&typeof value==='object')return value;}catch{/* an unreadable state starts again */}
 return {};
}
const writeState=(db,state)=>db.prepare('INSERT INTO projection_run (projection,summary_json) VALUES (?,?) ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json').bind(PERSON_DUPLICATE_PROJECTION,JSON.stringify(state)).run();

// The writer's «I could not read or write» answers: they can hide a platform refusal and say nothing about the group, so it stays pending.
const UNAVAILABLE_CODES=new Set(['canonical_person_schema','film_person_unavailable']);

// The state is {rule (PERSON_DUPLICATE_RULE), claimed (the claims of the whole catalogue were merged under it), run (the programme run the groups were judged for), doneRun, pending (groups of ids still to merge), skip (groups the writer refused or failed on)}. A namesake or credit written after the
// judgment is met after the next publication, and so is a skipped group.
// One merge run at a time: the lease columns of the state row. It outlives any invocation (15 minutes of wall time for a cron), and is released when the run ends.
export const PERSON_DUPLICATE_LEASE_MS=15*60000-30000;
const TAKE_SQL='INSERT INTO projection_run (projection,lease_id,lease_until) VALUES (?,?,?) ON CONFLICT(projection) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until WHERE projection_run.lease_until IS NULL OR projection_run.lease_until<=? RETURNING 1 AS taken';
const RELEASE_SQL='UPDATE projection_run SET lease_id=NULL,lease_until=NULL WHERE projection=? AND lease_id=?';
// a run that did nothing and was not rested says why
function skipped(out,state,reason){
 console.warn(JSON.stringify({event:'person_auto_merge_skipped',state,reason}));
 return {...out,state,reason};
}

// The quiet firing (`11-59/15`): the merge, then one page of the name link backlog. The :11 firing follows the hourly tick and is left to the backlog alone; a firing whose merge did work, or failed, does not also run the backlog.
export async function quietFiring(env,{at,now=Date.now(),backlog}){
 if(new Date(at).getUTCMinutes()>=20){
  try{
   const result=await mergeDuplicatePeople(env,{now});
   if(['done','stopped','busy'].includes(result.state))return;
  }catch(error){
   console.warn(JSON.stringify({event:'person_auto_merge_failed',stage:'firing',step:error?.step,code:String(error?.code||error?.name||'error').slice(0,60),message:failureMessage(error)}));
   return;
  }
 }
 await backlog();
}

// AIR-1311: People of one TMDB id merge whatever their names are (basis `external_bridge`), before the names are judged. Nothing is stored for them: a stopped call reads them again.
// -> 'stopped' when the pause or the platform stopped it, 'retry' when a merge could not be read or written (the claims of the catalogue are then read again), else 'done'.
async function mergeSameTmdbId(env,db,people,{everyClaim,now,out}){
 const found=await readSameTmdbGroups(db,people,{everyClaim});
 let result='done';
 if(!found.length)return result;
 const facts=await readSameFilmFacts(db,[...new Set(found.flat())].sort());
 for(const group of judgeSameTmdbId(found,facts)){
  if(group.refused){out.refused+=1;continue;}
  const personIds=group.personIds;
  try{
   if(await backgroundHeld(env,'people')){out.state='held';return 'stopped';}
   const revisions=new Map((await many(db,REVISIONS_SQL,[JSON.stringify(personIds)])).map(row=>[row.id,Number(row.revision)]));
   await mergePersons(env,{mergeId:'same_tmdb_id:'+await evidenceDigest({personIds,parents:[...revisions.values()]}),personIds,
    expectedRevisions:Object.fromEntries(personIds.map(id=>[id,revisions.get(id)??0])),basis:'external_bridge',guards:ownerRefusalFence(personIds,facts),at:new Date(now).toISOString()});
   out.merged+=1;
  }catch(error){
   if(platformStop(error)){out.state='stopped';return 'stopped';}
   out.failed+=1;
   if(UNAVAILABLE_CODES.has(error?.code))result='retry';
   console.warn(JSON.stringify({event:'person_auto_merge_failed',code:String(error?.code||error?.name||'error').slice(0,60),persons:personIds.length,stage:'claims',message:failureMessage(error)}));
  }
 }
 return result;
}

// A failed claim or Russian-name read does not stop the older rules; the publication is then not marked done, so the next tick tries again.
// -> {state: 'off'|'held'|'inactive'|'busy'|'rested'|'done'|'stopped', films (judged by this call), merged, refused, failed, left}
export async function mergeDuplicatePeople(env,options={}){
 // the step that failed, for the log of the hourly tick
 const trace={step:'setup'};
 try{return await mergeRun(env,trace,options);}
 catch(error){if(error&&typeof error==='object')error.step=trace.step;throw error;}
}

async function mergeRun(env,trace,{now=Date.now()}){
 const out={state:'done',films:0,merged:0,refused:0,failed:0,left:0};
 if(!personAutoMergeOn(env))return {...out,state:'off'};
 const held=await backgroundHeld(env,'people');
 if(held)return skipped(out,'held',held);
 const db=database(env),schema=await readPersonSchema(env);
 if(!db||schema.verdict!=='ready')return skipped(out,'inactive','schema_'+schema.verdict);
 if(schema.mode!=='canonical')return skipped(out,'inactive','mode_'+schema.mode);
 const index=readyVerdict((await many(db,READY_SQL,[]))[0]).state;
 if(index!=='open')return skipped(out,'inactive','search_index_'+index);
 const runId=(await one(db,RUN_SQL,[]))?.id??null;
 if(!runId)return skipped(out,'inactive','no_published_run');
 const first=await readState(db);
 if(first.rule===PERSON_DUPLICATE_RULE&&first.doneRun===runId&&!(first.run===runId&&first.pending?.length))return {...out,state:'rested'};
 trace.step='lease';
 const lease=crypto.randomUUID();
 if(!await one(db,TAKE_SQL,[PERSON_DUPLICATE_PROJECTION,lease,new Date(now+PERSON_DUPLICATE_LEASE_MS).toISOString(),new Date(now).toISOString()]))return skipped(out,'busy','lease_held');
 try{return await leasedRun(env,db,trace,{now,out,runId});}
 finally{
  // a refused release leaves the lease to expire
  try{await db.prepare(RELEASE_SQL).bind(PERSON_DUPLICATE_PROJECTION,lease).run();}
  catch(error){console.warn(JSON.stringify({event:'person_auto_merge_failed',stage:'release',message:failureMessage(error)}));}
 }
}

async function leasedRun(env,db,trace,{now,out,runId}){
 // read again under the lease
 const stored=await readState(db);
 const state=stored.rule===PERSON_DUPLICATE_RULE?stored:{};
 const resumed=state.run===runId&&Array.isArray(state.pending)&&state.pending.length>0;
 if(!resumed&&state.doneRun===runId)return {...out,state:'rested'};
 let claimed=state.claimed===true;
 const skip=new Set(resumed?state.skip||[]:[]);
 // a part of the judgment was left out
 let partial=resumed&&state.partial===true;
 let pending;
 if(resumed){
  const retired=new Set((await many(db,RETIRED_SQL,[JSON.stringify(state.pending.flat())])).map(row=>row.id));
  pending=state.pending.filter(ids=>!skip.has(ids.join(' '))&&!ids.some(id=>retired.has(id)));
 }else{
  trace.step='films';
  const keys=(await many(db,FILM_SQL,[runId])).map(row=>row.film_id);
  out.films=keys.length;
  const filmIds=keys.length?await adminLiveFilmIds(env,keys):[];
  // until it has succeeded under this rule version, every claim of the catalogue is read too
  trace.step='claims';
  let same='failed';
  try{same=await mergeSameTmdbId(env,db,await readFilmPeople(db,filmIds),{everyClaim:!claimed,now,out});}
  catch(error){
   partial=true;
   console.warn(JSON.stringify({event:'person_auto_merge_failed',stage:'claims',code:String(error?.code||error?.name||'error').slice(0,60),message:failureMessage(error)}));
  }
  if(same==='done')claimed=true;
  if(same==='stopped'){
   if(out.merged||out.failed)console.log(JSON.stringify({event:'person_auto_merge',...out}));
   return out;
  }
  // read again: the merges above retired some of them
  trace.step='people';
  const people=await readFilmPeople(db,filmIds);
  trace.step='russian';
  const matched=await russianOrNone(db,people);
  if(matched.error)partial=true;
  const russian=matched.matches.flatMap(match=>match.ids);
  trace.step='namesakes';
  const names=await readNamesakes(db,[...new Set([...people,...russian])]);
  const involved=new Set([...names.filter(row=>row.auto).flatMap(row=>row.ids),...russian]);
  trace.step='facts';
  const facts=involved.size?await readSameFilmFacts(db,[...involved].sort()):null;
  if(facts?.russianError)partial=true;
  const groups=facts?judgeSameFilmName(facts):[];
  out.refused+=groups.filter(group=>group.refused).length;
  pending=groups.filter(group=>!group.refused).map(group=>group.personIds);
 }
 const save=left=>writeState(db,{rule:PERSON_DUPLICATE_RULE,claimed,run:runId,doneRun:left.length||partial?state.doneRun??null:runId,pending:left,partial,skip:[...skip]});
 trace.step='save';
 // stored before the first merge: after the platform's limit no further query can write anything
 if(pending.length&&!resumed)await save(pending);
 // groups met and not judged by the writer: still pending
 const kept=[];
 let at=0;
 trace.step='merge';
 for(;at<pending.length;at+=1){
  const personIds=pending[at];
  try{
   if(await backgroundHeld(env,'people')){out.state='held';break;}
   // read before the writer reads its evidence: a later write makes the batch refuse
   const revisions=new Map((await many(db,REVISIONS_SQL,[JSON.stringify(personIds)])).map(row=>[row.id,Number(row.revision)]));
   await mergePersons(env,{mergeId:'same_film_name:'+await evidenceDigest({personIds,parents:[...revisions.values()]}),personIds,
    expectedRevisions:Object.fromEntries(personIds.map(id=>[id,revisions.get(id)??0])),basis:'co_credit',sameFilmName:true,at:new Date(now).toISOString()});
   out.merged+=1;
  }catch(error){
   if(platformStop(error)){out.state='stopped';break;}
   out.failed+=1;
   if(UNAVAILABLE_CODES.has(error?.code))kept.push(personIds);
   else skip.add(personIds.join(' '));
   console.warn(JSON.stringify({event:'person_auto_merge_failed',code:String(error?.code||error?.name||'error').slice(0,60),persons:personIds.length,stage:'merge',message:failureMessage(error)}));
   // as in the last write: a refused write leaves the groups stored before
   try{await save([...kept,...pending.slice(at+1)]);}
   catch(writeError){if(!platformStop(writeError))throw writeError;}
  }
 }
 const left=[...kept,...pending.slice(at)];
 out.left=left.length;
 if(left.length&&out.state==='done')out.state='stopped';
 // after the platform stopped the call this write may be refused too: the groups stored before stay, and the merged ones are dropped by their redirect
 try{await save(left);}
 catch(error){if(!platformStop(error))throw error;}
 if(out.merged||out.failed||out.left)console.log(JSON.stringify({event:'person_auto_merge',...out}));
 return out;
}
