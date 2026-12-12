// ADR 0232 decision 6, AIR-743 (S13). The bounded, indexed candidate lookup of one Film against the pinned programme generation. Read only. No ledger scan, no R2, no network, no write.
// Reused from the unmerged AIR-697 lookup (PR #1226) and rebased onto the current chain. It does not deliver the AIR-697 SLA and it does not prove absence.
//
// Indexes it rides (no migration, no new index):
//   * `discovery_observation`: the index `discovery_observation_residence (residence, observation_key)` (or the primary key (source_key, observation_key)), as the planner chooses. The observation key is
//     `normalizedTitle|year` (`discoveryCandidateKey` in src/sources.js), so every observation of one normalized title, whatever its year, is the key range [`title|`, `title}`) ('}' follows '|').
//     One index range seek per title, never a table scan (query-plan evidence in tests/watchlist-discovery-coverage.mjs).
//   * `discovery_decision` primary key (observation_key): the decision of each candidate.
//   * `published_epg_show` primary key (programme_run_id, film_id, channel_id, start_ms): the showings the generation already holds for the Film, read from the authoritative D1 rows.
// Every title the Film has (original title, aliases, stored localizations) is looked up. Nothing is dropped silently: more titles than TITLES_MAX is `complete:false` (typed), never a shortened list.
// The lookup SELECTS candidates; it is not proof of absence. `absentProven` is always false here.

export const TITLES_MAX=400;
export const RANGE_BATCH=30;
// The exact-title window the ordinary resolver already admits (src/discovery.js, a search hit whose release year is within one year). An unverified candidate inside it stays unresolved; a wider gap is another film.
const YEAR_WINDOW=1;
// The same column probe the Discovery assignment uses. Both tables carry the typed-reference columns, or the legacy storage key is still the showing's identity.
export const SOURCE_REFS_PROBE_SQL="SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_show' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%' AND sql LIKE '%canonical_film_id%')+(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_stage_row' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%') AS n";
// Positive held evidence. A known show is the assigned side only: it never completes coverage and never proves absence.
// Typed path: the canonical attachment, with every present typed reference still an authorized claim of that Film. NULL, stale and conflicting references are not proof, and a storage-key string that happens to equal the canonical id is not proof.
export const HELD_CANONICAL_SQL="SELECT 1 AS n FROM published_epg_show h WHERE h.programme_run_id=? AND h.canonical_film_id=? AND h.canonical_film_id IS NOT NULL AND (h.source_lid IS NOT NULL OR h.source_tmdb IS NOT NULL) AND (h.source_lid IS NULL OR EXISTS (SELECT 1 FROM film_external_id e WHERE e.film_id=? AND e.scheme='letterboxd' AND e.value=h.source_lid AND e.trusted=1 AND e.conflicting=0)) AND (h.source_tmdb IS NULL OR EXISTS (SELECT 1 FROM film_external_id e WHERE e.film_id=? AND e.scheme='tmdb' AND e.value=h.source_tmdb AND e.trusted=1 AND e.conflicting=0)) LIMIT 1";
// Legacy path (setting off or columns absent): one primary-key seek for the canonical id the legacy writer stored and for each authorized storage id (member lid or `tmdb_<n>`).
export const legacyHeldSql=count=>{const n=Math.max(1,count|0);return "SELECT 1 AS n FROM published_epg_show h WHERE h.programme_run_id=? AND h.film_id IN ("+Array.from({length:n},()=>'?').join(',')+") LIMIT 1";};
export const HELD_LEGACY_SQL=legacyHeldSql(1);
export const HELD_SQL=HELD_LEGACY_SQL;

const database=source=>source&&typeof source.prepare==='function'?source:(source?.DB&&typeof source.DB.prepare==='function'?source.DB:null);
const one=async(db,sql,params=[])=>db.prepare(sql).bind(...params).first();
const many=async(db,sql,params=[])=>{const out=await db.prepare(sql).bind(...params).all();return out?.results??[];};
const nonBlank=value=>typeof value==='string'&&value.trim().length>0;

// The range [`title|`, `title}`): '|' is 0x7C and '}' is 0x7D, so the upper bound is the same text with its separator advanced by one.
export const titleRange=title=>[title+'|',title+'}'];

