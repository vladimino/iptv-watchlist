// ADR 0321 decision 8 (AIR-1265): the ONE idempotent milestone evaluator. It compares the live composition and watched facts with the stored baseline and commits the new baseline
// and its Events together by compare-and-swap on the revision. Called best-effort after writes and by the hourly tick; never by a read. It changes nothing when it cannot prove the facts.
import {database,many,one} from './film-person-authority.js';
import {eventWitnessStatements,planEventInsert} from './event-record-store.js';
import {requireD1Route} from './event-authority.js';
import {readPersonalMarks} from './person-film-facts.js';
import {finishImport,readActiveMembers} from './collections-store.js';
import {collectionEventId,collectionEventInput} from './collection-events.js';
import {milestonePlan} from './domain/collections.js';

export const SWEEP_PAGE=50;
export const SWEEP_PAGES=2;
// Engineering settings: an open import idle this long is closed; an archive import job not updated this long is stale (its own rule).
export const IMPORT_IDLE_MS=24*3600000;
const ARCHIVE_STALE_MS=120000;
const skipped=reason=>({outcome:'skipped',reason});

async function archiveImportRunning(db,nowMs){
 if(!(await one(db,"SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='letterboxd_import_job'")))return false;
 const job=await one(db,"SELECT updated_at FROM letterboxd_import_job WHERE state='running' LIMIT 1");
 return !!job&&nowMs-Date.parse(job.updated_at)<ARCHIVE_STALE_MS;
}

async function evaluate(env,db,id,nowMs){
 const collection=await one(db,'SELECT id,name,created_at FROM collection WHERE id=?',[id]);
 if(!collection)return skipped('unknown');
 await requireD1Route(env);
 if(await archiveImportRunning(db,nowMs))return skipped('archive_import_running');
 const stored=await one(db,'SELECT revision,half_emitted,three_quarters_emitted,completion_outstanding,import_processed FROM collection_baseline WHERE collection_id=?',[id]);
 const before=stored?await many(db,'SELECT film_id,watched FROM collection_baseline_member WHERE collection_id=?',[id]):[];
 const imports=await one(db,"SELECT MAX(state='open') AS open,MAX(state='processed') AS processed FROM collection_import WHERE collection_id=?",[id]);
 const current=(await readActiveMembers(env,[id])).get(id).map(member=>member.filmId);
 const ids=[...new Set([...before.map(row=>row.film_id),...current])];
 const marks=await readPersonalMarks(env,ids);
 if(ids.some(film=>marks.get(film).watched.coverage==='unavailable'))return skipped('facts_unavailable');
 const imported=new Set((await many(db,"SELECT DISTINCT i.film_id FROM collection_import p JOIN collection_import_item i ON i.import_key=p.import_key AND i.outcome='added' WHERE p.collection_id=?",[id])).map(row=>row.film_id));
 const importOpen=Number(imports?.open)===1;
 const plan=milestonePlan({
  baseline:{members:new Map(before.map(row=>[row.film_id,Number(row.watched)===1])),halfEmitted:Number(stored?.half_emitted)===1,threeQuartersEmitted:Number(stored?.three_quarters_emitted)===1,
   completionOutstanding:Number(stored?.completion_outstanding)===1,importProcessed:Number(stored?.import_processed)===1},
  current,watched:new Set(ids.filter(film=>marks.get(film).watched.mark==='watched')),imported,importOpen,hasProcessedImport:Number(imports?.processed)===1,
 });
 if(!plan.changed&&stored)return {outcome:'unchanged'};
 // An empty collection that was never evaluated needs no baseline.
 if(!stored&&!plan.members.size)return {outcome:'unchanged'};
 const at=new Date(nowMs).toISOString(),revision=Number(stored?.revision??0)+1;
 const statements=[],events=[];
 for(const event of plan.events){
  const input=collectionEventInput({id:collectionEventId(id,collection.created_at,revision,event.kind,event.cause),at,collectionId:id,name:collection.name,...event});
  statements.push(...(await planEventInsert(env,input)).statements);
  events.push(event.kind);
 }
 const flags=[plan.halfEmitted,plan.threeQuartersEmitted,plan.completionOutstanding,plan.importProcessed].map(Number);
 // The compare-and-swap. A composition step also requires that no import opened since the read, so one import stays one composition change.
 const closed=importOpen?'':" AND NOT EXISTS (SELECT 1 FROM collection_import WHERE collection_id=? AND state='open')",guard=importOpen?[]:[id];
 const swap=stored
  ?db.prepare('UPDATE collection_baseline SET revision=?,half_emitted=?,three_quarters_emitted=?,completion_outstanding=?,import_processed=?,evaluated_at=? WHERE collection_id=? AND revision=?'+closed)
    .bind(revision,...flags,at,id,revision-1,...guard)
  :db.prepare('INSERT INTO collection_baseline (collection_id,revision,half_emitted,three_quarters_emitted,completion_outstanding,import_processed,evaluated_at) SELECT ?,1,?,?,?,?,? WHERE 1'+closed+' ON CONFLICT(collection_id) DO NOTHING')
    .bind(id,...flags,at,...guard);
 const members=JSON.stringify([...plan.members].map(([film,watched])=>({f:film,w:watched?1:0})));
 statements.push(...eventWitnessStatements(env,[swap]),
  db.prepare("DELETE FROM collection_baseline_member WHERE collection_id=? AND film_id NOT IN (SELECT json_extract(value,'$.f') FROM json_each(?))").bind(id,members),
  db.prepare("INSERT INTO collection_baseline_member (collection_id,film_id,watched) SELECT ?,json_extract(value,'$.f'),json_extract(value,'$.w') FROM json_each(?) WHERE 1 ON CONFLICT(collection_id,film_id) DO UPDATE SET watched=excluded.watched WHERE watched<>excluded.watched").bind(id,members));
 try{await db.batch(statements);}
 catch(error){
  // Lost the compare-and-swap, or a Film moved: nothing was committed and the winner or the next call decides.
  if(/event_witness_unmatched|event_identity_conflict|FOREIGN KEY constraint failed/i.test(String(error?.message)+' '+String(error?.cause?.message)))return skipped('contended');
  throw error;
 }
 return {outcome:'evaluated',events};
}

