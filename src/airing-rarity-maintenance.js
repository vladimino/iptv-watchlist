// AIR-1270 / ADR 0322 section 5: the one level-triggered maintenance step of the Airing Rarity projection. It runs on the hourly invocation after the Notification Center step, with its own catch.
// It detects changes of airing days from the history itself (airing_history and the pinned run's started rows), recomputes only the affected Films and writes only rows that change.
// Inert while the tables are absent, while no fill has been started (fill_started_at and the earlier-day result are the owner's: this step never creates the state row or starts a fill),
// and while a history repair is in progress. Every write is a compare-and-set on `repair_run IS NULL`, the repair_epoch read before computing and, for a row, its revision.
// It writes only film_airing_rarity and film_airing_rarity_state; EPG and notifications never wait for it.
import {
 rarityTablesPresent,RARITY_ARCHIVE_MS,RARITY_KEPT_DAYS,RARITY_MAX_DAYS,RARITY_MIN_COVERED_DAYS,RARITY_WINDOW_DAYS,RARITY_REFILL_AFTER_MS,RARITY_REDIRECT_HOPS,RARITY_MARKED_SQL,
 addDays,coveredRarityDays,dayStartMs,parseDays,windowFirstDay,
} from './airing-rarity.js';
import {madridDayKey} from './domain/orchestration-policy.js';
import {database} from './film-person-authority.js';

export const RARITY_PAGE=200;        // rows of one candidate page
export const RARITY_MAX_WRITES=300;  // D1 allows 1 000 queries per invocation and the hourly tick shares them: after this many row writes the rest waits for the next pass
export const RARITY_MAX_PAGES=40;    // pages of one invocation; a longer backlog is finished by later passes from the stored cursor
export const RARITY_MAX_STATEMENTS=600; // soft cap on all statements of one invocation (reads and writes are D1 queries alike), checked before each page
const FILMS_PER_WRITE=90;            // statements of one D1 batch
const FAR=8e15;                      // "any start" for the current shows

const iso=ms=>new Date(ms).toISOString();
const chunks=(items,size)=>Array.from({length:Math.ceil(items.length/size)},(_,at)=>items.slice(at*size,at*size+size));
const many=async(db,sql,params=[])=>(await db.prepare(sql).bind(...params).all()).results;
const one=async(db,sql,params=[])=>db.prepare(sql).bind(...params).first();
const list=value=>JSON.stringify(value);

const STATE_SQL='SELECT * FROM film_airing_rarity_state WHERE id=1';
export const PINNED_SQL="SELECT a.programme_run_id AS run,COALESCE(g.published_at,g.created_at) AS at FROM published_epg_authority a CROSS JOIN published_epg_generation g ON g.programme_run_id=a.programme_run_id WHERE a.id=1 AND a.mode='d1' AND a.cutover='open'";
const SURVIVOR_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.to_film_id,f.depth+1 FROM f CROSS JOIN film_redirect r ON r.from_id=f.id WHERE f.depth<'+RARITY_REDIRECT_HOPS+') SELECT root,id FROM f ORDER BY depth';
const FAMILY_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.from_id,f.depth+1 FROM f CROSS JOIN film_redirect r ON r.to_film_id=f.id WHERE f.depth<'+RARITY_REDIRECT_HOPS+') SELECT root,id FROM f';
const ROWS_SQL='SELECT x.* FROM json_each(?) j CROSS JOIN film_airing_rarity x ON x.film_id=j.value';
const EPISODES_SQL='SELECT e.film_id,e.episode_at,e.silent,e.last_show_start_ms FROM json_each(?) j CROSS JOIN film_show_episode e ON e.film_id=j.value';