const RANGE_SELECT="SELECT o.observation_key AS key, o.year AS year, d.status AS status, d.media_kind AS media_kind, d.film_id AS film_id, d.retry_at AS retry_at FROM discovery_observation o LEFT JOIN discovery_decision d ON d.observation_key=o.observation_key WHERE o.source_key='active' AND o.observation_key>=? AND o.observation_key<? AND o.residence='active' AND o.seen_in_latest=1 AND o.programme_run_id=?";
export const rangeSql=count=>Array.from({length:count},()=>RANGE_SELECT).join(' UNION ALL ');

async function filmTitles(db,filmId){
 const values=[
  (await one(db,'SELECT original_title AS value FROM film WHERE id=?',[filmId]))?.value,
  ...(await many(db,'SELECT value FROM film_alias WHERE film_id=?',[filmId])).map(row=>row.value),
  ...(await many(db,'SELECT value FROM film_localization_source WHERE film_id=?',[filmId])).map(row=>row.value),
 ];
 return values.filter(nonBlank);
}

// {complete, keys, unresolved, held, nextDueMs, absentProven}. `keys` are the verified observations of this Film (they go through the existing guarded slot assignment). `unresolved` counts the
// year-compatible candidates the resolver has not verified for this Film; each is unknown, never absence. `held` is true when the generation already holds a showing of the Film.
export async function lookupCoverage(source,{filmId,programmeGeneration,normalize,shouldStop}={}){
 const db=database(source);
 if(!db||typeof filmId!=='string'||!filmId||typeof programmeGeneration!=='string'||!programmeGeneration||typeof normalize!=='function')return {complete:false,reason:'shape'};
 try{
  const stop=typeof shouldStop==='function'?shouldStop:()=>false;
  if(stop())return {complete:false,reason:'stopped'};
  const year=(await one(db,'SELECT year FROM film_metadata WHERE film_id=?',[filmId]))?.year;
  const titles=[...new Set((await filmTitles(db,filmId)).map(value=>normalize(value)).filter(nonBlank))];
  if(titles.length>TITLES_MAX)return {complete:false,reason:'titles_cap',titles:titles.length};
  const typed=source?.AVAILABILITY_SOURCE_REFS==='on'&&Number((await one(db,SOURCE_REFS_PROBE_SQL))?.n)===2;
  const claims=await many(db,"SELECT scheme, value FROM film_external_id WHERE film_id=? AND trusted=1 AND conflicting=0 AND scheme IN ('tmdb','letterboxd')",[filmId]);
  const storageIds=[...new Set(claims.map(row=>row.scheme==='tmdb'?'tmdb_'+row.value:String(row.value)))];
  const legacyIds=[filmId,...storageIds];
  const held=Boolean(await one(db,typed?HELD_CANONICAL_SQL:legacyHeldSql(legacyIds.length),typed?[programmeGeneration,filmId,filmId,filmId]:[programmeGeneration,...legacyIds]));
  const keys=[];
  let unresolved=0,nextDueMs=null;
  const seen=new Set();
  for(let index=0;index<titles.length;index+=RANGE_BATCH){
   if(stop())return {complete:false,reason:'stopped'};
   const group=titles.slice(index,index+RANGE_BATCH);
   const params=group.flatMap(title=>[...titleRange(title),programmeGeneration]);
   for(const row of await many(db,rangeSql(group.length),params)){
    if(seen.has(row.key))continue;
    seen.add(row.key);
    if(row.status==='verified'&&row.media_kind==='movie'&&row.film_id===filmId){keys.push(row.key);continue;}
    if(row.status==='verified'&&row.film_id&&row.film_id!==filmId)continue;
    // Not verified for this Film. A known year outside the resolver's exact-title window is another film; a missing year or a year within that window stays unresolved.
    if(Number.isInteger(year)&&Number.isInteger(row.year)&&Math.abs(row.year-year)>YEAR_WINDOW)continue;
    unresolved++;
    const due=Date.parse(row.retry_at||'');
    if(Number.isFinite(due)&&(nextDueMs===null||due<nextDueMs))nextDueMs=due;
   }
  }
  return {complete:true,keys:keys.sort(),unresolved,held,nextDueMs,absentProven:false};
 }catch{return {complete:false,reason:'unavailable'};}
}
