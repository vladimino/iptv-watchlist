// AIR-1132 follow-up: the ONE-OFF attach of unattached airing_history rows (canonical_film_id IS NULL) to the canonical Film that the same source key `film_id` already names on other rows of the table.
// NOT RUN. Dry run (reads only) unless --apply or --revert with its --confirm. Never run by a deploy or a schedule (docs/runbooks/airing-history-attach.md).
// `film_id` is the published document's storage key: a member's Letterboxd lid, or `tmdb_<n>`. It is not a provider-assigned programme id. A row is attached only when nothing disagrees:
//  - the attached rows of its key name exactly one Film after film_redirect is followed, and that Film exists;
//  - no trusted-claim check fails: the key's `letterboxd` / `tmdb` claim in film_external_id, if there is one, is trusted, not conflicting and resolves to the same Film;
//  - its source_lid / source_tmdb, if it has them, are not different from the key or from those of the attached rows;
//  - its epg_title is one that an attached row of the key carries (--include-other-titles lifts only this check).
// (The unary plus keeps SQLite off airing_history_by_film: each row is sought by its primary key.)
// Nothing is guessed from a title, and nothing is deleted. Only NULL becomes a value, so a repeated or interrupted run is safe.
//   node scripts/airing-history-attach.mjs                                                        dry run: counts only
//   node scripts/airing-history-attach.mjs --apply --confirm attach-airing-history --manifest <file>
//   node scripts/airing-history-attach.mjs --revert --confirm revert-airing-history-attach --manifest <file>
//   --batch <n>  rows of one statement (default 500, at most 1000)   --limit <n>  attach at most n rows in this run (a canary)
// Credentials: D1_BACKFILL_ACCOUNT_ID, D1_BACKFILL_API_TOKEN (the existing D1 operator variables).
import {appendFileSync,readFileSync,existsSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createD1Adapter,renderSql} from './d1-adapter.mjs';
import {PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget} from './published-epg-production.mjs';
import {AIRING_HISTORY_PROBE_SQL} from '../src/published-epg.js';

export const CONFIRMATION='attach-airing-history';
export const REVERT_CONFIRMATION='revert-airing-history-attach';
const DEFAULT_BATCH=500,MAX_BATCH=1000,MAX_STATEMENT_BYTES=90000,READ_PAGE=5000,LOOKUP_CHUNK=1000,MAX_HOPS=8;

export const UNATTACHED_SQL='SELECT channel_id AS c,start_ms AS s,film_id AS k,source_lid AS lid,source_tmdb AS tmdb,epg_title AS title FROM airing_history WHERE +canonical_film_id IS NULL AND (channel_id,start_ms)>(?,?) ORDER BY channel_id,start_ms LIMIT ?';
export const ATTACHED_SQL='SELECT channel_id AS c,start_ms AS s,film_id AS k,source_lid AS lid,source_tmdb AS tmdb,epg_title AS title,canonical_film_id AS f FROM airing_history WHERE +canonical_film_id IS NOT NULL AND (channel_id,start_ms)>(?,?) ORDER BY channel_id,start_ms LIMIT ?';
const REDIRECTS_SQL='SELECT from_id,to_film_id FROM film_redirect';
const CLAIMS_SQL="SELECT e.scheme AS scheme,e.value AS value,e.film_id AS film,e.trusted AS trusted,e.conflicting AS conflicting FROM json_each(?) j CROSS JOIN film_external_id e ON e.scheme=json_extract(j.value,'$[0]') AND e.value=json_extract(j.value,'$[1]')";
const FILMS_SQL='SELECT f.id AS id FROM json_each(?) j CROSS JOIN film f ON f.id=j.value';
const TUPLES="(SELECT json_extract(value,'$[0]') AS c,json_extract(value,'$[1]') AS s,json_extract(value,'$[2]') AS k,json_extract(value,'$[3]') AS f FROM json_each(?)) AS j";
const SAME_SLOT='airing_history.channel_id=j.c AND airing_history.start_ms=j.s AND airing_history.film_id=j.k';
export const ATTACH_SQL='UPDATE airing_history SET canonical_film_id=j.f FROM '+TUPLES+' WHERE '+SAME_SLOT+' AND +airing_history.canonical_film_id IS NULL';
export const REVERT_SQL='UPDATE airing_history SET canonical_film_id=NULL FROM '+TUPLES+' WHERE '+SAME_SLOT+' AND +airing_history.canonical_film_id=j.f';
export const HELD_SQL='SELECT COUNT(*) AS n FROM '+TUPLES+' CROSS JOIN airing_history ON '+SAME_SLOT+' WHERE +airing_history.canonical_film_id=j.f';