// The candidate sources of one pass, each a keyset page. The first bound of a page is the later of the range start and the cursor, so a page seeks there instead of rescanning the range.
// `history` and `pinned` name the Films of the observed slots, `latest_day` the rows that could have lost a day, `stale` the marked rows.
const PHASES=['history','pinned','latest_day','stale'];
const PAGE_SQL={
 history:'SELECT start_ms AS a,channel_id AS b,canonical_film_id AS film FROM airing_history INDEXED BY airing_history_by_start WHERE start_ms>=? AND (start_ms,channel_id)>(?,?) ORDER BY start_ms,channel_id LIMIT ?',
 pinned:'SELECT start_ms AS a,channel_id AS b,film_id AS c,canonical_film_id AS film FROM published_epg_show INDEXED BY published_epg_show_by_generation WHERE programme_run_id=? AND start_ms>=? AND start_ms<=? AND (start_ms,channel_id,film_id)>(?,?,?) ORDER BY start_ms,channel_id,film_id LIMIT ?',
 latest_day:'SELECT latest_day AS a,film_id AS b,film_id AS film FROM film_airing_rarity INDEXED BY film_airing_rarity_by_latest_day WHERE latest_day>=? AND (latest_day,film_id)>(?,?) ORDER BY latest_day,film_id LIMIT ?',
 stale:'SELECT film_id AS a,film_id AS film FROM film_airing_rarity WHERE film_id>? AND stale=1 ORDER BY film_id LIMIT ?',
};
const START={history:[Number.MIN_SAFE_INTEGER,''],pinned:[Number.MIN_SAFE_INTEGER,'',''],latest_day:['',''],stale:['']};
const keyOf={history:row=>[row.a,row.b],pinned:row=>[row.a,row.b,row.c],latest_day:row=>[row.a,row.b],stale:row=>[row.a]};

// Merges not yet folded in: a retired id that still has a row. Self-draining: a processed row is deleted.
const MERGED_SQL='SELECT x.film_id,x.revision FROM film_airing_rarity x CROSS JOIN film_redirect r ON r.from_id=x.film_id LIMIT ?';
// Episodes a snapshot is owed for. Self-draining: the recompute writes held_episode_at (inserting the row of a non-silent episode).
const EPISODE_DUE_SQL='SELECT e.film_id FROM film_show_episode e LEFT JOIN film_airing_rarity x ON x.film_id=e.film_id WHERE e.last_show_start_ms>=? AND CASE WHEN x.film_id IS NULL THEN e.silent=0 ELSE x.held_episode_at IS NOT e.episode_at END '
 +'AND NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=e.film_id) AND e.film_id>? ORDER BY e.film_id LIMIT ?';

// ADR 0291 history acceptance: every source reference of a slot is a trusted claim of the survivor.
const claim=(alias,scheme,column)=>'('+alias+'.'+column+' IS NULL OR EXISTS (SELECT 1 FROM film_external_id e WHERE e.film_id=p.root AND e.scheme=\''+scheme+'\' AND e.value='+alias+'.'+column+' AND e.trusted=1 AND e.conflicting=0))';
const claims=alias=>claim(alias,'letterboxd','source_lid')+' AND '+claim(alias,'tmdb','source_tmdb');
// The accepted slots of each Film's family: history rows (a slot the pinned run also holds is decided by the pinned row) united with the pinned run's rows up to `cut`.
// Binds: entries [[root, id, from, to], ...] (from <= start < to), run, cut, run, cut.
const slotsSql=(select,group)=>"WITH p(root,id,lo,hi) AS (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]') FROM json_each(?)) "
 +'SELECT '+select+' FROM (SELECT p.root AS root,h.start_ms AS start FROM p CROSS JOIN airing_history h INDEXED BY airing_history_by_film ON h.canonical_film_id=p.id AND h.start_ms>=p.lo AND h.start_ms<p.hi AND h.canonical_film_id IS NOT NULL WHERE '+claims('h')
 +' AND NOT EXISTS (SELECT 1 FROM published_epg_show o INDEXED BY published_epg_show_by_generation WHERE o.programme_run_id=? AND o.start_ms=h.start_ms AND o.channel_id=h.channel_id AND o.start_ms<=?) '
 +'UNION ALL SELECT p.root,s.start_ms FROM p CROSS JOIN published_epg_show s INDEXED BY published_epg_show_by_film ON s.canonical_film_id=p.id AND s.canonical_film_id IS NOT NULL AND s.programme_run_id=? AND s.start_ms>=p.lo AND s.start_ms<p.hi AND s.start_ms<=? WHERE '+claims('s')+') '+group;
export const SLOTS_SQL=slotsSql('root,start','');
export const LATEST_SQL=slotsSql('root,MAX(start) AS start','GROUP BY root');

