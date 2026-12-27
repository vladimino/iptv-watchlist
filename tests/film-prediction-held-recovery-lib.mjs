// AIR-748 residual acceptance (AIR-891): the built Worker on the flipped schema, an interrupted run with a mixed held stage (committed, stale, moved, valid). It proves no queue document or programme read, no late or
// duplicate commit, the valid held results of a dead run committed by the next start and rows of the legacy runner's shape (production's seven, since removed) left alone.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {d1Standin} from './d1-standin.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {runtimeEndToEnd} from './film-prediction-runtime-e2e-lib.mjs';
import {manyFilms} from './film-prediction-start-setwise-lib.mjs';

const prediction={predictedRating:4,probability4Plus:.6,confidence:'medium',matchSignals:['Investigation'],mainRisk:'Mixed payoff',moodLabels:['мрачный','напряжённый']};
const canonical=id=>id.replaceAll('--',':');
const stageRows=file=>sql(file,'SELECT film_id,item_digest,held_by_run_id FROM prediction_batch_stage ORDER BY position');
const versions=(file,id)=>sql(file,'SELECT COUNT(*) n FROM film_prediction_version'+(id?` WHERE film_id='${id}'`:''))[0].n;
const interrupt=file=>sql(file,"UPDATE prediction_lease SET expires_at=0, document_json=json_set(document_json,'$.expiresAt',0) WHERE name='runner'");

// seven rows of the legacy runner with the aggregate size production held until their approved cleanup (38,012 body bytes)
function legacyRows(file){
 for(let n=0;n<7;n++){
  const id='tmdb_'+(90000+n),row={filmId:id,itemDigest:'legacy-'+n,origin:{runId:'legacy-run'},stagedAt:'2026-12-02T06:16:41.870Z',pad:'x'.repeat(5200)};
  sql(file,`INSERT INTO prediction_batch_stage (film_id,position,item_digest,held_by_run_id,held_at,body_bytes,item_json) VALUES ('${id}',${n},'legacy-${n}','legacy-run','2026-12-02T06:16:41.870Z',${n<6?5430:5432},'${JSON.stringify(row)}')`);
 }
 sql(file,'UPDATE prediction_batch_stage_head SET item_count=(SELECT COUNT(*) FROM prediction_batch_stage), total_bytes=(SELECT 2+SUM(body_bytes)+COUNT(*)-1 FROM prediction_batch_stage), revision=revision+1 WHERE id=1');
}

