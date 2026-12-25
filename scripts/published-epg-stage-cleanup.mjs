// AIR-1133, ONE-OFF: removes the staging rows of stages that are ALREADY `published` (the publisher now removes them in its commit batch; these are the ones left by the earlier code).
// Dry run unless --apply --confirm-go with the pins the dry run printed. Never run by a deploy or a schedule; a production run is a separate owner operation approval.
//   node scripts/published-epg-stage-cleanup.mjs                                                     counts only, writes nothing
//   node scripts/published-epg-stage-cleanup.mjs --apply --confirm-go --expect-stages N --expect-rows M [--max-stages K] [--acknowledge-history-loss]
// One stage is one D1 batch: it asserts that no stage holds a live claim and that this stage is `published`, then deletes its rows. The stage header and `_stage_chunk` stay.
// The apply refuses while `showRowsNotLive` (distinct slots held only by staging rows) is above zero, unless --acknowledge-history-loss.
// A live claim stops the run. A write is never retried; after any stop, run the dry run again and apply with its new pins. Runbook: docs/runbooks/published-epg-stage-cleanup.md.
// Retired (with its test) once a dry run answers zero. Credentials: D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN.
import {pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget} from './published-epg-production.mjs';

const NOW_MS="CAST(unixepoch()*1000 AS INTEGER)";
const LIVE_SQL="SELECT COUNT(*) AS n FROM published_epg_stage WHERE state IN ('loading','validated') AND claim_expires_at>"+NOW_MS;
// Index-only over the primary key of the rows.
const COHORT_SQL="SELECT s.programme_run_id AS id, r.n AS n FROM (SELECT programme_run_id, COUNT(*) AS n FROM published_epg_stage_row GROUP BY programme_run_id) r JOIN published_epg_stage s ON s.programme_run_id=r.programme_run_id WHERE s.state='published' ORDER BY s.programme_run_id";
const TOTALS_SQL="SELECT (SELECT COUNT(*) FROM published_epg_stage) AS headers, (SELECT COUNT(*) FROM published_epg_stage WHERE state='published') AS publishedHeaders, (SELECT COUNT(*) FROM published_epg_stage_chunk) AS chunks, (SELECT COUNT(*) FROM published_epg_stage_row) AS rowsTotal";
// The slots (channel, start) of one stage whose staged Film the live rows of its target run no longer hold (a later same-run replacement removed them). One bounded statement per stage, over the two primary keys.
const NOT_LIVE_SQL="SELECT DISTINCT r.channel_id AS channel, r.start_ms AS start FROM published_epg_stage_row r JOIN published_epg_stage s ON s.programme_run_id=r.programme_run_id WHERE r.programme_run_id=? AND r.kind='show' AND NOT EXISTS (SELECT 1 FROM published_epg_show t WHERE t.programme_run_id=s.target_programme_run_id AND t.film_id=r.film_id AND t.channel_id=r.channel_id AND t.start_ms=r.start_ms)";
const ROWS_OF_SQL="SELECT COUNT(*) AS n FROM published_epg_stage_row WHERE programme_run_id=?";

export function stageStatements(id){
 return [
  {sql:"UPDATE published_epg_cas SET ok=CASE WHEN ("+LIVE_SQL.replace(' AS n','')+")=0 AND (SELECT state FROM published_epg_stage WHERE programme_run_id=?)='published' THEN 1 ELSE 0 END WHERE id=1",params:[id]},
  {sql:'DELETE FROM published_epg_stage_row WHERE programme_run_id=?',params:[id]},
 ];
}

// Distinct over all stages: one slot repeated by many replacements counts once.
async function slotsNotLive(adapter,cohort){
 const slots=new Set();
 for(const {id} of cohort)for(const row of await adapter.all(NOT_LIVE_SQL,[id]))slots.add(JSON.stringify([row.channel,row.start]));
 return slots.size;
}

async function survey(adapter){
 const cohort=await adapter.all(COHORT_SQL);
 const totals=(await adapter.all(TOTALS_SQL))[0];
 const live=Number((await adapter.all(LIVE_SQL))[0].n);
 return {cohort,totals,live,stages:cohort.length,rows:cohort.reduce((sum,row)=>sum+Number(row.n),0)};
}

// `adapter` answers all(sql,params), run(sql,params) and transaction(fn).
export async function cleanup(adapter,{apply=false,expectStages=null,expectRows=null,maxStages=Infinity,acknowledgeHistoryLoss=false,log=()=>{}}={}){
 const before=await survey(adapter);
 const report={apply,stagesWithRows:before.stages,publishedRows:before.rows,liveClaims:before.live,totals:before.totals};
 if(apply&&(before.stages!==expectStages||before.rows!==expectRows))throw new Error('pins_moved: '+before.stages+' stages, '+before.rows+' rows; run the dry run again');
 report.showRowsNotLive=await slotsNotLive(adapter,before.cohort);
 if(!apply)return report;
 if(report.showRowsNotLive>0&&!acknowledgeHistoryLoss)throw new Error('history_loss_not_acknowledged: '+report.showRowsNotLive+' slots are held only by staging rows');
 let done=0,removed=0,stopped=null;
 for(const {id,n} of before.cohort){
  if(done>=maxStages){stopped='max_stages';break;}
  if(Number((await adapter.all(LIVE_SQL))[0].n)>0){stopped='live_claim';break;}
  await adapter.transaction(async()=>{for(const statement of stageStatements(id))await adapter.run(statement.sql,statement.params);});
  if(Number((await adapter.all(ROWS_OF_SQL,[id]))[0].n)!==0)throw new Error('readback_rows_remain');
  done++;removed+=Number(n);
  log({stage:done,of:before.stages,rowsRemoved:removed});
 }
 const after=await survey(adapter);
 return {...report,stagesCleaned:done,rowsRemoved:removed,stopped,after:{stagesWithRows:after.stages,publishedRows:after.rows,totals:after.totals}};
}

export function parseArgs(argv){
 const options={apply:false};let confirmed=false;
 const number=value=>{if(!/^[0-9]{1,9}$/.test(value||''))throw new Error('usage');return Number(value);};
 for(let i=0;i<argv.length;i++){
  if(argv[i]==='--apply')options.apply=true;
  else if(argv[i]==='--confirm-go')confirmed=true;
  else if(argv[i]==='--acknowledge-history-loss')options.acknowledgeHistoryLoss=true;
  else if(argv[i]==='--expect-stages')options.expectStages=number(argv[++i]);
  else if(argv[i]==='--expect-rows')options.expectRows=number(argv[++i]);
  else if(argv[i]==='--max-stages')options.maxStages=number(argv[++i]);
  else throw new Error('usage');
 }
 const pins=options.expectStages!==undefined&&options.expectRows!==undefined;
 if(options.apply?!(confirmed&&pins):(confirmed||pins||options.maxStages!==undefined||options.acknowledgeHistoryLoss))throw new Error('usage');
 return options;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const options=parseArgs(process.argv.slice(2));
 const adapter=createD1Adapter({target:productionTarget(process.env),databaseId:PRODUCTION_DATABASE_ID,retries:0});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new Error('target_identity_mismatch');
 console.log(JSON.stringify(await cleanup(adapter,{...options,log:line=>console.error(JSON.stringify(line))}),null,1));
}