const slotParams=(entries,pin,cut)=>[list(entries),pin.run,cut,pin.run,cut];
async function slots(db,sql,entries,pin,cut=pin.publishedMs){
 const out=new Map();
 for(const part of chunks(entries,RARITY_PAGE))for(const row of await many(db,sql,slotParams(part,pin,cut))){
  if(row.start==null)continue;
  if(!out.has(row.root))out.set(row.root,[]);
  out.get(row.root).push(Number(row.start));
 }
 return out;
}
const daysOf=(starts,from=null,before=null)=>[...new Set((starts??[]).map(madridDayKey))].filter(day=>(from===null||day>=from)&&(before===null||day<before)).sort().reverse();

async function familiesOf(db,ids){
 const out=new Map(ids.map(id=>[id,[id]]));
 for(const part of chunks(ids,RARITY_PAGE))for(const row of await many(db,FAMILY_SQL,[list(part)]))if(row.id!==row.root)out.get(row.root).push(row.id);
 return out;
}
export async function survivorsOf(db,ids){
 const out=new Set();
 for(const part of chunks([...new Set(ids)],RARITY_PAGE)){
  const last=new Map();
  for(const row of await many(db,SURVIVOR_SQL,[list(part)]))last.set(row.root,row.id);
  for(const id of last.values())out.add(id);
 }
 return [...out];
}

// ---- the recompute ----
const GUARD='EXISTS (SELECT 1 FROM film_airing_rarity_state g WHERE g.id=1 AND g.repair_run IS NULL AND g.repair_epoch=?)';
const COLUMNS=['recent_days','latest_day','rare_from','stale','held_episode_at','held_state','held_until','held_from_day','held_previous_day'];
const INSERT_SQL='INSERT INTO film_airing_rarity (film_id,'+COLUMNS.join(',')+') SELECT ?,'+COLUMNS.map(()=>'?').join(',')+' WHERE '+GUARD+' ON CONFLICT(film_id) DO NOTHING';
const UPDATE_SQL='UPDATE film_airing_rarity SET '+COLUMNS.map(column=>column+'=?').join(',')+',revision=revision+1 WHERE film_id=? AND revision=? AND '+GUARD;
const DELETE_SQL='DELETE FROM film_airing_rarity WHERE film_id=? AND revision=? AND '+GUARD;

// The snapshot of the episode (ADR 0322 section 3), as of before it.
async function snapshots(db,{films,families,pin,covered,historySince}){
 const derive=films.filter(film=>film.fromDay===undefined);
 if(derive.length){
  const entries=derive.flatMap(film=>families.get(film.id).map(id=>[film.id,id,Date.parse(film.episode.episode_at)-RARITY_ARCHIVE_MS,FAR]));
  // History and the pinned run's shows, started or not.
  const shows=await slots(db,SLOTS_SQL,entries,pin,FAR);
  for(const film of derive){
   const atDay=madridDayKey(Date.parse(film.episode.episode_at));
   const first=daysOf(shows.get(film.id)).at(-1);
   film.fromDay=first&&first<atDay?first:atDay;
  }
 }
 const window=films.flatMap(film=>families.get(film.id).map(id=>[film.id,id,dayStartMs(addDays(film.fromDay,-RARITY_WINDOW_DAYS)),dayStartMs(film.fromDay)]));
 const before=await slots(db,SLOTS_SQL,window,pin);
 const earlier=await slots(db,LATEST_SQL,films.flatMap(film=>families.get(film.id).map(id=>[film.id,id,0,dayStartMs(film.fromDay)])),pin);
 for(const film of films){
  const days=daysOf(before.get(film.id));
  const previous=daysOf(earlier.get(film.id))[0]??null;
  const coveredBefore=covered(addDays(film.fromDay,-RARITY_WINDOW_DAYS),addDays(film.fromDay,-1));
  const state=coveredBefore<RARITY_MIN_COVERED_DAYS?'unknown':days.length<=RARITY_MAX_DAYS?'rare':'not_rare';
  film.held={held_episode_at:film.episode.episode_at,held_state:state,held_until:state==='rare'?addDays(film.fromDay,RARITY_WINDOW_DAYS):null,held_from_day:film.fromDay,held_previous_day:previous};
 }
}

