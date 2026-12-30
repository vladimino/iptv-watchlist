// AIR-1310: the hourly merge of obvious duplicate People (one full name and one shared Film), ADR 0296 amendment.
// INERT unless the owner sets `PERSON_AUTO_MERGE=on`: nothing is read. The owner's pause of `people` holds it.
// One call walks one page of programme Films from a stored cursor (`projection_run`), asks who in the whole catalogue shares a name with their People and hands each eligible group to the ordinary reversible
// merge writer (basis `co_credit`, its ledger and undo). After a whole lap it rests until another programme run is published. No upstream or model call.
import {database,many,one} from './film-person-authority.js';
import {backgroundHeld} from './background-pause.js';
import {adminLiveFilmIds} from './admin-live-reader.js';
import {readPersonSchema} from './canonical-person-key.js';
import {readyVerdict,READY_SQL} from './person-search-index-access.js';
import {mergePersons} from './canonical-person-membership.js';
import {readFilmPeople,readNamesakes,readSameFilmFacts} from './person-same-film-facts.js';
import {evidenceDigest,judgeSameFilmName} from './domain/canonical-person-membership.js';

export const PERSON_DUPLICATE_PROJECTION='person_duplicate_merge';
export const PERSON_DUPLICATE_FILMS=150;
// bounds the queries of the tick's invocation (about thirty a merge)
export const PERSON_DUPLICATE_MERGES=8;
export const personAutoMergeOn=env=>env?.PERSON_AUTO_MERGE==='on';

const RUN_SQL="SELECT programme_run_id AS id FROM published_epg_authority WHERE id=1 AND mode='d1' AND cutover='open'";
// the programme members, as the Admin queue reads them; one index range of published_epg_member_film, never the whole run
const FILM_SQL="SELECT film_id FROM published_epg_member WHERE programme_run_id=? AND kind='programme' AND film_id>? ORDER BY film_id LIMIT ?";

async function readState(db){
 const row=await one(db,'SELECT summary_json FROM projection_run WHERE projection=?',[PERSON_DUPLICATE_PROJECTION]);
 try{const value=JSON.parse(row?.summary_json??'null');if(value&&typeof value.after==='string')return value;}catch{/* an unreadable state starts again */}
 return {after:'',run:null,doneRun:null};
}
const writeState=(db,state)=>db.prepare('INSERT INTO projection_run (projection,summary_json) VALUES (?,?) ON CONFLICT(projection) DO UPDATE SET summary_json=excluded.summary_json').bind(PERSON_DUPLICATE_PROJECTION,JSON.stringify(state)).run();

// The cursor is {after, run (the programme run the lap started on), doneRun, skip (groups of this page the writer refused or failed on)}. A finished lap rests until the published run differs from the one
// it started on: a namesake or credit written meanwhile is met after the next publication, and so is a skipped group.
// -> {state: 'off'|'held'|'inactive'|'rested'|'done', films, merged, refused, failed, deferred}
export async function mergeDuplicatePeople(env,{now=Date.now(),films=PERSON_DUPLICATE_FILMS,limit=PERSON_DUPLICATE_MERGES}={}){
 const out={state:'done',films:0,merged:0,refused:0,failed:0,deferred:0};
 if(!personAutoMergeOn(env))return {...out,state:'off'};
 if(await backgroundHeld(env,'people'))return {...out,state:'held'};
 const db=database(env),schema=await readPersonSchema(env);
 if(!db||schema.verdict!=='ready'||schema.mode!=='canonical'||readyVerdict((await many(db,READY_SQL,[]))[0]).state!=='open')return {...out,state:'inactive'};
 const runId=(await one(db,RUN_SQL,[]))?.id??null;
 if(!runId)return {...out,state:'inactive'};
 const state=await readState(db);
 if(state.doneRun===runId&&state.after==='')return {...out,state:'rested'};
 const keys=(await many(db,FILM_SQL,[runId,state.after,films+1])).map(row=>row.film_id),page=keys.slice(0,films);
 out.films=page.length;
 const filmIds=page.length?await adminLiveFilmIds(env,page):[];
 const names=await readNamesakes(db,await readFilmPeople(db,filmIds));
 const involved=new Set(names.filter(row=>row.auto).flatMap(row=>row.ids));
 const groups=involved.size?judgeSameFilmName(await readSameFilmFacts(db,[...involved].sort())):[];
 // a group met and not merged is remembered while the cursor stays on its page, so it never keeps the later groups from being reached
 const skip=new Set(state.skip||[]);
 let attempts=0;
 for(const group of groups){
  const key=group.personIds.join(' ');
  if(group.refused||skip.has(key)){out.refused+=1;continue;}
  if(out.merged>=limit||attempts>=limit*2||await backgroundHeld(env,'people')){out.deferred+=1;continue;}
  attempts+=1;
  try{
   // read before the writer reads its evidence: a later write makes the batch refuse
   const revisions=new Map((await many(db,"SELECT id,revision FROM canonical_revision WHERE kind='person' AND id IN (SELECT value FROM json_each(?))",[JSON.stringify(group.personIds)])).map(row=>[row.id,Number(row.revision)]));
   await mergePersons(env,{mergeId:'same_film_name:'+await evidenceDigest({personIds:group.personIds,parents:[...revisions.values()]}),personIds:group.personIds,
    expectedRevisions:Object.fromEntries(group.personIds.map(id=>[id,revisions.get(id)??0])),basis:'co_credit',sameFilmName:true,at:new Date(now).toISOString()});
   out.merged+=1;
  }catch(error){
   out.failed+=1;
   skip.add(key);
   console.warn(JSON.stringify({event:'person_auto_merge_failed',code:String(error?.code||error?.name||'error').slice(0,60),persons:group.personIds.length}));
  }
 }
 // the run is the one the lap STARTED on: a publication during the lap starts another one
 const run=state.after===''?runId:state.run??runId;
 if(out.deferred){
  await writeState(db,{after:state.after,run,doneRun:state.doneRun,skip:[...skip]});
 }else{
  const next=keys.length>films?page.at(-1):'';
  await writeState(db,{after:next,run,doneRun:next?state.doneRun:run});
 }
 if(out.merged||out.failed||out.deferred)console.log(JSON.stringify({event:'person_auto_merge',...out}));
 return out;
}