// Never throws: a failed evaluation is repaired by the next call or the hourly tick.
export async function evaluateCollection(env,id,{now=Date.now()}={}){
 try{
  const db=database(env);
  return db?await evaluate(env,db,id,now):skipped('unavailable');
 }catch(error){
  const code=String(error?.code||error?.name||'error').slice(0,60);
  if(!['event_authority_legacy','event_record_schema_absent'].includes(code))console.warn(JSON.stringify({event:'collection_evaluation_failed',code}));
  return skipped(code);
 }
}
// After a write that concerns these Films (watched or rating facts, removal, restore, merge, global exclusion): the collections that hold or held one of them.
export async function evaluateForFilms(env,filmIds){
 let rows=[];
 try{
  const db=database(env),ids=JSON.stringify(filmIds.filter(Boolean));
  if(!db||ids==='[]')return;
  rows=await many(db,'WITH f AS (SELECT value AS id FROM json_each(?)) SELECT collection_id FROM collection_baseline_member WHERE film_id IN f'
   +' UNION SELECT collection_id FROM collection_recommendation WHERE film_id IN f UNION SELECT collection_id FROM collection_manual_addition WHERE film_id IN f',[ids]);
 }catch{return;/* no Collections schema here */}
 for(const row of rows)await evaluateCollection(env,row.collection_id);
}
// The hourly tick: every collection in bounded pages from the stored cursor, so a missed call is repaired. An import left unfinished is closed by age first.
export async function sweepCollections(env,{now=Date.now(),page=SWEEP_PAGE,pages=SWEEP_PAGES}={}){
 const db=database(env),out={evaluated:0,closedImports:0};
 if(!db)return out;
 try{
  for(let turn=0;turn<pages;turn++){
   const after=(await one(db,'SELECT after_collection_id FROM collection_evaluation_cursor WHERE id=1'))?.after_collection_id??'';
   // One row more than the page says whether another page follows, so a full last page wraps at once.
   const found=(await many(db,'SELECT id FROM collection WHERE id>? ORDER BY id LIMIT ?',[after,page+1])).map(row=>row.id);
   const ids=found.slice(0,page),next=found.length>page?ids.at(-1):'';
   for(const id of ids){
    const idle=await many(db,"SELECT import_key FROM collection_import WHERE collection_id=? AND state='open' AND updated_at<?",[id,new Date(now-IMPORT_IDLE_MS).toISOString()]);
    for(const row of idle)try{await finishImport(env,{importKey:row.import_key,state:'closed',at:new Date(now).toISOString()});out.closedImports++;}catch{/* the next tick repeats it */}
    await evaluateCollection(env,id,{now});out.evaluated++;
   }
   if(next!==after)await db.prepare('INSERT INTO collection_evaluation_cursor (id,after_collection_id) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET after_collection_id=excluded.after_collection_id').bind(next).run();
   if(!next)break;
  }
 }catch(error){console.warn(JSON.stringify({event:'collection_sweep_failed',code:String(error?.code||error?.name||'error').slice(0,60)}));}
 return out;
}