// Recomputes the given canonical (survivor) Films from the facts now stored and writes the rows that differ. `retired` rows (merge fold) are deleted in the same batch as their survivor.
// The fill uses the same function for its pages. Returns {written,lost}: `lost` counts compare-and-sets that did not hold, so the caller does not advance its cursor.
export async function recomputeRarity(db,filmIds,{state,pin,nowMs,coverage,retired=new Map()}){
 const today=madridDayKey(nowMs),ids=[...new Set(filmIds)];
 let written=0,lost=0;
 for(const part of chunks(ids,RARITY_PAGE)){
  // Rows are read before the facts: a writer that moves a row afterwards makes the compare-and-set fail.
  const rows=new Map((await many(db,ROWS_SQL,[list(part)])).map(row=>[row.film_id,row]));
  const families=await familiesOf(db,part);
  const episodes=new Map((await many(db,EPISODES_SQL,[list(part)])).map(row=>[row.film_id,row]));
  const entries=(from,to)=>part.flatMap(film=>families.get(film).map(id=>[film,id,from,to]));
  const windowFrom=dayStartMs(windowFirstDay(today));
  const inWindow=await slots(db,SLOTS_SQL,entries(windowFrom,FAR),pin);
  const older=await slots(db,LATEST_SQL,entries(0,windowFrom),pin);
  const films=new Map(),due=[];
  for(const id of part){
   const row=rows.get(id),episode=episodes.get(id),days=[...new Set([...daysOf(inWindow.get(id)),...daysOf(older.get(id))])].sort().reverse().slice(0,RARITY_KEPT_DAYS);
   const current=!!episode&&Number(episode.last_show_start_ms)>=nowMs-RARITY_ARCHIVE_MS;
   const film={id,row,episode,current,days,held:{held_episode_at:null,held_state:null,held_until:null,held_from_day:null,held_previous_day:null}};
   films.set(id,film);
   // A snapshot of the episode: of a current one, or again of the one already held.
   if(!episode||!(current||row?.held_episode_at===episode.episode_at)){
    // An older snapshot stays as it is while its episode is not the current one.
    if(row)for(const key of Object.keys(film.held))film.held[key]=row[key];
    continue;
   }
   const taken=row?.held_episode_at===episode.episode_at&&row.held_from_day!=null;
   if(Number(episode.silent)&&!taken){film.held={...film.held,held_episode_at:episode.episode_at,held_state:'unknown'};continue;}
   if(taken)film.fromDay=row.held_from_day;
   due.push(film);
  }
  if(due.length)await snapshots(db,{films:due,families,pin,covered:coverage,historySince:state.history_since});
  const statements=[];
  for(const film of films.values()){
   const {id,row,days,held}=film,group=[];
   const next={recent_days:list(days),latest_day:days[0]??null,rare_from:days.length<RARITY_KEPT_DAYS?null:addDays(days[RARITY_MAX_DAYS],RARITY_WINDOW_DAYS),stale:0,...held};
   // A row without days exists only for the snapshot of a current non-silent episode.
   const needed=days.length>0||!!film.episode&&film.current&&!Number(film.episode.silent);
   const values=COLUMNS.map(column=>next[column]);
   if(!needed){if(row)group.push([DELETE_SQL,[id,row.revision,state.repair_epoch]]);}
   else if(!row)group.push([INSERT_SQL,[id,...values,state.repair_epoch]]);
   else if(COLUMNS.some(column=>row[column]!==next[column]))group.push([UPDATE_SQL,[...values,id,row.revision,state.repair_epoch]]);
   for(const gone of retired.get(id)??[])group.push([DELETE_SQL,[gone.film_id,gone.revision,state.repair_epoch]]);
   if(group.length)statements.push(group);
  }
  let batch=[];
  const flush=async()=>{
   if(!batch.length)return;
   for(const result of await db.batch(batch.map(([sql,params])=>db.prepare(sql).bind(...params)))){const n=Number(result?.meta?.changes??0);written+=n;if(!n)lost++;}
   batch=[];
  };
  for(const group of statements){if(batch.length+group.length>FILMS_PER_WRITE)await flush();batch.push(...group);}
  await flush();
 }
 return {written,lost};
}

