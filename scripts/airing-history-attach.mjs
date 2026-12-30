// AIR-1132 follow-up: the ONE-OFF attach of unattached airing_history rows (canonical_film_id IS NULL) to the canonical Film that the same source key `film_id` already names on other rows of the table.
// NOT RUN. Dry run (reads only) unless --apply or --revert with its --confirm. Never run by a deploy or a schedule (docs/runbooks/airing-history-attach.md).
// `film_id` is the published document's storage key: a member's Letterboxd lid, or `tmdb_<n>`. It is not a provider-assigned programme id. A row is attached only when nothing disagrees:
//  - the attached rows of its key name exactly one Film after film_redirect is followed, and that Film exists;
//  - the shared identity resolver (`resolveAttachments`, with the pair veto) attaches the row's references together with its key (a lid key is a lid, `tmdb_<n>` a TMDB id) to that same Film;
//  - its source_lid / source_tmdb, if it has them, are not different from the key or from those of the attached rows;
//  - its epg_title is one that an attached row of the key carries (--include-other-titles lifts only this check).
// --from-key (AIR-1278) also attaches the rows of a key that has NO attached row: the typed identity is the key itself (`tmdb_<n>` a TMDB movie, else a lid), proven by the same resolver, never by the Film id string
// or a title. It therefore does not compare titles for any row (so a canary or an interrupted run resumes), and leaves every row of a key whose unattached rows carry different source references.
// The update carries the resolver's capture guard and the row as planned: a claim, redirect or row that moved between the plan and the statement writes nothing for that row.
// (The unary plus keeps SQLite off airing_history_by_film: each row is sought by its primary key.)
// Nothing is guessed from a title, and nothing is deleted. Only NULL becomes a value, so a repeated or interrupted run is safe.
//   node scripts/airing-history-attach.mjs [--from-key] [--plan-out <file>]                       dry run: counts, examples, cost; --plan-out writes the planned rows with their before-image
//   node scripts/airing-history-attach.mjs --apply --confirm attach-airing-history --manifest <file>
//   node scripts/airing-history-attach.mjs --revert --confirm revert-airing-history-attach --manifest <file>
//   --batch <n>  rows of one statement (default 500, at most 1000)   --limit <n>  attach at most n rows in this run (a canary)
// Credentials: D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN (the existing D1 operator variables).
import {appendFileSync,readFileSync,writeFileSync,existsSync,truncateSync} from 'node:fs';
import {basename} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createD1Adapter,renderSql} from './d1-adapter.mjs';
import {PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,createPublishedBinding} from './published-epg-production.mjs';
import {resolveAttachments,tupleKey} from '../src/availability-binding.js';
import {createStatementBudget,captureGuardSql} from '../src/film-aggregate-resolver.js';
import {AIRING_HISTORY_PROBE_SQL} from '../src/published-epg.js';
import {beginRarityRepair,finishRarityRepair} from '../src/airing-rarity-repair.js';

export const CONFIRMATION='attach-airing-history';
export const REVERT_CONFIRMATION='revert-airing-history-attach';
const DEFAULT_BATCH=500,MAX_BATCH=1000,MAX_STATEMENT_BYTES=90000,READ_PAGE=5000,MAX_HOPS=8;
// The one-off resolves the whole set at once, so its statement budget is far above a publish pass; exhausting it stops the run.
const RESOLVE_CHUNK=500,RESOLVE_BUDGET=100000;
const RESOLVER_FAILURES=new Set(['unavailable','budget_exceeded','canonical_read_unavailable','film_person_unavailable','film_person_held']);

