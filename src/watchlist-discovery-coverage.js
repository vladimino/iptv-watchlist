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
// The lookup SELECTS candidates; for a released Film it proves absence only once its titles are fetched (ADR 0279) and no candidate stays open. ADR 0278: a Film whose stored year is later than the current Europe/Madrid year, or whose metadata row has no year, is `unreleased`;
// a complete lookup of an unreleased Film reports `absentProven`. `heldUnverified` is a canonical row of this Film that the binder does not prove: it is unknown, never absence.

export const TITLES_MAX=400;
// D1 allows at most 5 SELECT terms in one compound statement. A larger UNION ALL is refused (HTTP 400 / 7500) and the lookup would report unavailable, so each batch stays at that limit and the next batch continues the same title list.
export const RANGE_BATCH=5;
// The exact-title window the ordinary resolver already admits (src/discovery.js, a search hit whose release year is within one year). An unverified candidate inside it stays unresolved; a wider gap is another film.
const YEAR_WINDOW=1;
// The same column probe the Discovery assignment uses. Both tables carry the typed-reference columns, or the legacy storage key is still the showing's identity.
export const SOURCE_REFS_PROBE_SQL="SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_show' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%' AND sql LIKE '%canonical_film_id%')+(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='published_epg_stage_row' AND sql LIKE '%source_lid%' AND sql LIKE '%source_tmdb%') AS n";
// Positive held evidence. A known show is the assigned side only: it never completes coverage and never proves absence.
// Typed path: the rows whose canonical attachment is this Film and that still carry a typed reference. Whether that attachment is current is the existing binder's verdict (`resolveAttachments`), not a raw claim row. NULL and reference-less rows are not in this seek.
export const HELD_CANONICAL_SQL="SELECT DISTINCT h.source_lid AS source_lid, h.source_tmdb AS source_tmdb FROM published_epg_show h WHERE h.programme_run_id=? AND h.canonical_film_id=? AND h.canonical_film_id IS NOT NULL AND (h.source_lid IS NOT NULL OR h.source_tmdb IS NOT NULL)";
// An active owner retirement of a TMDB movie. The legacy storage bridge must not treat that alias as a current showing.
const RETIRED_SQL="SELECT r.movie_id AS movie_id FROM tmdb_retirement_decision r WHERE r.film_id=? AND r.kind='retire' AND NOT EXISTS (SELECT 1 FROM tmdb_retirement_decision s WHERE s.supersedes_seq=r.seq)";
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

// AIR-697: the search titles of many Films for the EPG publication's known-film scan, set-wise by `film.id`. A `letterboxd_short_code` alias is a code, not a title. -> Map filmId -> [title]
const MEMBER_TITLES_SQL=["SELECT film_id,value FROM film_alias WHERE film_id IN (SELECT value FROM json_each(?)) AND kind IN ('title','alternative_ru','merged_title')",'SELECT film_id,value FROM film_localization_source WHERE film_id IN (SELECT value FROM json_each(?))'];
export async function readSearchTitles(source,filmIds){
 const db=database(source),out=new Map(),ids=[...new Set(filmIds)];
 if(!db||!ids.length)return out;
 for(const sql of MEMBER_TITLES_SQL)for(const row of await many(db,sql,[JSON.stringify(ids)])){
  if(!nonBlank(row.value))continue;
  if(!out.has(row.film_id))out.set(row.film_id,[]);
  out.get(row.film_id).push(row.value);
 }
 return out;
}

// The typed showing proof, and nothing else: the rows already attached to this Film, judged by the existing binder. A NULL or reference-less row is not in the seek. Zero plans, many plans or a refused attachment are not proof. No title scan.
async function typedShowingProof(db,source,{filmId,programmeGeneration,stop,binding}){
 if(stop())return {complete:false,reason:'stopped'};
 const tuples=await many(db,HELD_CANONICAL_SQL,[programmeGeneration,filmId]);
 if(stop())return {complete:false,reason:'stopped'};
 if(!(binding&&tuples.length))return {complete:true,held:false,heldUnverified:tuples.length>0,plan:null,validitySql:null};
 const {attached}=await binding.resolveAttachments(source,tuples.map(row=>({lid:row.source_lid??null,tmdb:row.source_tmdb??null})));
 if(stop())return {complete:false,reason:'stopped'};
 const mine=(attached||[]).filter(item=>item&&item.survivor===filmId);
 const plans=mine.length&&typeof binding.buildPlans==='function'?binding.buildPlans(mine):[];
 if(plans.length===1&&typeof binding.singlePlanValiditySql==='function')return {complete:true,held:true,plan:plans[0],validitySql:binding.singlePlanValiditySql('?')};
 return {complete:true,held:false,heldUnverified:true,plan:null,validitySql:null};
}