// The candidates whose observed days from `from` on would change their recent_days (ADR 0322 section 5: a page only names candidates, the decision is over the whole range).
async function changedOf(db,ids,{pin,fromDay}){
 const changed=[];
 for(const part of chunks(ids,RARITY_PAGE)){
  const rows=new Map((await many(db,ROWS_SQL,[list(part)])).map(row=>[row.film_id,row]));
  const families=await familiesOf(db,part);
  const observed=await slots(db,SLOTS_SQL,part.flatMap(film=>families.get(film).map(id=>[film,id,dayStartMs(fromDay),FAR])),pin);
  for(const id of part){
   const row=rows.get(id),seen=daysOf(observed.get(id)),stored=parseDays(row?.recent_days);
   const added=seen.some(day=>!stored.includes(day)&&(stored.length<RARITY_KEPT_DAYS||day>stored[stored.length-1]));
   const gone=stored.some(day=>day>=fromDay&&!seen.includes(day));
   if(row?.stale||added||gone)changed.push(id);
  }
 }
 return changed;
}

// ---- the step ----
const EPOCH_GUARD=' WHERE id=1 AND repair_run IS NULL AND repair_epoch=?';
async function saveState(db,state,values){
 const keys=Object.keys(values);
 const [result]=await db.batch([db.prepare('UPDATE film_airing_rarity_state SET '+keys.map(key=>key+'=?').join(',')+EPOCH_GUARD).bind(...keys.map(key=>values[key]),state.repair_epoch)]);
 return Number(result?.meta?.changes??0)===1;
}

// Counts the statements the pass sends (each prepared read, and each statement of a batch).
function counted(db){
 const used={statements:0};
 const wrap=bound=>({bound,first:()=>{used.statements++;return bound.first();},all:()=>{used.statements++;return bound.all();}});
 return {used,db:{prepare:sql=>{const prepared=db.prepare(sql);return {bind:(...params)=>wrap(prepared.bind(...params)),first:()=>{used.statements++;return prepared.first();}};},
  batch:items=>{used.statements+=items.length;return db.batch(items.map(item=>item.bound??item));}}};
}

