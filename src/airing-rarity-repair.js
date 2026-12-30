// AIR-1270 / ADR 0322 section 5: the protocol of every out-of-band writer of airing_history (the attach repair, apply and revert, and the history backfill).
// 1. beginRarityRepair BEFORE the first history write: sets repair_run and raises repair_epoch, and refuses while another run holds the state.
//    While it is set every answer is `unknown` and the maintenance step and the fill write nothing. Only the same run (a repeat or its revert) takes it over.
// 2. finishRarityRepair AFTER the last history write: marks every affected Film's row `stale` (inserting missing rows), computes the earlier covered days again, and only then clears repair_run.
// An interrupted run leaves the state set. Without the projection tables both calls do nothing. `adapter` answers all(sql,params) and run(sql,params).
// Offline tools only: not part of the Worker bundle.
import {addDays,dayStartMs,RARITY_REDIRECT_HOPS,RARITY_SCHEMA_PROBE_SQL} from './airing-rarity.js';
import {madridDayKey} from './domain/orchestration-policy.js';

const PAGE=500;
const present=async adapter=>Number((await adapter.all(RARITY_SCHEMA_PROBE_SQL,[]))[0]?.n)===2;
const STATE_SQL='SELECT repair_run,strict_from_day,history_since FROM film_airing_rarity_state WHERE id=1';
export const BEGIN_SQL='INSERT INTO film_airing_rarity_state (id,repair_run,repair_epoch) VALUES (1,?,1) ON CONFLICT(id) DO UPDATE SET repair_run=excluded.repair_run,repair_epoch=film_airing_rarity_state.repair_epoch+1 '
 +'WHERE film_airing_rarity_state.repair_run IS NULL OR film_airing_rarity_state.repair_run=excluded.repair_run';
const SURVIVOR_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.to_film_id,f.depth+1 FROM f CROSS JOIN film_redirect r ON r.from_id=f.id WHERE f.depth<'+RARITY_REDIRECT_HOPS+') SELECT root,id FROM f ORDER BY depth';
const STALE_SQL='INSERT INTO film_airing_rarity (film_id,stale) SELECT value,1 FROM json_each(?) WHERE EXISTS (SELECT 1 FROM film_airing_rarity_state g WHERE g.id=1 AND g.repair_run=?) '
 +'ON CONFLICT(film_id) DO UPDATE SET stale=1,revision=film_airing_rarity.revision+1';
const FIRST_SQL='SELECT MIN(start_ms) AS start FROM airing_history INDEXED BY airing_history_by_start';
export const EARLY_DAY_SQL="SELECT EXISTS (SELECT 1 FROM airing_history INDEXED BY airing_history_by_start WHERE start_ms>=? AND start_ms<? AND basis='discovery') AS n";

// The first Madrid day of the stored history and the covered days before strict_from_day (a day with at least one Discovery row). The fill stores both.
export async function earlyCoverage(adapter,strictFromDay){
 const first=(await adapter.all(FIRST_SQL,[]))[0]?.start;
 const historySince=first==null?null:madridDayKey(Number(first));
 const days=[];
 for(let day=historySince;day&&day<strictFromDay;day=addDays(day,1))
  if(Number((await adapter.all(EARLY_DAY_SQL,[dayStartMs(day),dayStartMs(addDays(day,1))]))[0].n))days.push(day);
 return {historySince,earlyCoveredDays:days};
}

export async function beginRarityRepair(adapter,runId){
 if(!runId)throw new Error('rarity_repair_run_required');
 if(!(await present(adapter)))return {present:false};
 await adapter.run(BEGIN_SQL,[runId]);
 const held=(await adapter.all(STATE_SQL,[]))[0]?.repair_run;
 if(held!==runId)throw new Error('rarity_repair_held: '+held);
 return {present:true};
}

export async function finishRarityRepair(adapter,runId,filmIds){
 if(!(await present(adapter)))return {present:false};
 const state=(await adapter.all(STATE_SQL,[]))[0];
 if(state?.repair_run!==runId)throw new Error('rarity_repair_not_held');
 const ids=[...new Set(filmIds.filter(Boolean))],survivors=new Set();
 for(let at=0;at<ids.length;at+=PAGE){
  const last=new Map();
  for(const row of await adapter.all(SURVIVOR_SQL,[JSON.stringify(ids.slice(at,at+PAGE))]))last.set(row.root,row.id);
  for(const id of last.values())survivors.add(id);
 }
 const marked=[...survivors];
 for(let at=0;at<marked.length;at+=PAGE)await adapter.run(STALE_SQL,[JSON.stringify(marked.slice(at,at+PAGE)),runId]);
 if(state.strict_from_day){
  const {historySince,earlyCoveredDays}=await earlyCoverage(adapter,state.strict_from_day);
  await adapter.run('UPDATE film_airing_rarity_state SET early_covered_days=?,history_since=COALESCE(?,history_since) WHERE id=1 AND repair_run=?',[JSON.stringify(earlyCoveredDays),historySince,runId]);
 }
 await adapter.run('UPDATE film_airing_rarity_state SET repair_run=NULL WHERE id=1 AND repair_run=?',[runId]);
 return {present:true,markedStale:marked.length};
}