// The same proof, for a caller that has just assigned a showing and must not repeat the title scan. The typed columns and setting are probed here.
export async function currentShowingProof(source,{filmId,programmeGeneration,shouldStop,binding=null}={}){
 const db=database(source);
 if(!db||typeof filmId!=='string'||!filmId||typeof programmeGeneration!=='string'||!programmeGeneration)return {complete:false,reason:'shape'};
 try{
  const stop=typeof shouldStop==='function'?shouldStop:()=>false;
  if(stop())return {complete:false,reason:'stopped'};
  const typed=source?.AVAILABILITY_SOURCE_REFS==='on'&&Number((await one(db,SOURCE_REFS_PROBE_SQL))?.n)===2;
  if(!typed)return {complete:true,held:false,plan:null,validitySql:null};
  return await typedShowingProof(db,source,{filmId,programmeGeneration,stop,binding});
 }catch{return {complete:false,reason:'unavailable'};}
}

// {complete, keys, unresolved, held, heldUnverified, plan, validitySql, nextDueMs, unreleased, absentProven}. `keys` are the verified observations of this Film (they go through the existing guarded slot assignment). `unresolved` counts the
// year-compatible candidates the resolver has not verified for this Film; each is unknown, never absence. `held` is true when the generation already holds a showing the binder still authorizes.
// A Film without a trusted TMDB claim has no TMDB or Wikidata title to wait for. Otherwise both localization rows are terminal, or carry a fetched source version (a later refresh reopened them).
export const LOCALIZATION_SQL="SELECT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND trusted=1 AND conflicting=0) AS anchored, (SELECT COUNT(*) FROM catalog_enrichment_state WHERE film_id=? AND part='localization' AND source IN ('tmdb','wikidata') AND (status IN ('complete','complete_with_gaps','not_applicable') OR source_version IS NOT NULL)) AS fetched";
async function localizationFetched(db,filmId){
 const row=await one(db,LOCALIZATION_SQL,[filmId,filmId]);
 return Number(row?.anchored)!==1||Number(row?.fetched)>=2;
}

// The calendar year in Europe/Madrid (ADR 0278).
export const madridYear=now=>Number(new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric'}).format(now));

export async function lookupCoverage(source,{filmId,programmeGeneration,normalize,shouldStop,binding=null,now=Date.now()}={}){
 const db=database(source);
 if(!db||typeof filmId!=='string'||!filmId||typeof programmeGeneration!=='string'||!programmeGeneration||typeof normalize!=='function')return {complete:false,reason:'shape'};
 try{
  const stop=typeof shouldStop==='function'?shouldStop:()=>false;
  if(stop())return {complete:false,reason:'stopped'};
  const metadata=await one(db,'SELECT year FROM film_metadata WHERE film_id=?',[filmId]);
  const year=metadata?.year;
  // A missing metadata row is not "no year".
  const unreleased=!!metadata&&(year===null||year===undefined||Number(year)>madridYear(now));
  // ADR 0279: a released Film is judged only after its TMDB and Wikidata titles are fetched. Read BEFORE the titles, so a title written in between cannot be missed by a "fetched" verdict.
  const titlesFetched=await localizationFetched(db,filmId);
  const titles=[...new Set((await filmTitles(db,filmId)).map(value=>normalize(value)).filter(nonBlank))];
  if(titles.length>TITLES_MAX)return {complete:false,reason:'titles_cap',titles:titles.length};
  const typed=source?.AVAILABILITY_SOURCE_REFS==='on'&&Number((await one(db,SOURCE_REFS_PROBE_SQL))?.n)===2;
  let held=false,heldUnverified=false,plan=null,validitySql=null;
  if(typed){
   const proof=await typedShowingProof(db,source,{filmId,programmeGeneration,stop,binding});
   if(!proof||proof.complete!==true)return {complete:false,reason:proof?.reason||'unavailable'};
   held=proof.held===true;heldUnverified=proof.heldUnverified===true;plan=proof.plan??null;validitySql=proof.validitySql??null;
  }else{
   const claims=await many(db,"SELECT scheme, value FROM film_external_id WHERE film_id=? AND trusted=1 AND conflicting=0 AND scheme IN ('tmdb','letterboxd')",[filmId]);
   const retired=new Set((await many(db,RETIRED_SQL,[filmId])).map(row=>String(row.movie_id)));
   const storageIds=[...new Set(claims.filter(row=>!(row.scheme==='tmdb'&&retired.has(String(row.value)))).map(row=>row.scheme==='tmdb'?'tmdb_'+row.value:String(row.value)))];
   const legacyIds=[filmId,...storageIds];
   held=Boolean(await one(db,legacyHeldSql(legacyIds.length),[programmeGeneration,...legacyIds]));
  }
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
    // Decided as not a movie (a screened non-film, a TV identity): it is not an open candidate.
    if(row.status==='excluded_nonfilm'||(row.status==='verified'&&row.media_kind==='tv'))continue;
    // Not verified for this Film. A known year outside the resolver's exact-title window is another film; a missing year or a year within that window stays unresolved.
    if(Number.isInteger(year)&&Number.isInteger(row.year)&&Math.abs(row.year-year)>YEAR_WINDOW)continue;
    unresolved++;
    const due=Date.parse(row.retry_at||'');
    if(Number.isFinite(due)&&(nextDueMs===null||due<nextDueMs))nextDueMs=due;
   }
  }
  return {complete:true,keys:keys.sort(),unresolved,held,heldUnverified,plan,validitySql,nextDueMs,unreleased,absentProven:unreleased||titlesFetched};
 }catch{return {complete:false,reason:'unavailable'};}
}
