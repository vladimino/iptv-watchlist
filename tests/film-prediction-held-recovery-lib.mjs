// AIR-748 residual acceptance (AIR-891): the built Worker on the flipped schema, an interrupted run with a mixed held stage (committed, stale, moved, valid). It proves no queue document or programme read, no late or
// duplicate commit and the seven legacy rows of production left alone. It also PINS two known defects (marked KNOWN DEFECT below): valid held rows of a dead run are never committed, and a start that drops stale rows
// is refused once.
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

// seven rows of the legacy runner with production's aggregate size (38,012 body bytes)
function legacyRows(file){
 for(let n=0;n<7;n++){
  const id='tmdb_'+(90000+n),row={filmId:id,itemDigest:'legacy-'+n,origin:{runId:'legacy-run'},stagedAt:'2026-12-02T06:16:41.870Z',pad:'x'.repeat(5200)};
  sql(file,`INSERT INTO prediction_batch_stage (film_id,position,item_digest,held_by_run_id,held_at,body_bytes,item_json) VALUES ('${id}',${n},'legacy-${n}','legacy-run','2026-12-02T06:16:41.870Z',${n<6?5430:5432},'${JSON.stringify(row)}')`);
 }
 sql(file,'UPDATE prediction_batch_stage_head SET item_count=(SELECT COUNT(*) FROM prediction_batch_stage), total_bytes=(SELECT 2+SUM(body_bytes)+COUNT(*)-1 FROM prediction_batch_stage), revision=revision+1 WHERE id=1');
}

export async function heldRecovery({file,profileHash}){
 for(const size of [7,5]){
  const copy=file+'.held'+size;fs.copyFileSync(file,copy);
  let statements=[];
  const db=d1Standin(copy,{onQuery:text=>statements.push(text),onBatch:list=>statements.push(...list.map(x=>x.text))});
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
   const before=versions(copy);
   const direct=await step('submit_1','prediction_batch_submit',{runId:run1,epoch:epoch1,taskId:'task00',items:[items[0]]});
   assert.equal(direct.data.results[0].status,'created',direct.text);assert.equal(versions(copy),before+1);
   assert.equal(stageRows(copy).length,5,'a direct submit leaves the held row');
   sql(copy,`UPDATE film_metadata SET synopsis='Changed after hold.' WHERE film_id='${canonical(stale.filmId)}'`);
   sql(copy,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('${canonical(moved.filmId)}','film:2','2026-12-15T10:00:00.000Z')`);
   interrupt(copy);
   const late=await step('late_submit','prediction_batch_submit',{runId:run1,epoch:epoch1,taskId:'task00',items:[items[3]]});
   assert.equal(late.isError,true,late.text);assert.equal(versions(copy),before+1);
   // KNOWN DEFECT (AIR-748 residual): with the change journal on, a start that drops stale held rows moves the auxiliary generation itself and then writes its manifest under the generation it read before the drop:
   // it is refused once (`prediction_aux_cas`), after the predecessor was recovered and the rows dropped. The next start passes. A fix must flip these two assertions.
   const refused=await step('start_held_stage_refused','prediction_batch_start',{taskId:'task15',trigger:'scheduled',manifestSize:size});
   assert.deepEqual([refused.data.code,refused.data.detail],['unavailable','prediction_aux_cas'],refused.text);
   assert.equal(stageRows(copy).length,2,'the refused start already dropped the three rows whose pins moved');
   const next=await step('start_held_stage','prediction_batch_start',{taskId:'task15',trigger:'scheduled',manifestSize:size});
   assert.equal(next.data.status,'running',next.text);
   const run2=next.data.runId,epoch2=next.data.lease.epoch;assert.ok(epoch2>epoch1);
   // KNOWN DEFECT (AIR-748 residual): the planner excludes every staged Film (`staged=0` in `ready`), a transferable row of a dead run included, and `useHeld` commits only Films of the manifest. So the valid
   // held rows are preserved but never committed and their Films are never selected again while their pins stand. A fix must flip these assertions.
   const selected=next.data.films.map(film=>film.filmId);
   assert.ok(!selected.includes(valid1.filmId)&&!selected.includes(valid2.filmId),selected.join(','));
   const holding=await step('manifest_hold','prediction_batch_manifest',{runId:run2,taskId:'task15',part:'hold'});
   assert.deepEqual(holding.data.filmIds,[],holding.text);
   const wrongEpoch=await step('wrong_epoch','prediction_batch_submit',{runId:run2,epoch:epoch1,taskId:'task15',useHeld:true});
   assert.equal(wrongEpoch.isError,true,wrongEpoch.text);
   const used=await step('use_held','prediction_batch_submit',{runId:run2,epoch:epoch2,taskId:'task15',useHeld:true});
   assert.deepEqual(used.data.results,[],used.text);
   const old=await step('old_run_use_held','prediction_batch_submit',{runId:run1,epoch:epoch1,taskId:'task00',useHeld:true});
   assert.equal(old.isError,true,old.text);
   assert.equal(versions(copy),before+1,'only the direct commit is stored');
   assert.equal(versions(copy,canonical(committed.filmId)),1);
   assert.equal(stageRows(copy).length,2);
   const done=await step('complete','prediction_complete',{runId:run2,taskId:'task15'});
   assert.equal(done.isError,false,done.text);
   sql(copy,"DELETE FROM prediction_batch_stage; UPDATE prediction_batch_stage_head SET item_count=0, total_bytes=0, revision=revision+1 WHERE id=1");
   // production's stage: seven legacy rows are preserved and leave three places
   legacyRows(copy);
   const third=await step('start_legacy_stage','prediction_batch_start',{taskId:'task30',trigger:'scheduled',manifestSize:size});
   assert.equal(third.data.status,'running',third.text);
   const run3=third.data.runId,epoch3=third.data.lease.epoch,five=third.data.films.slice(0,5);
   const full=await step('hold_over_legacy','prediction_batch_hold',{runId:run3,epoch:epoch3,taskId:'task30',items:five.map(film=>item(film))});
   assert.equal(full.isError,true,full.text);assert.match(full.text,/stage_full/);
   const fits=await step('hold_3_over_legacy','prediction_batch_hold',{runId:run3,epoch:epoch3,taskId:'task30',items:five.slice(0,3).map(film=>item(film))});
   assert.equal(fits.isError,false,fits.text);assert.equal(stageRows(copy).length,10);
   assert.equal(stageRows(copy).filter(row=>row.film_id.startsWith('tmdb_')).length,7);
   assert.ok(!objects.some(key=>/programme|queue/.test(key)),'no programme or queue object is read: '+objects.join(','));
   console.log('film prediction held recovery S'+size+': ok '+JSON.stringify(cost));
  }});
 }
}