const titleKey=text=>String(text??'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const claimKey=key=>{const tmdb=/^tmdb_([1-9]\d*)$/.exec(key);return tmdb?['tmdb',tmdb[1]]:['letterboxd',key];};
const chunks=(list,size)=>Array.from({length:Math.ceil(list.length/size)},(_,i)=>list.slice(i*size,(i+1)*size));

async function scan(adapter,sql,visit){
 let after=['',Number.MIN_SAFE_INTEGER];
 for(;;){
  const rows=await adapter.all(sql,[...after,READ_PAGE]);
  rows.forEach(visit);
  if(rows.length<READ_PAGE)return;
  after=[rows.at(-1).c,Number(rows.at(-1).s)];
 }
}

// Reads only. Returns the report and the rows to attach.
export async function plan(adapter,{includeOtherTitles=false}={}){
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
 const wanted=[...new Set(open.map(row=>row.k))].filter(k=>keys.has(k));
 const claims=new Map();
 for(const part of chunks(wanted,LOOKUP_CHUNK))for(const row of await adapter.all(CLAIMS_SQL,[JSON.stringify(part.map(claimKey))])){
  const id=row.scheme+':'+row.value;
  if(!claims.has(id))claims.set(id,[]);
  claims.get(id).push(row);
 }
 const films=new Set();
 for(const part of chunks([...new Set(wanted.flatMap(k=>[...keys.get(k).films]).filter(Boolean))],LOOKUP_CHUNK))
  for(const row of await adapter.all(FILMS_SQL,[JSON.stringify(part)]))films.add(row.id);

 // One verdict per key; then the row's own references and title.
 const verdicts=new Map();
 for(const k of wanted){
  const key=keys.get(k),[scheme,value]=claimKey(k),film=[...key.films][0],own=claims.get(scheme+':'+value)||[];
  let skip=null;
  if(key.films.size>1)skip='ambiguousKey';
  else if(!film||!films.has(film))skip='brokenFilm';
  else if(key.lids.size>1||key.tmdbs.size>1||(scheme==='letterboxd'&&[...key.lids].some(x=>x!==value))||(scheme==='tmdb'&&[...key.tmdbs].some(x=>x!==value)))skip='sourceRefConflict';
  else if(own.some(row=>Number(row.trusted)!==1||Number(row.conflicting)!==0||survivor(row.film)!==film))skip='claimConflict';
  verdicts.set(k,{film,skip,claimed:own.length>0});
 }
 const report={unattached:open.length,attachable:0,attachableWithoutClaim:0,otherTitle:0,skipped:{noAttachedRow:0,ambiguousKey:0,brokenFilm:0,sourceRefConflict:0,claimConflict:0,otherTitle:0}};
 const rows=[];
 for(const row of open){
  const key=keys.get(row.k),verdict=verdicts.get(row.k);
  let skip=!key?'noAttachedRow':verdict.skip;
  const [scheme,value]=claimKey(row.k);
  if(!skip){
   const differs=(mine,seen,named)=>mine!=null&&((seen.size&&!seen.has(String(mine)))||(named&&String(mine)!==value));
   if(differs(row.lid,key.lids,scheme==='letterboxd')||differs(row.tmdb,key.tmdbs,scheme==='tmdb'))skip='sourceRefConflict';
   else if(!key.titles.has(titleKey(row.title))||!titleKey(row.title)){
    report.otherTitle++;
    if(!includeOtherTitles)skip='otherTitle';
   }
  }
  if(skip){report.skipped[skip]++;continue;}
  if(!verdict.claimed)report.attachableWithoutClaim++;
  rows.push([row.c,Number(row.s),row.k,verdict.film]);
 }
 report.attachable=rows.length;
 return {report,rows};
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
export async function attach(adapter,{apply=false,batch=DEFAULT_BATCH,limit=Infinity,includeOtherTitles=false,record=null}={}){
 if(!Number.isInteger(batch)||batch<1||batch>MAX_BATCH)throw new Error('batch_invalid');
 if(!(limit===Infinity||(Number.isInteger(limit)&&limit>0)))throw new Error('limit_invalid');
 if(apply&&!record)throw new Error('manifest_required');
 const {report,rows}=await plan(adapter,{includeOtherTitles});
 if(!apply)return {apply,...report};
 const chosen=rows.slice(0,limit);
 let statements=0;
 for(const part of batches(chosen,batch,ATTACH_SQL)){
  await record(part);
  await adapter.run(ATTACH_SQL,[JSON.stringify(part)]);
  statements++;
 }
 const verified=await held(adapter,chosen,batch);
 const after=(await plan(adapter,{includeOtherTitles})).report;
 return {apply,...report,selected:chosen.length,statements,verified,ok:verified===chosen.length,after:{unattached:after.unattached,attachable:after.attachable}};
}

// Sets back to NULL exactly the manifest's rows that still hold the Film the manifest names.
export async function revert(adapter,rows,{batch=DEFAULT_BATCH}={}){
 const unique=[...new Map(rows.map(row=>[JSON.stringify(row),row])).values()];
 const before=await held(adapter,unique,batch);
 for(const part of batches(unique,batch,REVERT_SQL))await adapter.run(REVERT_SQL,[JSON.stringify(part)]);
 const left=await held(adapter,unique,batch);
 return {manifestRows:unique.length,reverted:before-left,ok:left===0};
}

export const readManifest=file=>readFileSync(file,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));
export const writeManifest=file=>rows=>appendFileSync(file,rows.map(row=>JSON.stringify(row)+'\n').join(''),{flush:true});

export function parseArgs(argv){
 const out={apply:false,revert:false,batch:DEFAULT_BATCH,limit:Infinity,includeOtherTitles:false,manifest:null};
 let confirm=null;
 for(let at=0;at<argv.length;at++){
  const flag=argv[at],value=argv[at+1];
  if(flag==='--apply')out.apply=true;
  else if(flag==='--revert')out.revert=true;
  else if(flag==='--include-other-titles')out.includeOtherTitles=true;
  else if((flag==='--batch'||flag==='--limit')&&value){out[flag.slice(2)]=Number(value);at++;}
  else if(flag==='--manifest'&&value){out.manifest=value;at++;}
  else if(flag==='--confirm'&&value){confirm=value;at++;}
  else throw new Error('usage');
 }
 if(out.apply&&out.revert)throw new Error('usage');
 if((out.apply&&confirm!==CONFIRMATION)||(out.revert&&confirm!==REVERT_CONFIRMATION))throw new Error('confirm');
 if((out.apply||out.revert)&&!out.manifest)throw new Error('manifest_required');
 return out;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const options=parseArgs(process.argv.slice(2));
 if(options.revert&&!existsSync(options.manifest))throw new Error('manifest_absent');
 const adapter=createD1Adapter({target:productionTarget(process.env),databaseId:PRODUCTION_DATABASE_ID});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new Error('target_identity_mismatch');
 const report=options.revert?await revert(adapter,readManifest(options.manifest),options):await attach(adapter,{...options,record:options.apply?writeManifest(options.manifest):null});
 console.log(JSON.stringify(report,null,1));
 if(report.ok===false)process.exitCode=1;
}