async function step(env,{nowMs,pageSize,maxPages,maxStatements}){
 const raw=database(env);
 if(!raw||!(await rarityTablesPresent(raw)))return {outcome:'inert',reason:'schema_absent'};
 const {db,used}=counted(raw);
 const spent=()=>written>=RARITY_MAX_WRITES||used.statements>=maxStatements;
 let written=0;
 const state=await one(db,STATE_SQL);
 if(!state?.fill_started_at||!state.strict_from_day)return {outcome:'inert',reason:'not_filled'};
 if(state.repair_run!=null)return {outcome:'inert',reason:'repair_in_progress'};
 if(Number(state.needs_refill)&&state.fill_completed_at)return {outcome:'needs_refill'};
 const head=await one(db,PINNED_SQL),publishedMs=Date.parse(head?.at??'');
 if(!head||!Number.isFinite(publishedMs))return {outcome:'generation_unreadable'};
 const pin={run:head.run,publishedMs};
 // While a fill is running the range reaches back to its start; after it, to the last covered publication.
 const marks=[state.maintained_published_at,state.fill_completed_at?null:state.fill_started_at].filter(Boolean).sort();
 const base=Date.parse(marks[marks.length-1]??state.fill_started_at);
 if(nowMs-base>RARITY_REFILL_AFTER_MS){await saveState(db,state,{needs_refill:1,detect_phase:null,detect_cursor:null,target_published_at:null});return {outcome:'needs_refill'};}
 const fromMs=base-RARITY_ARCHIVE_MS,fromDay=madridDayKey(fromMs);
 // Every retained header: a held episode can reach back further than the window.
 const generations=await many(db,RARITY_MARKED_SQL,['']);
 const earlyDays=parseDays(state.early_covered_days);
 const coverage=(from,to)=>coveredRarityDays({generations,strictFromDay:state.strict_from_day,earlyDays,historySince:state.history_since,from,to}).size;
 const context={state,pin,nowMs,coverage};
 let pages=0,candidates=0,lost=0,complete=true;
 const apply=async(ids,options={})=>{
  if(!ids.length&&!options.retired)return;
  const out=await recomputeRarity(db,ids,{...context,...options});
  written+=out.written;lost+=out.lost;
 };

 // 1. Merges.
 for(;;){
  const merged=await many(db,MERGED_SQL,[pageSize]);
  if(!merged.length)break;
  if(pages++>=maxPages||spent()){complete=false;break;}
  const retired=new Map(),survivors=[];
  for(const row of merged){
   const [survivor]=await survivorsOf(db,[row.film_id]);
   if(survivor===row.film_id)continue;  // a cycle or a chain past the bound: left as is, the Film reads unknown
   if(!retired.has(survivor)){retired.set(survivor,[]);survivors.push(survivor);}
   retired.get(survivor).push(row);
  }
  if(!survivors.length)break;
  candidates+=survivors.length;
  const before=lost;
  await apply(survivors,{retired});
  if(lost>before){complete=false;break;}
 }

 // 2. Episodes owed a snapshot, before the candidate sources: a new episode's notification waits for this row, and a long backlog of the
 // sources takes several passes under the write cap. The set is self-draining, so a later pass reaches the sources.
 let after='';
 while(complete){
  const due=(await many(db,EPISODE_DUE_SQL,[nowMs-RARITY_ARCHIVE_MS,after,pageSize])).map(row=>row.film_id);
  if(!due.length)break;
  if(pages++>=maxPages||spent()){complete=false;break;}
  candidates+=due.length;
  const before=lost;
  await apply(due);
  if(lost>before){complete=false;break;}
  after=due[due.length-1];
  if(due.length<pageSize)break;
 }

 // 3. The paged candidate sources, from the stored cursor.
 let phase=state.detect_phase??PHASES[0],cursor=state.detect_cursor?JSON.parse(state.detect_cursor):null;
 const target=state.detect_phase?state.target_published_at:iso(publishedMs);
 let at=PHASES.indexOf(phase);
 while(complete&&at<PHASES.length){
  if(pages++>=maxPages||spent()){complete=false;break;}
  phase=PHASES[at];
  const key=cursor??START[phase];
  const params=phase==='history'?[Math.max(fromMs,key[0]),...key,pageSize]:phase==='pinned'?[pin.run,key[0],pin.publishedMs,...key,pageSize]:phase==='latest_day'?[fromDay>key[0]?fromDay:key[0],...key,pageSize]:[...key,pageSize];
  const rows=await many(db,PAGE_SQL[phase],params);
  const named=await survivorsOf(db,rows.map(row=>row.film).filter(Boolean));
  candidates+=named.length;
  const before=lost;
  await apply(phase==='stale'?named:await changedOf(db,named,{pin,fromDay}));
  if(lost>before){complete=false;break;}
  if(rows.length<pageSize){at++;cursor=null;if(at<PHASES.length&&!(await saveState(db,state,{detect_phase:PHASES[at],detect_cursor:null,target_published_at:target})))complete=false;}
  else{cursor=keyOf[phase](rows[rows.length-1]);if(!(await saveState(db,state,{detect_phase:phase,detect_cursor:list(cursor),target_published_at:target})))complete=false;}
 }

 if(complete&&!(await saveState(db,state,{maintained_published_at:target,last_success_at:iso(nowMs),detect_phase:null,detect_cursor:null,target_published_at:null})))complete=false;
 return {outcome:complete?'ok':'partial',pages,candidates,written,lost};
}

// The hourly entry. It never throws; one typed log line per run past the schema probe, with no film id or title in it.
export async function maintainAiringRarity(env,{now=Date.now(),pageSize=RARITY_PAGE,maxPages=RARITY_MAX_PAGES,maxStatements=RARITY_MAX_STATEMENTS,log=line=>console.log(line)}={}){
 const started=Date.now();
 let result;
 try{result=await step(env,{nowMs:now,pageSize,maxPages,maxStatements});}
 catch(error){result={outcome:'failed',reason:String(error?.message||error).slice(0,160)};}
 if(result.outcome!=='inert')log(JSON.stringify({event:'airing_rarity_pass',...result,ms:Date.now()-started}));
 return result;
}