export async function heldRecovery({file,profileHash}){
 // `fault(text)` sees every statement of a batch before it runs and may throw
 let fault=null;
 for(const size of [7,5]){
  const copy=file+'.held'+size;fs.copyFileSync(file,copy);
  let statements=[];
  const db=d1Standin(copy,{onQuery:text=>statements.push(text),onBatch:list=>{for(const x of list)fault?.(x.text);statements.push(...list.map(x=>x.text));}});
  await runtimeEndToEnd({file:copy,db,profileHash,scenario:async({tool,env})=>{
   manyFilms(copy,100);
   const objects=[],get=env.BUCKET.get.bind(env.BUCKET);env.BUCKET.get=key=>{objects.push(key);return get(key);};
   const cost={},step=async(label,name,args)=>{statements=[];const out=await tool(name,args);
    const touched=statements.filter(text=>/\b(FROM|INTO|UPDATE|JOIN)\s+prediction_queue(_[a-z_]+)?\b/i.test(text));assert.deepEqual(touched.map(text=>text.slice(0,300)),[],label+' touched the queue document');cost[label]=statements.length;return out;};
   const start=await step('start_empty_stage','prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:size});
   assert.equal(start.data.status,'running',start.text);assert.equal(start.data.filmsSelected,size);
   const run1=start.data.runId,epoch1=start.data.lease.epoch,ids=start.data.films.map(film=>film.filmId);
   // every selected Film of this fixture has a fingerprint-free plan, so an item carries a fingerprint only when asked
   const schema=(await tool('enrichment_schema',{})).data;
   const item=(film,rating=4)=>({filmId:film.filmId,prediction:{...prediction,predictedRating:rating},...(film.plan==='prediction_only'?{}:{fingerprint:{fingerprintSchemaVersion:start.data.contract.fingerprintSchemaVersion,plotMechanics:['heist','investigation'],execution:Object.fromEntries(Object.entries(schema.fingerprint?.execution??{}).map(([key,value])=>[key,Array.isArray(value)?(value.find(v=>String(v).includes('unknown'))??value[0]):value])),moodLabels:['мрачный','напряжённый'],strengths:['A causal puzzle'],risks:['Mixed payoff'],confidence:'medium',sourceBasis:'model_knowledge',sourceRefs:[]}})});
   const films=start.data.films.filter(film=>/^film--1\d{3}$/.test(film.filmId));
   assert.ok(films.length>=5,'fixture Films in the manifest: '+ids.join(','));
   const [committed,stale,moved,valid1,valid2]=films,items=[committed,stale,moved,valid1,valid2].map(film=>item(film));
   const held=await step('hold_5','prediction_batch_hold',{runId:run1,epoch:epoch1,taskId:'task00',items});
   assert.deepEqual(held.data.results.map(r=>r.status),Array(5).fill('held'),held.text);
   assert.deepEqual([held.data.status,[...held.data.filmIds].sort()],['held',items.map(row=>row.filmId).sort()],held.text);
   const before=versions(copy);
   const direct=await step('submit_1','prediction_batch_submit',{runId:run1,epoch:epoch1,taskId:'task00',items:[items[0]]});
   assert.equal(direct.data.results[0].status,'created',direct.text);assert.equal(versions(copy),before+1);
   assert.equal(stageRows(copy).length,4,'a direct submit removes the held row of its Film');
   sql(copy,`UPDATE film_metadata SET synopsis='Changed after hold.' WHERE film_id='${canonical(stale.filmId)}'`);
   sql(copy,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('${canonical(moved.filmId)}','film:2','2026-12-15T10:00:00.000Z')`);
   interrupt(copy);
   const late=await step('late_submit','prediction_batch_submit',{runId:run1,epoch:epoch1,taskId:'task00',items:[items[3]]});
   assert.equal(late.isError,true,late.text);assert.equal(versions(copy),before+1);
   // AIR-891: the start drops the two rows whose pins moved (an auxiliary write that moves the generation under the change journal), is not refused for it, and commits the two valid held results of the dead run
   // itself, without a new generation
   const next=await step('start_held_stage','prediction_batch_start',{taskId:'task15',trigger:'scheduled',manifestSize:size});
   assert.equal(next.data.status,'running',next.text);
   const run2=next.data.runId,epoch2=next.data.lease.epoch;assert.ok(epoch2>epoch1);
   assert.deepEqual([next.data.drained?.committed,next.data.drained?.dropped],[2,2],next.text);
   assert.deepEqual([...next.data.drained.committedIds].sort(),[valid1.filmId,valid2.filmId].sort());
   const selected=next.data.films.map(film=>film.filmId);
   assert.ok(!selected.includes(valid1.filmId)&&!selected.includes(valid2.filmId),selected.join(','));
   assert.equal(versions(copy),before+3,'the direct commit and the two held results');
   for(const film of [valid1,valid2])assert.equal(versions(copy,canonical(film.filmId)),1);
   assert.equal(stageRows(copy).length,0);
   const holding=await step('manifest_hold','prediction_batch_manifest',{runId:run2,taskId:'task15',part:'hold'});
   assert.deepEqual(holding.data.filmIds,[],holding.text);
   const wrongEpoch=await step('wrong_epoch','prediction_batch_submit',{runId:run2,epoch:epoch1,taskId:'task15',useHeld:true});
   assert.equal(wrongEpoch.isError,true,wrongEpoch.text);
   const used=await step('use_held','prediction_batch_submit',{runId:run2,epoch:epoch2,taskId:'task15',useHeld:true});
   assert.deepEqual(used.data.results,[],used.text);
   const old=await step('old_run_use_held','prediction_batch_submit',{runId:run1,epoch:epoch1,taskId:'task00',useHeld:true});
   assert.equal(old.isError,true,old.text);
   assert.equal(versions(copy),before+3,'no late and no duplicate commit');
   assert.equal(versions(copy,canonical(committed.filmId)),1);
   const done=await step('complete','prediction_complete',{runId:run2,taskId:'task15'});
   assert.equal(done.isError,false,done.text);
   sql(copy,"DELETE FROM prediction_batch_stage; UPDATE prediction_batch_stage_head SET item_count=0, total_bytes=0, revision=revision+1 WHERE id=1");
   // a stage with legacy-shaped rows: seven legacy rows are preserved and leave three places
   legacyRows(copy);
   const third=await step('start_legacy_stage','prediction_batch_start',{taskId:'task30',trigger:'scheduled',manifestSize:size});
   assert.equal(third.data.status,'running',third.text);
   const run3=third.data.runId,epoch3=third.data.lease.epoch,five=third.data.films.slice(0,5);
   const full=await step('hold_over_legacy','prediction_batch_hold',{runId:run3,epoch:epoch3,taskId:'task30',items:five.map(film=>item(film))});
   assert.equal(full.isError,true,full.text);assert.match(full.text,/stage_full/);
   const fits=await step('hold_3_over_legacy','prediction_batch_hold',{runId:run3,epoch:epoch3,taskId:'task30',items:five.slice(0,3).map(film=>item(film))});
   assert.equal(fits.isError,false,fits.text);assert.equal(stageRows(copy).length,10);
   assert.equal(stageRows(copy).filter(row=>row.film_id.startsWith('tmdb_')).length,7);
   // same-run `useHeld` with one row whose pin moved: its drop (an auxiliary write under the change journal) does not fence out the commits that follow it
   sql(copy,`UPDATE film_metadata SET synopsis='Moved in this run.' WHERE film_id='${canonical(five[0].filmId)}'`);
   const mixed=await step('use_held_mixed','prediction_batch_submit',{runId:run3,epoch:epoch3,taskId:'task30',useHeld:true});
   assert.deepEqual(mixed.data.results.map(r=>r.status).sort(),['created','created','stale_input'],mixed.text);
   assert.equal(stageRows(copy).length,7);assert.ok(stageRows(copy).every(row=>row.film_id.startsWith('tmdb_')),'only the seven legacy rows remain');
   // nothing left to generate: the next start commits the dead run's held results, closes its own run and answers the ordinary empty result
   interrupt(copy);
   const fourth=await step('start_before_drain_only','prediction_batch_start',{taskId:'task45',trigger:'scheduled',manifestSize:size});
   const run4=fourth.data.runId,pair=fourth.data.films.slice(0,2);
   await step('hold_2','prediction_batch_hold',{runId:run4,epoch:fourth.data.lease.epoch,taskId:'task45',items:pair.map(film=>item(film))});
   interrupt(copy);
   // the held commits fail: the Films stay held, are not the Task's pending work, and the run of the other Films closes `complete`
   const lines=[],log=console.log;
   const faulted=async(match,fn)=>{fault=text=>{if(match.test(text))throw new Error('D1_ERROR: injected');};console.log=line=>lines.push(String(line));try{return await fn();}finally{fault=null;console.log=log;}};
   const commits=/INSERT[\s\S]*INTO film_prediction_version\b/i;
   const failing=await faulted(commits,()=>step('start_drain_fails','prediction_batch_start',{taskId:'task30',trigger:'scheduled',manifestSize:size}));
   assert.equal(failing.data.status,'running',failing.text);assert.equal(failing.data.drained,undefined,failing.text);
   assert.equal(lines.filter(line=>line.includes('"event":"prediction_held_drain_refused"')).length,2,lines.join('\n'));
   assert.ok(!lines.some(line=>line.includes('injected')),'no error message is logged');
   const submitted=await step('submit_rest','prediction_batch_submit',{runId:failing.data.runId,epoch:failing.data.lease.epoch,taskId:'task30',items:failing.data.films.map(film=>item(film))});
   assert.deepEqual(submitted.data.pendingFilmIds,[],submitted.text);
   const closed=await step('complete_after_failed_drain','prediction_complete',{runId:failing.data.runId,taskId:'task30'});
   assert.deepEqual([closed.data.status,closed.data.stopReason,closed.data.counts.pending],['complete','batch_complete',0],closed.text);
   assert.equal(stageRows(copy).filter(row=>!row.film_id.startsWith('tmdb_')).length,2,'the two results stay held');
   const kept=pair.map(film=>`'${canonical(film.filmId)}'`).join(',');
   sql(copy,`INSERT OR REPLACE INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,validation_summary_json,updated_at) SELECT id,99,NULL,'2026-12-20T00:00:00.000Z','parse_error','fixture',NULL,'2026-12-20T00:00:00.000Z' FROM film WHERE id NOT IN (${kept})`);
   const stored=versions(copy);
   const empty=await faulted(commits,()=>step('start_drain_only_fails','prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:size}));
   assert.deepEqual([empty.data.status,empty.data.reason,empty.data.drained],['idle','held_drain_failed',undefined],empty.text);
   assert.equal(versions(copy),stored);
   // the close of a drain-only run throws: the lease is released and a repeat does not get a manifest without Films
   const broken=await faulted(/INSERT[\s\S]*INTO prediction_event_outbox\b/i,()=>step('start_drain_only_close_throws','prediction_batch_start',{taskId:'task15',trigger:'scheduled',manifestSize:size}));
   assert.equal(broken.isError,true,broken.text);assert.equal(versions(copy),stored+2,'the held results were committed before the close');
   const repeat=await step('repeat_drain_only','prediction_batch_start',{taskId:'task15',trigger:'scheduled',manifestSize:size});
   assert.equal(repeat.data.status,'idle',repeat.text);
   // a fresh pair of held results for the successful drain-only start
   sql(copy,'DELETE FROM film_prediction_retry');
   interrupt(copy);
   const fifth=await step('start_again','prediction_batch_start',{taskId:'task45',trigger:'scheduled',manifestSize:size});
   const again=fifth.data.films.slice(0,2);
   await step('hold_again','prediction_batch_hold',{runId:fifth.data.runId,epoch:fifth.data.lease.epoch,taskId:'task45',items:again.map(film=>item(film))});
   interrupt(copy);
   const rest=again.map(film=>`'${canonical(film.filmId)}'`).join(',');
   sql(copy,`INSERT OR REPLACE INTO film_prediction_retry (film_id,attempts,retry_at,failed_at,kind,last_run_id,validation_summary_json,updated_at) SELECT id,99,NULL,'2026-12-20T00:00:00.000Z','parse_error','fixture',NULL,'2026-12-20T00:00:00.000Z' FROM film WHERE id NOT IN (${rest})`);
   const before2=versions(copy);
   const only=await step('start_drain_only','prediction_batch_start',{taskId:'task00',trigger:'scheduled',manifestSize:size});
   assert.deepEqual([only.data.status,only.data.reason,only.data.filmsSelected,only.data.drained?.committed],['idle','held_drained',0,2],only.text);
   assert.equal(versions(copy),before2+2);
   assert.equal(sql(copy,`SELECT json_extract(document_json,'$.status') status FROM prediction_run WHERE run_id='${only.data.runId}'`)[0].status,'complete');
   assert.ok(sql(copy,"SELECT expires_at FROM prediction_lease WHERE name='runner'")[0].expires_at<=Date.now(),'the lease is released');
   assert.ok(!objects.some(key=>/programme|queue/.test(key)),'no programme or queue object is read: '+objects.join(','));
   console.log('film prediction held recovery S'+size+': ok '+JSON.stringify(cost));
  }});
 }
}