export const UNATTACHED_SQL='SELECT channel_id AS c,start_ms AS s,film_id AS k,source_lid AS lid,source_tmdb AS tmdb,epg_title AS title,basis FROM airing_history WHERE +canonical_film_id IS NULL AND (channel_id,start_ms)>(?,?) ORDER BY channel_id,start_ms LIMIT ?';
export const ATTACHED_SQL='SELECT channel_id AS c,start_ms AS s,film_id AS k,source_lid AS lid,source_tmdb AS tmdb,epg_title AS title,canonical_film_id AS f FROM airing_history WHERE +canonical_film_id IS NOT NULL AND (channel_id,start_ms)>(?,?) ORDER BY channel_id,start_ms LIMIT ?';
const REDIRECTS_SQL='SELECT from_id,to_film_id FROM film_redirect';
const TUPLES="(SELECT json_extract(value,'$[0]') AS c,json_extract(value,'$[1]') AS s,json_extract(value,'$[2]') AS k,json_extract(value,'$[3]') AS f FROM json_each(?)) AS j";
const SAME_SLOT='airing_history.channel_id=j.c AND airing_history.start_ms=j.s AND airing_history.film_id=j.k';
// One bind: {"c":[capture payload, ...],"t":[[channel, start, key, film, lid, tmdb, title, capture index, second index|null], ...]}. Each capture is evaluated once; a row whose capture no longer holds is not in `j`.
export const ATTACH_SQL='WITH a(j) AS (SELECT ?), cap(i,ok) AS MATERIALIZED (SELECT k.key, CASE WHEN '+captureGuardSql('k.value')+" THEN 1 ELSE 0 END FROM a, json_each(json_extract(a.j,'$.c')) k), "
 +"j(c,s,k,f,lid,tmdb,title) AS MATERIALIZED (SELECT "+[0,1,2,3,4,5,6].map(at=>"json_extract(t.value,'$["+at+"]')").join(',')+" FROM a, json_each(json_extract(a.j,'$.t')) t "
 +"WHERE (SELECT ok FROM cap WHERE i=json_extract(t.value,'$[7]'))=1 AND (json_extract(t.value,'$[8]') IS NULL OR (SELECT ok FROM cap WHERE i=json_extract(t.value,'$[8]'))=1)) "
 +'UPDATE airing_history SET canonical_film_id=j.f FROM j WHERE '+SAME_SLOT+' AND airing_history.source_lid IS j.lid AND airing_history.source_tmdb IS j.tmdb AND airing_history.epg_title IS j.title AND +airing_history.canonical_film_id IS NULL';
export const REVERT_SQL='UPDATE airing_history SET canonical_film_id=NULL FROM '+TUPLES+' WHERE '+SAME_SLOT+' AND +airing_history.canonical_film_id=j.f';
export const HELD_SQL='SELECT COUNT(*) AS n FROM '+TUPLES+' CROSS JOIN airing_history ON '+SAME_SLOT+' WHERE +airing_history.canonical_film_id=j.f';

