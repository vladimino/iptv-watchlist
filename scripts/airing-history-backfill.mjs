// ADR 0298 / AIR-1132: the ONE-OFF backfill of airing_history from the retained published runs. NOT RUN. Dry run (reads only) unless --apply --confirm apply-airing-history-backfill.
// Never run by a deploy or a schedule; a production run is a separate owner operation approval (docs/runbooks/airing-history-backfill.md).
// Same rule as the live capture: the slots of each published run that had started by that run's `published_at` (else `created_at`).
// The runs are walked newest first and an older run never replaces a row: it only fills a missing reference or canonical Film of the same Film. So the latest capture wins, also over rows
// that live publications have already written, and a repeated run changes nothing. Rows without canonical_film_id stay NULL: nothing is resolved or guessed here.
//   node scripts/airing-history-backfill.mjs                                                   counts only
//   node scripts/airing-history-backfill.mjs --apply --confirm apply-airing-history-backfill
//   --page <n>   rows of one statement (default 2000, at most 5000)
// Credentials: D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN (the existing D1 operator variables).
import {pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget} from './published-epg-production.mjs';
import {beginRarityRepair,finishRarityRepair} from '../src/airing-rarity-repair.js';
import {AIRING_HISTORY_COLUMNS,AIRING_HISTORY_CUTOFF,AIRING_HISTORY_PROBE_SQL,AIRING_HISTORY_SELECT} from '../src/published-epg.js';

export const CONFIRMATION='apply-airing-history-backfill';
const DEFAULT_PAGE=2000,MAX_PAGE=5000;
const RUNS_SQL="SELECT programme_run_id AS run FROM published_epg_generation WHERE phase='published' ORDER BY COALESCE(published_at,created_at) DESC, programme_run_id DESC";
const WITHIN=' WHERE s.programme_run_id=? AND s.start_ms<='+AIRING_HISTORY_CUTOFF;
const AFTER=' AND (s.start_ms,s.channel_id,s.film_id)>(?,?,?)';
const ORDER=' ORDER BY s.start_ms,s.channel_id,s.film_id';
export const COUNT_SQL='SELECT COUNT(*) AS n FROM published_epg_show s INDEXED BY published_epg_show_by_generation'+WITHIN;
export const PAGE_END_SQL='SELECT s.start_ms AS start,s.channel_id AS channel,s.film_id AS film FROM published_epg_show s INDEXED BY published_epg_show_by_generation'+WITHIN+AFTER+ORDER+' LIMIT 1 OFFSET ?';
export const FILMS_SQL='SELECT DISTINCT canonical_film_id AS film FROM airing_history WHERE canonical_film_id IS NOT NULL';
const FILLED=['source_lid','source_tmdb','canonical_film_id'];
const insertSql=bounded=>'INSERT INTO airing_history ('+AIRING_HISTORY_COLUMNS+') '+AIRING_HISTORY_SELECT+WITHIN+AFTER+(bounded?' AND (s.start_ms,s.channel_id,s.film_id)<=(?,?,?)':'')+ORDER
 +' ON CONFLICT(channel_id,start_ms) DO UPDATE SET '+FILLED.map(column=>column+'=COALESCE(airing_history.'+column+',excluded.'+column+')').join(',')
 +' WHERE excluded.film_id IS airing_history.film_id AND ('+FILLED.map(column=>'(airing_history.'+column+' IS NULL AND excluded.'+column+' IS NOT NULL)').join(' OR ')+')';
export const PAGE_SQL=insertSql(true),LAST_PAGE_SQL=insertSql(false);

// `adapter` answers all(sql,params) and run(sql,params).
export async function backfill(adapter,{apply=false,page=DEFAULT_PAGE}={}){
 if(!Number.isInteger(page)||page<1||page>MAX_PAGE)throw new Error('page_invalid');
 if(!(await adapter.all(AIRING_HISTORY_PROBE_SQL,[])).length)throw new Error('airing_history_absent');
 const runs=(await adapter.all(RUNS_SQL,[])).map(row=>row.run);
 const report={apply,runs:runs.length,eligibleRows:0,statements:0};
 // ADR 0322: the airing rarity projection is held over the writes; an interrupted run leaves it held until a repeat finishes.
 const held=apply&&(await beginRarityRepair(adapter,CONFIRMATION)).present;
 for(const run of runs){
  report.eligibleRows+=Number((await adapter.all(COUNT_SQL,[run,run]))[0].n);
  if(!apply)continue;
  let after=[Number.MIN_SAFE_INTEGER,'',''];
  for(;;){
   const [end]=await adapter.all(PAGE_END_SQL,[run,run,...after,page-1]);
   const to=end?[Number(end.start),end.channel,end.film]:null;
   await adapter.run(to?PAGE_SQL:LAST_PAGE_SQL,[run,run,...after,...(to||[])]);
   report.statements++;
   if(!to)break;
   after=to;
  }
 }
 // Every Film of the history: a repeat of an interrupted run cannot know which ones the first try touched.
 if(held)await finishRarityRepair(adapter,CONFIRMATION,(await adapter.all(FILMS_SQL,[])).map(row=>row.film));
 return report;
}

export function parseArgs(argv){
 const out={apply:false,page:DEFAULT_PAGE};
 let confirm=null;
 for(let at=0;at<argv.length;at++){
  if(argv[at]==='--apply')out.apply=true;
  else if(argv[at]==='--page'&&argv[at+1])out.page=Number(argv[++at]);
  else if(argv[at]==='--confirm'&&argv[at+1])confirm=argv[++at];
  else throw new Error('usage');
 }
 if(out.apply&&confirm!==CONFIRMATION)throw new Error('confirm');
 return out;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const options=parseArgs(process.argv.slice(2));
 const adapter=createD1Adapter({target:productionTarget(process.env),databaseId:PRODUCTION_DATABASE_ID,retries:0});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new Error('target_identity_mismatch');
 console.log(JSON.stringify(await backfill(adapter,options),null,1));
}
