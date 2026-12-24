// AIR-1035: the ONE-OFF start value of film.personal_updated_at (migration 0096) from the owner's actions of the last 30 days. Dry run unless --apply --confirm apply.
// Never run by a deploy or a schedule; a production run is a separate owner operation approval.
// Bulk imports are excluded (personal_fact sources 'letterboxd_export' and 'letterboxd_films_list'; a Watchlist bootstrap has no change rows). Idempotent: it never lowers a stored value.
//   node scripts/air-1035-recent-backfill.mjs                          counts only
//   node scripts/air-1035-recent-backfill.mjs --apply --confirm apply
//   --since <ISO>   start of the window (default: 30 days before now); pin it to repeat the reviewed dry run exactly.
// Credentials: D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN (the existing D1 operator variables).
import {pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget} from './published-epg-production.mjs';

export const WINDOW_DAYS=30;
const ISO=column=>"strftime('%Y-%m-%dT%H:%M:%fZ',"+column+')';
const BY_LID=value=>"JOIN film_external_id e ON e.scheme='letterboxd' AND e.value="+value+' AND e.trusted=1 AND e.conflicting=0';
// One row per action: (source, film_id, at). The one `?` inside it is the start of the window.
const ACTIONS='WITH actions(source,film_id,at) AS ('
 +"SELECT 'watchlist',e.film_id,"+ISO('s.observed_at')+' FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id '+BY_LID('c.lid')
 +" UNION ALL SELECT 'fact:'||kind||':'||source,film_id,"+ISO('observed_at')+" FROM personal_fact WHERE source NOT IN ('letterboxd_export','letterboxd_films_list')"
 +" UNION ALL SELECT 'started',e.film_id,"+ISO("json_extract(m.last_event_json,'$.at')")+' FROM started_mark m JOIN film_external_id e ON e.trusted=1 AND e.conflicting=0 '
 +"AND ((e.scheme='letterboxd' AND e.value=m.id) OR (e.scheme='tmdb' AND e.value=CAST(json_extract(m.last_event_json,'$.film.tmdb') AS TEXT)))"
 +" UNION ALL SELECT 'anticipated',film_id,"+ISO('subscribed_at')+' FROM film_anticipation'
 +'), latest(film_id,at) AS (SELECT a.film_id,MAX(a.at) FROM actions a JOIN film f ON f.id=a.film_id WHERE a.at>='+ISO('?')+' GROUP BY a.film_id) ';
export const SOURCES_SQL=ACTIONS+'SELECT source,COUNT(*) AS actions,COUNT(DISTINCT film_id) AS films FROM actions WHERE at>='+ISO('?')+' GROUP BY source ORDER BY source';
export const TOTAL_SQL=ACTIONS+"SELECT COUNT(*) AS films,COALESCE(SUM(CASE WHEN l.at>COALESCE(f.personal_updated_at,'') THEN 1 ELSE 0 END),0) AS wouldChange FROM latest l JOIN film f ON f.id=l.film_id";
export const APPLY_SQL=ACTIONS+"UPDATE film SET personal_updated_at=l.at FROM latest l WHERE film.id=l.film_id AND l.at>COALESCE(film.personal_updated_at,'')";

// `adapter` answers all(sql,params) and run(sql,params).
export async function backfill(adapter,{since,apply=false}){
 if(!Number.isFinite(Date.parse(since)))throw new Error('since_invalid');
 const read=async()=>(await adapter.all(TOTAL_SQL,[since]))[0];
 const sources=await adapter.all(SOURCES_SQL,[since,since]);
 const before=await read();
 const report={since,apply,sources,films:Number(before.films),wouldChange:Number(before.wouldChange)};
 if(!apply)return report;
 await adapter.run(APPLY_SQL,[since]);
 return {...report,remaining:Number((await read()).wouldChange)};
}

export function parseArgs(argv,now=Date.now()){
 const out={apply:false,since:new Date(now-WINDOW_DAYS*86400000).toISOString()};
 let confirm=null;
 for(let at=0;at<argv.length;at++){
  if(argv[at]==='--apply')out.apply=true;
  else if(argv[at]==='--since'&&argv[at+1])out.since=argv[++at];
  else if(argv[at]==='--confirm'&&argv[at+1])confirm=argv[++at];
  else throw new Error('usage');
 }
 if(out.apply&&confirm!=='apply')throw new Error('confirm');
 if(Date.parse(out.since)<now-(WINDOW_DAYS+1)*86400000)throw new Error('since_older_than_window');
 return out;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const options=parseArgs(process.argv.slice(2));
 const adapter=createD1Adapter({target:productionTarget(process.env),databaseId:PRODUCTION_DATABASE_ID,retries:0});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new Error('target_identity_mismatch');
 console.log(JSON.stringify(await backfill(adapter,options),null,1));
}