const REMOVED_PROBE_SQL="SELECT 1 AS ok FROM sqlite_master WHERE type='view' AND name='film_removed'";
const REMOVED_SQL='SELECT film_id FROM film_removed';
const WATCHLIST_SQL="SELECT e.film_id AS film FROM watchlist_member m CROSS JOIN film_external_id e ON e.scheme='letterboxd' AND e.value=m.lid AND e.trusted=1 AND e.conflicting=0 WHERE m.snapshot_id=(SELECT snapshot_id FROM watchlist_current WHERE id=1)";
export const FILM_SLOTS_SQL='SELECT h.start_ms AS s FROM json_each(?) j CROSS JOIN airing_history h INDEXED BY airing_history_by_film ON h.canonical_film_id=j.value';
const EXAMPLES=10;
const madrid=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'});
const titleKey=text=>String(text??'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
// The resolver references of a row: its own source references, completed by what its key states.
export function rowTuple(row){
 const tmdb=/^tmdb_([1-9]\d*)$/.exec(row.k);
 return {lid:row.lid!=null?String(row.lid):tmdb?null:row.k,tmdb:row.tmdb!=null?String(row.tmdb):tmdb?tmdb[1]:null};
}
// tupleKey -> {survivor} or {reason}. A resolver that could not read stops the run: it is not a verdict about a row.
async function resolve(adapter,tuples){
 const env=createPublishedBinding(adapter),budget=createStatementBudget(RESOLVE_BUDGET),out=new Map(),list=[...tuples.values()];
 for(let at=0;at<list.length;at+=RESOLVE_CHUNK){
  const {attached,unattached}=await resolveAttachments(env,list.slice(at,at+RESOLVE_CHUNK),{budget});
  const failed=unattached.find(item=>RESOLVER_FAILURES.has(item.reason));
  if(failed)throw new Error('resolver_unavailable: '+failed.reason);
  for(const item of [...attached,...unattached])out.set(tupleKey(item.lid,item.tmdb),item);
 }
 return out;
}

async function scan(adapter,sql,visit){
 let after=['',Number.MIN_SAFE_INTEGER];
 for(;;){
  const rows=await adapter.all(sql,[...after,READ_PAGE]);
  rows.forEach(visit);
  if(rows.length<READ_PAGE)return;
  after=[rows.at(-1).c,Number(rows.at(-1).s)];
 }
}

// What the plan would change, beyond the counts: Films, removed and current Watchlist Films, Films that absorbed a merge and distinct Europe/Madrid days of Watchlist Films. Reads only.
async function describeRows(adapter,rows,redirects,survivor){
 const films=new Map();
 for(const item of rows){
  const [,start,key,film]=item.row;
  let entry=films.get(film);
  if(!entry)films.set(film,entry={keys:new Set(),starts:[]});
  entry.keys.add(key);entry.starts.push(start);
 }
 const removed=new Set((await adapter.all(REMOVED_PROBE_SQL,[])).length?(await adapter.all(REMOVED_SQL,[])).map(row=>survivor(row.film_id)):[]);
 const watchlist=new Set((await adapter.all(WATCHLIST_SQL,[])).map(row=>survivor(row.film)));
 const count=set=>{
  const chosen=[...films].filter(([film])=>set.has(film));
  return {films:chosen.length,keys:chosen.reduce((n,[,e])=>n+e.keys.size,0),rows:chosen.reduce((n,[,e])=>n+e.starts.length,0)};
 };
 const targets=new Set([...redirects.keys()].map(survivor));
 const examples=[];
 const listed=[...films].filter(([film])=>watchlist.has(film)).sort((a,b)=>b[1].starts.length-a[1].starts.length||(a[0]<b[0]?-1:1)).slice(0,EXAMPLES);
 for(const [film,entry] of listed){
  const family=[film,...[...redirects.keys()].filter(id=>survivor(id)===film)];
  const held=(await adapter.all(FILM_SLOTS_SQL,[JSON.stringify(family)])).map(row=>Number(row.s));
  const days=starts=>new Set(starts.map(start=>madrid.format(start))).size;
  examples.push({filmId:film,keys:[...entry.keys],slotsBefore:held.length,slotsAdded:entry.starts.length,daysBefore:days(held),daysAfter:days([...held,...entry.starts])});
 }
 const all={films:films.size,keys:new Set(rows.map(item=>item.row[2])).size,rows:rows.length};
 return {attach:{...all,tmdbKeyRows:rows.filter(item=>/^tmdb_/.test(item.row[2])).length,filmsWithSeveralKeys:[...films.values()].filter(e=>e.keys.size>1).length},removed:count(removed),watchlist:count(watchlist),redirectTargets:[...films.keys()].filter(film=>targets.has(film)).length,watchlistExamples:examples};
}

// Reads only. Returns the report and the rows to attach: {row: [channel, start, key, film], before: [lid, tmdb, title, basis], ref, captures}.
export async function plan(adapter,{includeOtherTitles=false,fromKey=false,describe=false}={}){
 if(!(await adapter.all(AIRING_HISTORY_PROBE_SQL,[])).length)throw new Error('airing_history_absent');
 const redirects=new Map((await adapter.all(REDIRECTS_SQL,[])).map(row=>[row.from_id,row.to_film_id]));
 // The survivor of a Film id, or null for a cycle or a chain longer than the resolver's bound.
 const survivor=id=>{for(let hop=0;hop<=MAX_HOPS;hop++){if(!redirects.has(id))return id;id=redirects.get(id);}return null;};
 const keys=new Map();
 await scan(adapter,ATTACHED_SQL,row=>{
  let key=keys.get(row.k);
  if(!key)keys.set(row.k,key={films:new Set(),lids:new Set(),tmdbs:new Set(),titles:new Set()});
  key.films.add(survivor(row.f));
  if(row.lid!=null)key.lids.add(String(row.lid));
  if(row.tmdb!=null)key.tmdbs.add(String(row.tmdb));
  key.titles.add(titleKey(row.title));
 });
 const open=[];
 await scan(adapter,UNATTACHED_SQL,row=>open.push(row));
 // One verdict per key from its attached rows (--from-key: or from the unattached rows' references); then the row's own references, the shared resolver and the title.
 const byKey=new Map();
 for(const row of open){if(!byKey.has(row.k))byKey.set(row.k,[]);byKey.get(row.k).push(row);}
 const verdicts=new Map();
 for(const [k,mine] of byKey){
  const key=keys.get(k),tmdb=/^tmdb_([1-9]\d*)$/.exec(k);
  const differsFromKey=(lids,tmdbs)=>lids.size>1||tmdbs.size>1||(tmdb?[...tmdbs].some(x=>x!==tmdb[1]):[...lids].some(x=>x!==k));
  if(!key){
   if(!fromKey){verdicts.set(k,{skip:'noAttachedRow'});continue;}
   const seen=field=>new Set(mine.filter(row=>row[field]!=null).map(row=>String(row[field])));
   verdicts.set(k,{film:null,skip:differsFromKey(seen('lid'),seen('tmdb'))?'sourceRefConflict':null,tmdb});
   continue;
  }
  const film=[...key.films][0];
  let skip=null;
  if(key.films.size>1)skip='ambiguousKey';
  else if(!film)skip='brokenRedirect';
  else if(differsFromKey(key.lids,key.tmdbs))skip='sourceRefConflict';
  verdicts.set(k,{film,skip,tmdb});
 }
 const differs=(mine,seen,named)=>mine!=null&&((seen.size&&!seen.has(String(mine)))||(named!=null&&String(mine)!==named));
 const candidates=[],tuples=new Map();
 const report={unattached:open.length,attachable:0,otherTitle:0,skipped:{noAttachedRow:0,ambiguousKey:0,brokenRedirect:0,sourceRefConflict:0,resolverUnattached:0,resolverOtherFilm:0,otherTitle:0},resolverReasons:{}};
 for(const row of open){
  const key=keys.get(row.k),verdict=verdicts.get(row.k);
  let skip=verdict.skip;
  if(!skip&&(differs(row.lid,key?.lids??new Set(),verdict.tmdb?null:row.k)||differs(row.tmdb,key?.tmdbs??new Set(),verdict.tmdb?verdict.tmdb[1]:null)))skip='sourceRefConflict';
  if(skip){report.skipped[skip]++;continue;}
  const tuple=rowTuple(row),id=tupleKey(tuple.lid,tuple.tmdb);
  tuples.set(id,tuple);
  candidates.push({row,key,film:verdict.film,id});
 }
 const resolved=await resolve(adapter,tuples);
 // A key without attached rows whose rows' references resolve to more than one Film is ambiguous as a whole.
 const named=new Map();
 for(const {row,key,id} of candidates){
  const film=resolved.get(id)?.survivor;
  if(!key&&film){if(!named.has(row.k))named.set(row.k,new Set());named.get(row.k).add(film);}
 }
 const rows=[];
 for(const {row,key,film,id} of candidates){
  const found=resolved.get(id);
  if(!found?.survivor){
   const reason=found?.reason||'no_answer';
   report.skipped.resolverUnattached++;report.resolverReasons[reason]=(report.resolverReasons[reason]||0)+1;
   continue;
  }
  if(!key&&named.get(row.k).size>1){report.skipped.ambiguousKey++;continue;}
  if(key&&found.survivor!==film){report.skipped.resolverOtherFilm++;continue;}
  if(key&&!fromKey){
   const title=titleKey(row.title);
   if(!title||!key.titles.has(title)){
    report.otherTitle++;
    if(!includeOtherTitles){report.skipped.otherTitle++;continue;}
   }
  }
  rows.push({row:[row.c,Number(row.s),row.k,found.survivor],before:[row.lid??null,row.tmdb??null,row.title??null,row.basis??null],ref:tuples.get(id),captures:found.captures});
 }
 report.attachable=rows.length;
 if(describe)Object.assign(report,await describeRows(adapter,rows,redirects,survivor));
 return {report,rows};
}

const manifestLine=item=>[...item.row,item.before];
const payload=part=>{
 const captures=[...new Set(part.flatMap(item=>item.captures))],at=new Map(captures.map((text,index)=>[text,index]));
 const tuples=part.map(({row,before,captures:mine})=>[...row,before[0],before[1],before[2],at.get(mine[0]),mine[1]===undefined?null:at.get(mine[1])]);
 return '{"c":['+captures.join(',')+'],"t":'+JSON.stringify(tuples)+'}';
};
// The guarded update's batches: by row count and by the size of the rendered statement.
export function guardedBatches(rows,size){
 const out=[],base=Buffer.byteLength(ATTACH_SQL),cost=text=>Buffer.byteLength(text.replaceAll("'","''"))+1;
 let part=[],seen=new Set(),bytes=base;
 for(const item of rows){
  const own=()=>item.captures.filter(text=>!seen.has(text)).reduce((n,text)=>n+cost(text),cost(JSON.stringify(manifestLine(item)))+40);
  let add=own();
  if(part.length&&(part.length>=size||bytes+add>MAX_STATEMENT_BYTES)){out.push(part);part=[];seen=new Set();bytes=base;add=own();}
  if(bytes+add>MAX_STATEMENT_BYTES)throw new Error('row_too_large');
  part.push(item);bytes+=add;item.captures.forEach(text=>seen.add(text));
 }
 if(part.length)out.push(part);
 return out;
}

// Sums the D1 meta of every response: the run's real read and write cost (rows_written includes index writes).
export function meteredFetch(fetchImpl,cost){
 return async(url,init)=>{
  const response=await fetchImpl(url,init);
  let body=null;try{body=await response.json();}catch{body=null;}
  for(const item of Array.isArray(body?.result)?body.result:[]){cost.rowsRead+=Number(item?.meta?.rows_read??0);cost.rowsWritten+=Number(item?.meta?.rows_written??0);}
  return {ok:response.ok,status:response.status,json:async()=>body};
 };
}

// Splits by row count and by the size of the rendered statement (D1 refuses a statement above 100 KB).
export function batches(rows,size,sql){
 const out=[];
 let part=[];
 for(const row of rows){
  if(part.length&&(part.length>=size||Buffer.byteLength(renderSql(sql,[JSON.stringify([...part,row])]))>MAX_STATEMENT_BYTES)){out.push(part);part=[];}
  part.push(row);
 }
 if(part.length)out.push(part);
 return out;
}

async function held(adapter,rows,size){
 let n=0;
 for(const part of batches(rows,size,HELD_SQL))n+=Number((await adapter.all(HELD_SQL,[JSON.stringify(part)]))[0].n);
 return n;
}

// `record(rows)` persists the rows of a statement BEFORE it is sent, so the manifest is always a superset of what was written.
export async function attach(adapter,{apply=false,batch=DEFAULT_BATCH,limit=Infinity,includeOtherTitles=false,fromKey=false,record=null,planOut=null,repairRun=CONFIRMATION,recorded=[]}={}){
 if(!Number.isInteger(batch)||batch<1||batch>MAX_BATCH)throw new Error('batch_invalid');
 if(!(limit===Infinity||(Number.isInteger(limit)&&limit>0)))throw new Error('limit_invalid');
 if(apply&&!record)throw new Error('manifest_required');
 const {report,rows}=await plan(adapter,{includeOtherTitles,fromKey,describe:true});
 planOut?.(rows.map(manifestLine));
 if(!apply)return {apply,...report};
 const chosen=rows.slice(0,limit);
 let statements=0;
 // ADR 0322: the airing rarity projection is held over the writes. `recorded` is what the manifest already names, so a repeat of an interrupted run covers its Films.
 const films=[...recorded,...chosen.map(item=>item.row)].map(row=>row[3]),protect=films.length>0;
 if(protect)await beginRarityRepair(adapter,repairRun);
 for(const part of guardedBatches(chosen,batch)){
  await record(part.map(manifestLine));
  await adapter.run(ATTACH_SQL,[payload(part)]);
  statements++;
 }
 if(protect)await finishRarityRepair(adapter,repairRun,films);
 const verified=await held(adapter,chosen.map(item=>item.row),batch);
 const after=(await plan(adapter,{includeOtherTitles,fromKey})).report;
 return {apply,...report,selected:chosen.length,statements,verified,ok:verified===chosen.length,after:{unattached:after.unattached,attachable:after.attachable}};
}

// Sets back to NULL exactly the manifest's rows that still hold the Film the manifest names.
export async function revert(adapter,rows,{batch=DEFAULT_BATCH,repairRun=CONFIRMATION}={}){
 const unique=[...new Map(rows.map(row=>row.slice(0,4)).map(row=>[JSON.stringify(row),row])).values()];
 const before=await held(adapter,unique,batch);
 if(unique.length)await beginRarityRepair(adapter,repairRun);
 for(const part of batches(unique,batch,REVERT_SQL))await adapter.run(REVERT_SQL,[JSON.stringify(part)]);
 if(unique.length)await finishRarityRepair(adapter,repairRun,unique.map(row=>row[3]));
 const left=await held(adapter,unique,batch);
 return {manifestRows:unique.length,reverted:before-left,ok:left===0};
}

// Only an unterminated last line is tolerated: its write was interrupted, so its statement was never sent. A broken complete line is an error.
export const readManifest=file=>readFileSync(file,'utf8').split('\n').slice(0,-1).filter(Boolean).map(line=>JSON.parse(line));
export const writeManifest=file=>rows=>{
 // Drop such a partial line before appending, or the next line would be glued to it.
 if(existsSync(file)){const bytes=readFileSync(file),end=bytes.lastIndexOf(10)+1;if(end<bytes.length)truncateSync(file,end);}
 appendFileSync(file,rows.map(row=>JSON.stringify(row)+'\n').join(''),{flush:true});
};

export function parseArgs(argv){
 const out={apply:false,revert:false,batch:DEFAULT_BATCH,limit:Infinity,includeOtherTitles:false,fromKey:false,manifest:null,planOut:null};
 let confirm=null;
 for(let at=0;at<argv.length;at++){
  const flag=argv[at],value=argv[at+1];
  if(flag==='--apply')out.apply=true;
  else if(flag==='--revert')out.revert=true;
  else if(flag==='--include-other-titles')out.includeOtherTitles=true;
  else if(flag==='--from-key')out.fromKey=true;
  else if(flag==='--plan-out'&&value){out.planOut=value;at++;}
  else if((flag==='--batch'||flag==='--limit')&&value){out[flag.slice(2)]=Number(value);at++;}
  else if(flag==='--manifest'&&value){out.manifest=value;at++;}
  else if(flag==='--confirm'&&value){confirm=value;at++;}
  else throw new Error('usage');
 }
 if(out.apply&&out.revert)throw new Error('usage');
 // The planned rows are not a manifest of writes: never the file that --revert reads.
 if(out.planOut&&(out.revert||out.planOut===out.manifest))throw new Error('usage');
 if((out.apply&&confirm!==CONFIRMATION)||(out.revert&&confirm!==REVERT_CONFIRMATION))throw new Error('confirm');
 if((out.apply||out.revert)&&!out.manifest)throw new Error('manifest_required');
 return out;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const options=parseArgs(process.argv.slice(2));
 if(options.revert&&!existsSync(options.manifest))throw new Error('manifest_absent');
 const cost={rowsRead:0,rowsWritten:0};
 const adapter=createD1Adapter({target:productionTarget(process.env),databaseId:PRODUCTION_DATABASE_ID,fetchImpl:meteredFetch(fetch,cost)});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new Error('target_identity_mismatch');
 // One repair run per manifest: an apply, its repeat and its revert take over the same state.
 const repairRun=options.manifest?CONFIRMATION+':'+basename(options.manifest):CONFIRMATION;
 const recorded=options.apply&&existsSync(options.manifest)?readManifest(options.manifest):[];
 const report=options.revert?await revert(adapter,readManifest(options.manifest),{...options,repairRun}):await attach(adapter,{...options,repairRun,recorded,record:options.apply?writeManifest(options.manifest):null,planOut:options.planOut?rows=>writeFileSync(options.planOut,rows.map(row=>JSON.stringify(row)+'\n').join(''),{flag:'wx'}):null});
 console.log(JSON.stringify({...report,cost},null,1));
 if(report.ok===false)process.exitCode=1;
}
