// Letterboxd user facts (ADR-0023, ADR-0024): watched, rating and watchlist per film, each a timestamped observation with
// provenance. Only a greater observation replaces a value; absence from a list is not an observation; a complete scan is
// stored once as a summary observation of every film it shows. Contract: docs/reference/integrations/letterboxd-user-facts.md.
// Concatenated into the Worker like the other server modules: one global, no exports.
const LetterboxdFacts=(()=>{
 const FACTS_PREFIX='letterboxd/facts/';
 const FACTS_KEYS={links:FACTS_PREFIX+'links.json',conflicts:FACTS_PREFIX+'conflicts.json',filmsList:FACTS_PREFIX+'scans/films-list.json',watchlist:FACTS_PREFIX+'scans/watchlist.json',viewIndex:'enrichment/view-index.json'};
 const SOURCE_RANK={owner:4,letterboxd_films_list:3,letterboxd_film_page:2,letterboxd_watchlist:2,letterboxd_export:1,letterboxd_diary:1};
 const FACT_NAMES=['watched','rating','watchlist'];
 const recordKey=factKey=>FACTS_PREFIX+'films/'+factKey+'.json';
 const LID=/^[A-Za-z0-9_-]{1,80}$/,TMDB=/^[1-9]\d{0,11}$/,ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
 const clone=value=>value==null?value:JSON.parse(JSON.stringify(value));
 async function stageAAuthority(env){
  if(typeof PersonalStageA==='undefined'||typeof PersonalStageA.stageAMarker!=='function')return {authority:'legacy'};
  return PersonalStageA.stageAMarker(env);
 }
 // AIR-996: the marker of a reader with a pre-flip document path. An unreadable or held flipped stage refuses: the frozen documents are never its fallback.
 async function flippedOrLegacy(env){
  const marker=await stageAAuthority(env);
  if(marker.authority==='unavailable')throw new FactsError('stage_a_unavailable',marker.reason||'stage_not_open');
  return marker;
 }
 function factsDb(env){return env&&typeof env.prepare==='function'?env:env?.DB;}

 class FactsError extends Error{constructor(code,message){super(message||code);this.code=code;}}

 // The record key is chosen once: tmdb-<n> when a trusted TMDB id is known, else lb-<lid>.
 function factKeyFor({letterboxd=null,tmdb=null}={}){
  if(tmdb!=null){if(!TMDB.test(String(tmdb)))throw new FactsError('invalid_identity','Invalid TMDB id');return 'tmdb-'+tmdb;}
  if(letterboxd!=null&&LID.test(String(letterboxd)))return 'lb-'+letterboxd;
  throw new FactsError('invalid_identity','Film has no trusted id');
 }
 function aliasesOf(links={}){return [...(links.letterboxd?['letterboxd:'+links.letterboxd]:[]),...(links.tmdb?['tmdb:'+links.tmdb]:[])];}
 function projectionIds(links={}){return [...(links.letterboxd?[String(links.letterboxd)]:[]),...(links.tmdb?['tmdb_'+links.tmdb]:[])];}
 function emptyRecord(factKey,links){return {schemaVersion:1,factKey,links:{letterboxd:links?.letterboxd??null,tmdb:links?.tmdb!=null?String(links.tmdb):null},redirectTo:null,migrating:null};}

 function validValue(fact,value){
  if(fact==='watched'||fact==='watchlist')return typeof value==='boolean';
  if(fact==='rating')return value===null||Number.isFinite(value)&&value>=.5&&value<=5&&value*2%1===0;
  return false;
 }
 async function sha256(text){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(b=>b.toString(16).padStart(2,'0')).join('');}

 // One observation of one fact. The id makes a repeated observation a no-op and breaks exact ties deterministically.
 async function observation({factKey,fact,value,observedAt,source,sourceRef=null,effectiveOn=null}){
  if(!FACT_NAMES.includes(fact)||!validValue(fact,value))throw new FactsError('invalid_observation','Invalid '+fact+' value');
  if(typeof observedAt!=='string'||!ISO.test(observedAt)||Number.isNaN(Date.parse(observedAt)))throw new FactsError('invalid_observation','observedAt must be an ISO UTC time');
  if(!Object.hasOwn(SOURCE_RANK,source))throw new FactsError('invalid_observation','Unknown source');
  const observationId=await sha256([factKey,fact,JSON.stringify(value),observedAt,source,sourceRef??''].join('|'));
  return {value,effectiveOn,observedAt,source,sourceRef,observationId};
 }
 // Total order: observedAt, source rank, then the page-read time when both observations are diary ratings of that
 // same instant, then observation id. `ingestedAt` is not part of the observation id, so a reread of the same value is
 // still the same observation. A diary rating stored before this rule has no `ingestedAt` and loses to one that has it;
 // two without it stay on the observation id. Every other source is ordered exactly as before (ADR 0023).
 function diaryReadOrder(a,b){
  if(a.source!=='letterboxd_diary'||b.source!=='letterboxd_diary')return 0;
  const ai=Date.parse(a.ingestedAt||''),bi=Date.parse(b.ingestedAt||'');
  const aOk=Number.isFinite(ai),bOk=Number.isFinite(bi);
  if(aOk&&bOk&&ai!==bi)return ai-bi;
  if(aOk!==bOk)return aOk?1:-1;
  return 0;
 }
 function compareObservations(a,b){
  const t=Date.parse(a.observedAt)-Date.parse(b.observedAt);if(t)return t;
  const r=SOURCE_RANK[a.source]-SOURCE_RANK[b.source];if(r)return r;
  const d=diaryReadOrder(a,b);if(d)return d;
  return a.observationId<b.observationId?-1:a.observationId>b.observationId?1:0;
 }
 const stripReplaced=value=>{if(!value)return null;const {replaced,...rest}=value;return rest;};
 const greater=(a,b)=>!a?b:!b?a:compareObservations(a,b)>=0?a:b;

 // The id is a hash of the record key and exactly these fields. One film was observed under different keys (its record key before the Stage A flip, its own ids after it), so the same
 // observation of one film can carry two ids.
 const sameObservation=(a,b)=>a.observedAt===b.observedAt&&a.source===b.source&&(a.sourceRef??null)===(b.sourceRef??null)&&JSON.stringify(a.value)===JSON.stringify(b.value);

 // Applies one observation to a record. `floor` is the scan summary's observation of the same fact (ADR-0024): the incoming
 // observation must beat the greater of the stored value and the floor. Returns the outcome; the record is changed in place.
 function applyObservation(record,fact,incoming,{floor=null}={}){
  const stored=record[fact]||null,effective=greater(stored,floor);
  if(effective&&(effective.observationId===incoming.observationId||sameObservation(effective,incoming)))return {outcome:'unchanged',tie:false};
  const tie=!!effective&&effective.observedAt===incoming.observedAt&&JSON.stringify(effective.value)!==JSON.stringify(incoming.value);
  if(effective&&compareObservations(incoming,effective)<0)return {outcome:'older',tie};
  if(stored&&JSON.stringify(stored.value)===JSON.stringify(incoming.value)&&compareObservations(incoming,stored)<=0)return {outcome:'unchanged',tie};
  record[fact]={...incoming,replaced:stripReplaced(stored)};
  if(fact==='rating')recordRatingChange(record,incoming,effective);
  return {outcome:stored?'replaces':'new',tie};
 }
// Rating history: an append-only list in the record, written in the same compare-and-swap as the fact, so it is never ahead
// of or behind the current value. An entry is added only when the effective rating changes (a newer observation of the same
// value is a confirmation, not a change) or when the film's rating is observed for the first time ('first_observed': the
// value existed before the observation, so it says nothing about when it was given). Idempotency is the transition at the
// tail, not the observation id: `ingestedAt` is outside that id, so a later read can return to a value already in the list
// and that return is a new `changed`. A compare-and-swap retry of the transition just written is already the tail and adds
// nothing. Historical `rolled_back` entries (written before AIR-558) are read and merged, never written.
function recordRatingChange(record,incoming,effective){
 if(effective&&JSON.stringify(effective.value)===JSON.stringify(incoming.value))return;
 const history=Array.isArray(record.ratingHistory)?record.ratingHistory:[];
 const tail=history.at(-1),previousId=effective?.observationId??null;
 if(tail&&tail.kind!=='rolled_back'&&tail.observationId===incoming.observationId&&(tail.previous?.observationId??null)===previousId)return;
 record.ratingHistory=[...history,{kind:effective?'changed':'first_observed',recordedAt:new Date().toISOString(),value:incoming.value,observedAt:incoming.observedAt,source:incoming.source,sourceRef:incoming.sourceRef??null,observationId:incoming.observationId,previous:effective?{value:effective.value,observedAt:effective.observedAt,source:effective.source,observationId:effective.observationId}:null}];
}
 // Reads during a convergence see source and target merged by the same order (contract, "Reads during a migration").
 function overlay(source,target){
  const merged=clone(target||source);
  for(const fact of FACT_NAMES){const winner=greater(source?.[fact]||null,target?.[fact]||null);if(winner)merged[fact]=winner;else delete merged[fact];}
  const history=mergeRatingHistories(source?.ratingHistory,target?.ratingHistory);
  if(history.length)merged.ratingHistory=history;else delete merged.ratingHistory;
  return merged;
 }
 // An entry's identity within its record: the observation it is about, whether it applied or reversed it, and how many times
 // that observation was applied or reversed before (historical rolled_back entries are distinct events).
 function ratingHistoryIdentities(list){
  const seen=new Map();
  return (Array.isArray(list)?list:[]).map(entry=>{const key=(entry.kind==='rolled_back'?'r':'a')+'|'+entry.observationId,n=seen.get(key)||0;seen.set(key,n+1);return {id:key+'|'+n,entry};});
 }
 // The union of two records' histories (a convergence merge, or its overlay read): every distinct event once, ordered by the
 // time the entry was written, then by identity. Idempotent: merging a list with itself or with an earlier merge changes nothing.
 function mergeRatingHistories(left,right){
  const events=new Map();
  for(const {id,entry} of [...ratingHistoryIdentities(left),...ratingHistoryIdentities(right)])if(!events.has(id))events.set(id,entry);
  const time=entry=>entry.recordedAt||entry.at||entry.observedAt||'';
  return [...events.entries()].sort(([a,x],[b,y])=>time(x)<time(y)?-1:time(x)>time(y)?1:a<b?-1:a>b?1:0).map(([,entry])=>clone(entry));
 }

 // What a scan summary says about one Letterboxd id, as observations.
 async function summaryObservations(kind,summary,lid,factKey){
  if(!summary||!lid)return {};
  const base={factKey,observedAt:summary.observedAt,sourceRef:summary.scanId};
  if(kind==='films-list'){
   if(!Object.hasOwn(summary.films||{},lid))return {};
   return {watched:await observation({...base,fact:'watched',value:true,source:'letterboxd_films_list'}),rating:await observation({...base,fact:'rating',value:summary.films[lid],source:'letterboxd_films_list'})};
  }
  if(kind==='watchlist'&&(summary.films||[]).includes(lid))return {watchlist:await observation({...base,fact:'watchlist',value:true,source:'letterboxd_watchlist'})};
  return {};
 }

 // ---- Storage. While the ratings marker is r2, every write is an R2 compare-and-swap.
 // Once it is d1 and cutover open, the same keys are D1 documents and do not fall back (ADR 0084).
 // The stored object as it is, for the compare-and-swap writers (the view index is not one of them: AIR-558).
 // `routed:false` reads the R2 object directly: a legacy compare-and-swap that already routed to R2 must never silently read a D1 document if the marker moved meanwhile (its fresh guard before the PUT refuses instead).
 async function readRawJSON(env,key,{routed=true}={}){
  // ADR 0222: the chunk intent / receipt / candidates documents are D1 Ratings documents at marker `d1` (no R2 read, no fallback); at r2 and under `closed` (R2 quiescent, still the record) this falls through to R2.
  if(routed&&typeof LetterboxdAdmissionDocuments!=='undefined'&&LetterboxdAdmissionDocuments.isAdmissionDocumentKey(key)){
   let route;
   try{route=await LetterboxdAdmissionDocuments.readRoute(env,key);}catch{throw new FactsError('admission_unavailable','The admission authority cannot be read');}
   if(route.d1)return LetterboxdAdmissionDocuments.readDocument(env,key);
  }
  if(typeof RatingsD1!=='undefined'&&RatingsD1.ratingsMutableKey(key)){const owned=await RatingsD1.readOwned(env,key);if(owned.owned)return {value:owned.value,etag:owned.etag};}
  const object=await env.BUCKET.get(key);let value=object?await object.json():null;
  return {value,etag:object?.etag??null};
 }
 // The reader of the scans and the Diary projection. ADR 0183 / AIR-558: the view index is the ratings_view aliases only (this path has only ever
 // applied the ratings overlay, never the prediction one) and the raw object is not read; the version is the D1 token. Writers do not use this: see casJSON.
 async function readJSON(env,key){
  if(key===FACTS_KEYS.viewIndex)return {value:await derivedViewIndex(env,{ratingsOnly:true}),etag:await viewIndexD1Version(env)};
  return readRawJSON(env,key);
 }
 // A `closed` marker and an unreadable one surface as the typed admission errors of this module (409 `admission_closed`, 503 `admission_unavailable`), never as the legacy path.
 async function documentRouteOf(env,key){
  try{return await LetterboxdAdmissionDocuments.documentRoute(env,key);}
  catch(error){
   if(error&&error.code==='letterboxd_admission_closed')throw new FactsError('admission_closed','Admissions are closed');
   throw new FactsError('admission_unavailable','The admission authority cannot be read');
  }
 }
 async function casJSON(env,key,empty,apply,{extra=[]}={}){
  if(typeof LetterboxdAdmissionDocuments!=='undefined'&&LetterboxdAdmissionDocuments.isAdmissionDocumentKey(key)){
   const routed=await documentRouteOf(env,key);
   if(routed.d1){
    try{return await LetterboxdAdmissionDocuments.casDocument(env,key,empty,apply,{extra,authority:routed.authority});}
    catch(error){if(error.code==='write_contention')throw new FactsError('write_contention','Stored JSON changed during write: '+key);throw error;}
   }
  }
  if(typeof RatingsD1!=='undefined'&&RatingsD1.ratingsMutableKey(key)){
   try{const owned=await RatingsD1.casOwned(env,key,empty,apply,{extra});if(owned.owned)return owned.result;}
   catch(error){if(error.code==='write_contention')throw new FactsError('write_contention','Stored JSON changed during write: '+key);throw error;}
  }
  // AIR-599: statements that must commit with the document exist only on the D1-owned store; the R2 stand-in has no batch, so such a write is refused whole, never half done.
  if(extra.length)throw new FactsError('atomic_unavailable','The document store cannot commit the write atomically');
  if(key===FACTS_KEYS.viewIndex)throw new FactsError('view_index_not_owned','The view index has no raw store; it is written only through the D1 ratings domain');
  for(let attempt=0;attempt<5;attempt++){
   const {value,etag}=await readRawJSON(env,key,{routed:false}),current=value??clone(empty),next=await apply(clone(current),etag);
   if(next==null)return {value:current,changed:false};
   // AIR-602 / ADR 0207 decision 1 and ADR 0222 decision 7: every R2 object of the admission coordination (the admissions object and the moved import documents) is written only while the marker, read FRESH here,
   // proves `r2` or proves the migration absent. The guard is the last awaited step before the PUT; `closed`, `d1` and an unreadable marker refuse (a write routed to R2 earlier is refused, never switched to D1).
   // (A PUT already past this check cannot be recalled: the activation compares the objects before the flip.)
   if(typeof LetterboxdAdmissionAuthority!=='undefined'&&(key==='letterboxd/admissions/verified-films.json'||(typeof LetterboxdAdmissionDocuments!=='undefined'&&LetterboxdAdmissionDocuments.isAdmissionDocumentKey(key)))){
    try{await LetterboxdAdmissionAuthority.guardLegacyWrite(env);}
    catch(error){
     // the admissions object keeps its delivered typed error; the moved import documents answer the typed Facts errors of the chunk handler (409 / 503)
     if(key!=='letterboxd/admissions/verified-films.json'){
      if(error&&error.code==='letterboxd_admission_closed')throw new FactsError('admission_closed','Admissions are closed');
      if(error&&error.code==='letterboxd_admission_unavailable')throw new FactsError('admission_unavailable','The admission authority cannot be read');
     }
     throw error;
    }
   }
   const saved=await env.BUCKET.put(key,JSON.stringify(next),{httpMetadata:{contentType:'application/json'},onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'}});
   if(saved!==null)return {value:next,changed:true};
  }
  throw new FactsError('write_contention','Stored JSON changed during write: '+key);
 }

 // ADR 0246: once Stage A is open at its flip generation `links.json` is a frozen lineage document, no longer an identity index, and the slice fence refuses every write of it.
 // Identity is the Film domain's external-id claims. A flipped stage that is not open fails closed.
 async function stageAIsOpen(env){
  const marker=await stageAAuthority(env);
  if(marker.authority==='unavailable')throw new FactsError('stage_a_unavailable',marker.reason||'stage_not_open');
  return marker.authority==='d1';
 }
 // The one door to the alias index for writers. Before the flip it is the compare-and-swap. After it the frozen index is not read (AIR-996): the mutator runs over an empty one, so it only
 // names the deterministic key, and nothing is stored. The caller's `extra` assertions still commit, as one batch of their own.
 async function withLinks(env,apply,{extra=[]}={}){
  const marker=await stageAAuthority(env);
  if(marker.authority==='unavailable')throw new FactsError('stage_a_unavailable',marker.reason||'stage_not_open');
  if(marker.authority!=='d1')return casJSON(env,FACTS_KEYS.links,{},apply,{extra});
  apply({});
  if(!extra.length)return;
  const db=factsDb(env);
  try{await db.batch([PersonalFacts.stageAOpenStatement(marker.generation),...extra].map(([sql,params])=>db.prepare(sql).bind(...(params||[]))));}
  catch(error){
   if(/CHECK constraint failed/i.test(String(error?.message||error)))throw new FactsError('write_contention','A guard of the link step no longer holds');
   throw error;
  }
 }
 // What the given Letterboxd ids show now, as `{lid: {watched, actualRating, filmId}}`. Before the flip this is the view index; after it the relational facts of the Film the claims name
 // (the view index carries no personal field then). An id with no resolved Film is an empty entry.
 // A Diary `ref` is a lid, or `tmdb_<n>` for a Film without one (ADR 0275 decision 4).
 const diaryRefLinks=ref=>{const movie=/^tmdb_([1-9]\d{0,11})$/.exec(String(ref));return movie?{letterboxd:null,tmdb:movie[1]}:{letterboxd:ref,tmdb:null};};
 async function diaryView(env,refs){
  if(!await stageAIsOpen(env)){
   const {value}=await readJSON(env,FACTS_KEYS.viewIndex);return value||{};
  }
  // By the Letterboxd claim alone when there is one: the movie id a frozen alias names may have been corrected since.
  const unique=[...new Set(refs)],links=unique.map(diaryRefLinks);
  const preview=await PersonalStageA.previewArchiveFacts(env,links),view={};
  if(preview.authority!=='d1')throw new FactsError('stage_a_unavailable',preview.reason||'stage_not_open');
  for(const [index,link] of links.entries()){
   const found=preview.byKey[(link.letterboxd??'')+'\0'+(link.tmdb??'')];
   view[unique[index]]=!found||found.reason?{}:{filmId:found.filmId,...(found.watched?{watched:found.watched.value}:{}),...(found.rating?{actualRating:found.rating.value}:{})};
  }
  return view;
 }
 // A Diary observation that names no Film (ADR 0246 decision 4): kept as evidence, never read as a fact. A later read of the page that can name the Film writes the fact and closes it.
 async function keepSourceObservations(env,lid,observations,reason){
  const sourceKey='letterboxd:'+lid,guards=PersonalGuards.guardsFromEnv(env);
  for(const {fact,observation:o} of observations){
   await PersonalFacts.recordSourceObservation(env,{sourceKey,kind:fact,observation:o,claim:{scheme:'letterboxd',value:lid},guards});
   if(reason!=='stage_a_identity_conflict')continue;
   try{await PersonalFacts.settleSourceObservation(env,{sourceKey,kind:fact,observationId:o.observationId,status:'conflict',reason,guards});}
   catch(error){if(error.code!=='observation_moved')throw error;}
  }
 }
 // What changed for the user between two views of a film: a new watched fact, a different rating, or nothing.
 function viewChange(lid,before={},after={}){
  const rating=typeof after.actualRating==='number'?after.actualRating:null,previous=typeof before.actualRating==='number'?before.actualRating:null;
  if(before.watched!==true&&after.watched===true)return {lid,kind:'added',rating};
  return rating!==null&&rating!==previous?{lid,kind:'updated',from:previous,rating}:null;
 }
 // Turns kept Diary observations into facts once the Film domain has claimed their id (the page that carried them may be gone by then). The fact writer decides each one with the ordinary
 // comparator, and only then is the observation settled, so a kill in between repeats a no-op. Bounded, whole films, oldest first; an id with a contested claim stays open. An observation that cannot be
 // written stays open for the next call and does not stop the others; a lost lease or a moved stage does. What was already written is still returned.
 // -> `settled`: {lid: the rating in effect now, or null} of the ids whose observations were all taken; `changes`: what really changed, compared by value (a newer date for the same value is not news).
 const ATTRIBUTION_STOPS=new Set(['stage_a_unavailable','stage_not_open','marker_generation_moved','write_contention']);
 async function attributeDiaryObservations(env){
  const out={settled:{},changes:[]},marker=await stageAAuthority(env);
  if(marker.authority==='unavailable')throw new FactsError('stage_a_unavailable',marker.reason||'stage_not_open');
  if(marker.authority!=='d1')return out;
  const rows=await PersonalFacts.attributableDiaryObservations(env);
  if(!rows.length)return out;
  const before=await diaryView(env,rows.map(row=>row.claimed_value)),taken=new Set(),left=new Set();
  let stopped=false;const failures={};
  for(const row of rows){
   const lid=row.claimed_value;
   if(stopped){left.add(lid);continue;}
   try{
    const result=await recordObservations(env,factKeyFor({letterboxd:lid}),{letterboxd:lid},[{fact:row.kind,observation:PersonalFacts.rowObservation(row.kind,row)}]);
    taken.add(lid);
    await PersonalFacts.settleSourceObservation(env,{sourceKey:row.source_key,kind:row.kind,observationId:row.observation_id,from:row.status,status:'attributed',filmId:result.filmId,
     // Closed only for the owner the fact was decided for: an id that moved meanwhile keeps its observation for the new Film.
     guards:[PersonalFacts.stageAOpenStatement(marker.generation),...PersonalGuards.guardsFromEnv(env),PersonalFacts.lidOwnerStatement(lid,result.filmId)]});
   }catch(error){
    if(error.code==='observation_moved')continue;
    left.add(lid);
    if(ATTRIBUTION_STOPS.has(error.code))stopped=true;
    if(error.code!=='stage_a_film_unresolved'&&error.code!=='stage_a_identity_conflict'){const code=error.code||error.name;failures[code]=(failures[code]||0)+1;}
   }
  }
  if(Object.keys(failures).length)console.warn(JSON.stringify({event:'diary_attribution_failed',failures,observations:rows.length}));
  const after=taken.size?await diaryView(env,[...taken]):{};
  for(const lid of taken){
   const change=viewChange(lid,before[lid],after[lid]);
   if(change)out.changes.push(change);
   if(!left.has(lid))out.settled[lid]=after[lid]?.actualRating??null;
  }
  return out;
 }

 // Links a film's trusted aliases to one record key; an alias already pointing elsewhere is an alias_conflict for review.
 // `expectKey` (AIR-559): the record key an inferred import has already marked; a key that moved meanwhile is refused as an alias_conflict, so an inferred alias never lands on an unmarked record.
 async function linkFilm(env,links,{expectKey=null,extra=[],noTmdb=false}={}){
  // Writers always know the Letterboxd id, so no record exists without one and two records of one film can only meet as an
  // alias_conflict; joining them is the convergence migration, which is not implemented in this phase.
  if(!links?.letterboxd||!LID.test(String(links.letterboxd)))throw new FactsError('invalid_identity','A fact record needs a Letterboxd id');
  const aliases=aliasesOf(links);
  let factKey=null;
  await withLinks(env,index=>{
   const keys=[...new Set(aliases.map(alias=>index[alias]).filter(Boolean))];
   if(keys.length>1)throw new FactsError('alias_conflict','Aliases point at different records');
   factKey=keys[0]||factKeyFor(links);
   if(expectKey&&factKey!==expectKey)throw new FactsError('alias_conflict','The record key moved since the inferred pair was marked');
   // AIR-673: a lid-only link holds AT THE EFFECT: no movie alias may point at the record the lid is linked to (not even the same `lb-<lid>` key a Diary-first link would produce).
   if(noTmdb)for(const [alias,key] of Object.entries(index))if(key===factKey&&alias.startsWith('tmdb:'))throw new FactsError('alias_conflict','The lid-only record already carries a movie alias');
   // A record holds one Letterboxd id and one TMDB id: another id of the same kind on it is a conflict, never a merge.
   for(const [alias,key] of Object.entries(index))if(key===factKey&&!aliases.includes(alias)&&aliases.some(mine=>mine.split(':')[0]===alias.split(':')[0]))throw new FactsError('alias_conflict','Record already has another '+alias.split(':')[0]+' id');
   let changed=false;for(const alias of aliases)if(index[alias]!==factKey){index[alias]=factKey;changed=true;}
   return changed?index:null;
  },{extra});
  return factKey;
 }
 // AIR-675 / ADR 0217 decision 8c: the Ratings alias of ONE attached pair, by the EXISTING document compare-and-swap (`casJSON` over `links.json`: the exact part count and `etag` of the version it read, the Ratings authority and its fences).
//  - The pair joins the LID's own fact key (`index['letterboxd:<lid>']`, or `lb-<lid>` when the lid is not linked yet): that key gains the movie alias, and **no key is renamed or created from the movie** (`factKeyFor({letterboxd, tmdb})` would
//    make `tmdb-<n>`, which is not this handoff). A movie already mapped to ANOTHER fact key, or a lid key that already holds another movie id, is a PROVED `alias_conflict`: nothing is linked.
//  - The write is ALWAYS made, also when the alias is already there (a lost response) and when the outcome is a conflict or a blocked correction: the document is rewritten unchanged, so the caller's guarded statements (`statementsFor(state)`:
//    the markers, the ownership predicates, the intent update) commit in the SAME D1 batch as an exact-version compare-and-swap, and a document that moved, a marker that moved or a lost intent revision refuses the whole batch.
//  - `extra` must already hold ONE guard statement when passed: a store that cannot batch (the R2 stand-in) then refuses the write whole (`atomic_unavailable`) instead of linking without the guards. The array is refilled on every attempt.
//  - `blocked: true` (the caller proved that the ownership of either claim no longer holds) writes no alias and settles only through the caller's statements. No conflict note is written here: the intent records the outcome.
 async function linkAttachedPair(env,{lid,tmdb,extra,statementsFor,blocked=false}){
  if(!LID.test(String(lid||''))||!TMDB.test(String(tmdb||'')))throw new FactsError('invalid_identity','An attached pair needs a Letterboxd id and a TMDB id');
  if(!Array.isArray(extra)||!extra.length||typeof statementsFor!=='function')throw new FactsError('atomic_unavailable','The attached pair link needs its guard statements');
  const prefix=extra.length,aliasLid='letterboxd:'+lid,aliasMovie='tmdb:'+tmdb,result={},relational=await stageAIsOpen(env);
  await withLinks(env,index=>{
   extra.length=prefix;
   let state;
   if(blocked)state='link_blocked';
   // After the flip the ownership predicates of the caller's statements are the whole judgement: a frozen alias never contradicts the claims they assert.
   else if(relational){state='linked';result.factKey=index[aliasLid]||'lb-'+lid;result.changed=false;}
   else{
    const lidKey=index[aliasLid]||'lb-'+lid,movieKey=index[aliasMovie]??null;
    // The existing same-scheme predicate of `linkFilm`: a record holds ONE Letterboxd id and ONE TMDB id, so another alias of either scheme already pointing at the selected key is a conflict (never a merge), and that record stays untouched.
    const otherAlias=Object.entries(index).some(([alias,key])=>key===lidKey&&((alias.startsWith('tmdb:')&&alias!==aliasMovie)||(alias.startsWith('letterboxd:')&&alias!==aliasLid)));
    if((movieKey!==null&&movieKey!==lidKey)||otherAlias)state='alias_conflict';
    else{state='linked';result.factKey=lidKey;result.changed=index[aliasLid]!==lidKey||index[aliasMovie]!==lidKey;index[aliasLid]=lidKey;index[aliasMovie]=lidKey;}
   }
   result.state=state;
   extra.push(...statementsFor(state));
   return index;
  },{extra});
  return result;
 }
 // AIR-675 / ADR 0217 decision 8c: the second half of a Diary-first link (`bridgeDiaryFilm`): the fact RECORD of the lid's key gains the movie id in its `links`, and the ratings view rows of BOTH aliases follow, so the actual consumers
 // (`diaryLinks`, the view index) read the pair, with its history, through either alias. It is an identity EFFECT, so it is fenced like the link itself:
 //  - ONE positive observation of the links document (`RatingsD1.observeOwned`: exact parts and `etag`) and of BOTH alias mappings (`letterboxd:<lid>` and `tmdb:<n>` must name the same key), never two separate reads;
 //  - `guardsFor(fence)` (the caller's) returns the statements that ride in the SAME Ratings batch as the record write and as the projection: the markers, the complete ownership predicates, the exact settled intent and the document fence of THAT
 //    observation. A moved document, a moved marker, a proved correction or a closed or not-authoritative Ratings domain refuses the batch whole (the legacy store is never written: without `extra` the R2 stand-in refuses too);
 //  - the record is the lid's OWN key and is never followed: a moved record, another movie id or another Letterboxd id on it is a conflict, nothing is relabelled;
 //  - the record write projects both view rows in its own batch (`viewWrites`); a record that already carries the movie is NOT trusted as complete: the actual view rows are compared with what projecting the record would write, and a missing or different one is repaired by the existing idempotent
 //    projection under the SAME guards (an interrupted record-to-view boundary).
 // It writes no alias, no fact value and no key. `pendingOnly: true` writes only when the record or the view is not complete. -> {state:'projected'|'complete'|'absent'|'conflict'}.
 async function completeAttachedLink(env,{lid,tmdb,guardsFor,pendingOnly=false}){
  if(!LID.test(String(lid||''))||!TMDB.test(String(tmdb||'')))throw new FactsError('invalid_identity','An attached pair needs a Letterboxd id and a TMDB id');
  if(typeof guardsFor!=='function'||typeof RatingsD1==='undefined')throw new FactsError('atomic_unavailable','The attached pair completion needs its guards');
  // After the flip facts are keyed by Film and the attach already put the movie claim on the lid's Film: there is no record or view row left to complete.
  if(await stageAIsOpen(env))return {state:'complete'};
  const observed=await RatingsD1.observeOwned(env,FACTS_KEYS.links);
  if(!observed.owned)throw new FactsError('atomic_unavailable','The Ratings document domain is not authoritative');
  const factKey=observed.value?.['letterboxd:'+lid]||null;
  if(!factKey||observed.value?.['tmdb:'+tmdb]!==factKey)return {state:'absent'};
  const guards=guardsFor(observed.fence);
  if(!Array.isArray(guards)||!guards.length)throw new FactsError('atomic_unavailable','The attached pair completion needs its guards');
  const {value:current}=await readJSON(env,recordKey(factKey));
  if(current&&(current.redirectTo||current.migrating))return {state:'conflict'};
  const carries=!!current&&String(current.links?.tmdb)===String(tmdb)&&current.links?.letterboxd===lid;
  const viewOk=carries&&await RatingsD1.viewComplete(env,[current]);
  if(pendingOnly&&carries&&viewOk)return {state:'complete',factKey};
  try{
   // ONE record write: the record carries the movie id (changed) or is rewritten unchanged when only its view is incomplete (`rewrite`); either way the view rows are derived from the record value the compare-and-swap just proved, in the same batch.
   const {record}=await recordObservations(env,factKey,{letterboxd:lid,tmdb:String(tmdb)},[],{extra:guards,attach:{lid,tmdb:String(tmdb)},rewrite:carries&&!viewOk});
   if(String(record?.links?.tmdb)!==String(tmdb)||record?.links?.letterboxd!==lid)return {state:'conflict'};
   return {state:'projected',factKey};
  }catch(error){if(error.code==='alias_conflict')return {state:'conflict'};throw error;}
 }
 // AIR-673 / ADR 0217 decisions 5b and 9: the positive observation of the link document a lid-only admission is fenced on, and the lid's own fact key. `tmdbAlias` is the movie id the lid's record already carries (null for none): a
 // lid with a movie alias is NEVER admitted lid-only. Read only; a Ratings document domain that is not authoritative is a typed refusal, never an absence.
 // AIR-996 / ADR 0274: after the Stage A flip the frozen document is not read, no movie alias is derived from it or from a fact record, and the writer asserts the flip instead of the document.
 async function linksObservation(env,lid){
  if(!LID.test(String(lid||'')))throw new FactsError('invalid_identity','Invalid Letterboxd id');
  if(await stageAIsOpen(env))return {fence:{key:FACTS_KEYS.links,flipped:true},tmdbAlias:null,factKey:'lb-'+lid};
  if(typeof RatingsD1==='undefined')throw new FactsError('admission_unavailable','The Ratings document domain is not available');
  const owned=await RatingsD1.observeOwned(env,FACTS_KEYS.links);
  if(!owned.owned)throw new FactsError('admission_unavailable','The Ratings document domain is not authoritative');
  const factKey=owned.value?.['letterboxd:'+lid]||null,tmdbKey=Object.entries(owned.value||{}).find(([alias,key])=>alias.startsWith('tmdb:')&&key===factKey)?.[0]||null;
  let tmdbAlias=tmdbKey?tmdbKey.slice(5):null;
  if(factKey&&!tmdbAlias){const {value:record}=await readJSON(env,recordKey(factKey));if(record?.links?.tmdb!=null)tmdbAlias=String(record.links.tmdb);}
  return {fence:owned.fence,tmdbAlias,factKey};
 }
 // The lid's own fact record `lb-<lid>`, linked by `letterboxd:<lid>` ONLY: no TMDB alias is written or invented (ADR 0217 decision 9, rated and Diary entry points).
 async function linkLidOnly(env,lid,{extra=[]}={}){
  if(!LID.test(String(lid||'')))throw new FactsError('invalid_identity','Invalid Letterboxd id');
  // `expectKey`: the record MUST be the lid's own `lb-<lid>`. A Ratings link that appeared since the admission (a movie alias on another record) is an `alias_conflict`, never a TMDB-linked record returned as the lid's.
  // After the flip the frozen index can no longer be corrected, so an alias in it judges nothing: the key is the lid's own and the Film claim is the identity. Only the caller's assertions commit (AIR-1004).
  if(await stageAIsOpen(env)){await withLinks(env,()=>null,{extra});return 'lb-'+String(lid);}
  return linkFilm(env,{letterboxd:String(lid)},{expectKey:'lb-'+String(lid),noTmdb:true,extra});
 }
 async function resolveAlias(env,alias){
  const marker=await flippedOrLegacy(env);
  if(marker.authority==='d1'){
   const db=factsDb(env);
   if(!db||typeof db.prepare!=='function')return null;
   const m=/^(letterboxd|tmdb):(.+)$/.exec(String(alias||''));
   if(!m)return null;
   const row=await db.prepare("SELECT film_id FROM film_external_id WHERE scheme=? AND value=? AND trusted=1 AND conflicting=0").bind(m[1],m[2]).first();
   return row?.film_id||null;
  }
  return (await readJSON(env,FACTS_KEYS.links)).value?.[alias]||null;
 }
 // The effective confirmed rating for one Letterboxd id (ADR 0023, ADR 0077). The view index is not a source.
 // The winner is the greater of the stored rating and the films-list floor. Null and absence are not a rating.
 async function confirmedFilmRating(env,lid,cache){
  if(!LID.test(String(lid||'')))return null;
  const marker=await flippedOrLegacy(env);
  if(marker.authority==='d1'){
   const db=factsDb(env);
   if(!db||typeof db.prepare!=='function')return null;
   const row=await db.prepare("SELECT pf.value AS rating, fl.value AS floor FROM film_external_id fe JOIN personal_fact pf ON pf.film_id=fe.film_id AND pf.kind='rating' LEFT JOIN personal_floor fl ON fl.film_id=fe.film_id AND fl.kind='rating' WHERE fe.scheme='letterboxd' AND fe.trusted=1 AND fe.conflicting=0 AND fe.value=?").bind(String(lid)).first();
   if(!row||row.rating==null)return null;
   const rating=Number(row.rating),floor=row.floor==null?null:Number(row.floor);
   const winner=Number.isFinite(floor)&&floor>rating?floor:rating;
   return Number.isFinite(winner)&&winner>=.5&&winner<=5&&winner*2%1===0?winner:null;
  }
  // `cache` keeps the two documents for the other ids of one caller. They are read only here, so nothing reads them after the flip.
  if(cache&&!cache.loaded){cache.links=(await readJSON(env,FACTS_KEYS.links)).value;cache.filmsList=(await readJSON(env,FACTS_KEYS.filmsList)).value;cache.loaded=true;}
  const links=cache?cache.links:(await readJSON(env,FACTS_KEYS.links)).value;
  let key=links?.['letterboxd:'+lid]||null;if(!key)return null;
  let record=null;
  for(let hop=0;hop<2;hop++){
   record=(await readJSON(env,recordKey(key))).value;
   const next=record?.redirectTo||record?.migrating?.to;
   if(!next)break;
   if(hop===1)return null;
   key=next;
  }
  if(!record)return null;
  const filmsList=cache?cache.filmsList:(await readJSON(env,FACTS_KEYS.filmsList)).value;
  const floor=(await summaryObservations('films-list',filmsList,String(lid),key)).rating||null;
  const effective=greater(record.rating||null,floor),rating=Number(effective?.value);
  return Number.isFinite(rating)&&rating>=.5&&rating<=5&&rating*2%1===0?rating:null;
 }

 // AIR-559: the durable provenance of inferred Letterboxd-to-TMDB pairs on a fact record, `inferredPairs`: an APPEND-ONLY list with one entry per exact pair an inferred import attempted or linked on this
 // record (never replaced, never removed, never lifted by a later verification). The claim planner refuses a pair that has an entry (a title/year match is not proof of the lid). A record holds one lid and one
 // movie, so the list stays tiny; above INFERRED_PAIRS_MAX, or when it is unreadable, a new inferred pair is refused (fail closed), never written over.
 const INFERRED_PAIRS_MAX=8;
 const inferredPair=(identity,links)=>({kind:identity.kind,basis:identity.basis,sourceRef:identity.sourceRef,letterboxd:String(links.letterboxd),tmdb:String(links.tmdb)});
 const namesPair=(entry,links)=>!!entry&&typeof entry==='object'&&entry.letterboxd===String(links.letterboxd)&&String(entry.tmdb)===String(links.tmdb);
 const statesPair=(record,links)=>record?.links?.letterboxd===String(links.letterboxd)&&record?.links?.tmdb===String(links.tmdb);
 // Adds the pair's entry to `current` (mutates); returns true when it changed. Throws when the list is unreadable or full: an inferred pair is never linked without its own entry.
 function addInferredPair(current,identity,links){
  const list=current.inferredPairs;
  if(list!==undefined&&!Array.isArray(list))throw new FactsError('alias_conflict','Unreadable inferred pair provenance');
  if((list||[]).some(entry=>namesPair(entry,links)))return false;
  if((list||[]).length>=INFERRED_PAIRS_MAX)throw new FactsError('alias_conflict','Too many inferred pairs on one record');
  current.inferredPairs=[...(list||[]),inferredPair(identity,links)];
  return true;
 }
 // Marks the record an inferred pair is about to be linked to, BEFORE the alias exists, and reads the mark back, so no reader can ever see that alias on a record without the entry for THIS pair (a crash between
 // the alias and the facts, or another writer completing the record's ids from the index, cannot launder it, and an earlier failed pair's entry never stands in for it). A record that already states exactly this
 // pair without an entry was linked independently before and is preserved unmarked. Idempotent. Returns false (refuse the link) when the entry cannot be written or read back.
 async function markInferredPair(env,key,links,identity){
  try{
   await casJSON(env,recordKey(key),emptyRecord(key,{}),current=>{
    if(current.redirectTo||current.migrating)throw new FactsError('write_contention','Record started a migration during write');
    // The list's shape is checked before it is read, so a malformed historical value is a typed refusal (alias_conflict), never a TypeError.
    if(current.inferredPairs!==undefined&&!Array.isArray(current.inferredPairs))throw new FactsError('alias_conflict','Unreadable inferred pair provenance');
    if(statesPair(current,links)&&!current.inferredPairs?.some(entry=>namesPair(entry,links)))return null;
    return addInferredPair(current,identity,links)?current:null;
   });
  }catch(error){if(error instanceof FactsError&&error.code==='alias_conflict')return false;throw error;}
  // Read back at the write boundary: the entry of THIS pair is stored (or the record states the pair independently); entries are never removed, so the alias written next cannot outrun it.
  const {value:back}=await readJSON(env,recordKey(key));
  if(!back||back.inferredPairs!==undefined&&!Array.isArray(back.inferredPairs))return false;
  return (back.inferredPairs||[]).some(entry=>namesPair(entry,links))||statesPair(back,links);
 }
 // Writes observations into one record. A redirected record is followed once; a fenced one sends the write to its target.
 async function recordObservations(env,factKey,links,observations,{floors={},identity=null,extra=[],lidOnly=false,attach=null,rewrite=false,archive=false,companions=null}={}){
  // AIR-903: after Stage A is open at its flip generation, rating and watched observations are relational writes. Before that flip this returns handled:false and the document path below is unchanged. A flipped stage that is not open fails closed.
  if(typeof PersonalStageA!=='undefined'){
   const routed=await PersonalStageA.writeObservations(env,{factKey,links,observations,floors,extra,identity,lidOnly,attach,rewrite,archive,companions});
   if(routed.handled)return routed.result;
  }
  let key=factKey;
  for(let hop=0;hop<2;hop++){
   const {value}=await readJSON(env,recordKey(key));
   const next=value?.redirectTo||value?.migrating?.to;
   if(!next)break;
   // AIR-673: a lid-only write lands on exactly the lid's own record; a record that moved is a conflict, never followed. AIR-675: so does the completion of an attached pair (`attach`).
   if(lidOnly||attach)throw new FactsError('alias_conflict','The lid-only record was redirected');
   if(hop===1)throw new FactsError('redirect_chain','Record redirect chain is longer than one hop');
   key=next;
  }
  const outcomes=[];
  const {value:record}=await casJSON(env,recordKey(key),emptyRecord(key,links),current=>{
   if(current.redirectTo||current.migrating)throw new FactsError('write_contention','Record started a migration during write');
   if(lidOnly&&current.links?.tmdb!=null)throw new FactsError('alias_conflict','The lid-only record already carries a movie id');
   // AIR-675: the completion of an attached pair puts THIS movie id on the lid's own record; a record that holds another movie id or another Letterboxd id is a conflict, never relabelled.
   if(attach&&((current.links?.tmdb!=null&&String(current.links.tmdb)!==String(attach.tmdb))||(current.links?.letterboxd!=null&&current.links.letterboxd!==attach.lid)))throw new FactsError('alias_conflict','The record already carries another identity');
   outcomes.length=0;let changed=false;
   // An inferred identity (AIR-388, ADR 0104) is recorded on the record that first receives the Letterboxd id: a fresh record, or an
   // existing one that had no Letterboxd id. A record that already holds facts and a Letterboxd id keeps whatever it had, so a
   // verified record is never relabelled, and a replay (the identity is already there) changes nothing.
   const untouched=!current.watched&&!current.rating&&!current.watchlist,letterboxdMissing=current.links.letterboxd==null;
   // AIR-559: the PAIR an inferred write completes (it fills the record's Letterboxd or TMDB id) gets its own `inferredPairs` entry in the same compare-and-swap, also on a record that already held facts
   // and a Letterboxd id (a Diary-first record gaining an inferred TMDB id). A record that already stated both ids gains nothing: that pair was linked independently before.
   const fillsPair=Object.entries(links||{}).some(([k,v])=>v!=null&&current.links[k]==null);
   if(identity&&fillsPair&&links?.letterboxd!=null&&links?.tmdb!=null&&addInferredPair(current,identity,links))changed=true;
   for(const [k,v] of Object.entries(links||{}))if(v!=null&&current.links[k]==null){current.links[k]=String(v);changed=true;}
   if(identity&&!current.identity&&(untouched||letterboxdMissing)){current.identity={kind:identity.kind,basis:identity.basis,sourceRef:identity.sourceRef};changed=true;}
   for(const {fact,observation:incoming} of observations){const result=applyObservation(current,fact,incoming,{floor:floors[fact]||null});outcomes.push({fact,...result});if(result.outcome==='new'||result.outcome==='replaces')changed=true;}
   // AIR-675: `rewrite` writes the record UNCHANGED (the same document, its exact `etag` compare-and-swap) so that its ratings view rows are derived from THIS record value in the SAME batch (`viewWrites` of the casOwned write): a repair of the view
   // that cannot lose a newer ordinary update of the record between a read and a separate projection.
   return changed||rewrite?current:null;
  },{extra});
  return {factKey:key,record,outcomes};
 }

 // The view index is a projection of records under every id of the film; it is never the source of a fact.
 async function projectRecords(env,records,{extra=[]}={}){
  if(typeof RatingsD1!=='undefined'){const projected=await RatingsD1.projectView(env,records,{extra});if(projected.owned)return {changed:projected.changed};}
  // AIR-558: the view index has no raw object any more, so a ratings domain that does not own the projection (marker not d1 and open) projects nothing. The
  // facts stay the source of truth and the callers keep their gates (a held domain is reported as blocked); the former raw projection was invisible there.
  return {changed:0};
 }

 // Stores a complete scan summary only if it is newer than the stored one. Returns the summary it replaced.
 // A summary is published only after the facts it implies are written (staged publication). The stage keeps the summary it
 // will replace, so the films that drop out of a list keep their last observation even after a crash; a retry of the same scan
 // resumes the stage, and a newer scan first finishes an unfinished older one.
 const pendingKey=key=>key.replace(/\.json$/,'.pending.json');
 // The stage also keeps the context its scan saw (the watchlist and its trusted links), so a resumed stage is applied with its own
 // context, never with a newer scan's.
 async function stagedScan(env,key,summary,context,apply){
  const {value:open}=await readJSON(env,pendingKey(key));
  if(open&&!open.done&&open.summary.scanId!==summary.scanId)await finishStage(env,key,open,apply);
  const {value:published}=await readJSON(env,key);
  if(published&&Date.parse(published.observedAt)>=Date.parse(summary.observedAt))return {stored:false};
  let stage=null;
  await casJSON(env,pendingKey(key),null,current=>{
   if(current&&!current.done&&current.summary.scanId===summary.scanId){stage=current;return null;}
   if(current&&!current.done)throw new FactsError('write_contention','Another scan stage opened during write');
   stage={schemaVersion:1,done:false,summary,previous:published||null,context,stagedAt:new Date().toISOString()};return stage;
  });
  return finishStage(env,key,stage,apply);
 }
 async function finishStage(env,key,stage,apply){
  const result=await apply(stage.summary,stage.previous,stage.context||{});
  await casJSON(env,key,null,current=>current&&Date.parse(current.observedAt)>=Date.parse(stage.summary.observedAt)?null:stage.summary);
  await casJSON(env,pendingKey(key),null,current=>current&&!current.done&&current.summary.scanId===stage.summary.scanId?{done:true,scanId:stage.summary.scanId,finishedAt:new Date().toISOString()}:null);
  return {stored:true,...result};
 }
 const linkedLid=(index,lid)=>index['letterboxd:'+lid]||null;
 // Trusted links of current watchlist films: the Letterboxd id and the TMDB id Letterboxd's own film page gives.
 // Only the fields a resumed stage needs: the Letterboxd id and the trusted TMDB id.
 function contextFilms(films){return [...watchlistLinks(films).values()].map(links=>({id:links.letterboxd,tmdbId:links.tmdb}));}
 function watchlistLinks(films){const map=new Map();for(const film of films||[]){const lid=String(film?.id??'');if(!LID.test(lid))continue;const tmdb=film.tmdbId!=null&&TMDB.test(String(film.tmdbId))?String(film.tmdbId):null;map.set(lid,{letterboxd:lid,tmdb});}return map;}

 // Ids that would put a second id of the same kind on a record are never written; they are listed for the identity review.
 async function noteConflict(env,links,reason){
  const marker=await stageAAuthority(env);
  if(marker.authority==='d1'||marker.authority==='unavailable')return;
  const id=aliasesOf(links).join(' '),now=new Date().toISOString();
  await casJSON(env,FACTS_KEYS.conflicts,{},current=>{const prior=current[id];current[id]={links:{letterboxd:links?.letterboxd??null,tmdb:links?.tmdb??null},reason,firstSeenAt:prior?.firstSeenAt||now,lastSeenAt:now,count:(prior?.count||0)+1};return current;});
 }
 async function linkOrNote(env,links,options){
  try{return await linkFilm(env,links,options);}
  catch(error){if(error.code!=='alias_conflict')throw error;await noteConflict(env,links,'alias_conflict');return null;}
 }

 // A complete public films list (EPG commit or ratings refresh): only records whose value changed, for films that already have a
 // record or are on the current watchlist (ADR-0024). Every step is idempotent, so a resumed stage repeats it safely.
 async function applyFilmsListScan(env,{scanId,observedAt,films,total},{watchlistFilms=[]}={}){
  if(!scanId||!films||typeof films!=='object')throw new FactsError('invalid_scan','Scan summary is incomplete');
  const marker=await stageAAuthority(env);
  if(marker.authority==='unavailable')throw new FactsError('stage_a_unavailable',marker.reason||'stage_not_open');
  if(marker.authority==='d1')return {stored:false,written:0,carried:0,conflicts:0,outcomes:{},retired:true};
  const summary={schemaVersion:1,scanId,observedAt,total:total??Object.keys(films).length,films};
  return stagedScan(env,FACTS_KEYS.filmsList,summary,{watchlistFilms:contextFilms(watchlistFilms)},async(current,previous,context)=>{
   const watchlist=watchlistLinks(context.watchlistFilms);
   const [{value:links},{value:index}]=await Promise.all([readJSON(env,FACTS_KEYS.links),readJSON(env,FACTS_KEYS.viewIndex)]);
   const linkIndex=links||{},view=index||{},records=[],outcomes={};
   const count=list=>{for(const item of list)outcomes[item.outcome]=(outcomes[item.outcome]||0)+1;};
   let carried=0,written=0,conflicts=0;
   // A film the replaced summary listed and this one does not keeps the old observation in its record.
   for(const lid of Object.keys(previous?.films||{})){
    if(Object.hasOwn(current.films,lid))continue;
    const factKey=linkedLid(linkIndex,lid);if(!factKey)continue;
    const old=await summaryObservations('films-list',previous,lid,factKey);
    const result=await recordObservations(env,factKey,{letterboxd:lid},Object.entries(old).map(([fact,o])=>({fact,observation:o})));
    count(result.outcomes);records.push(result.record);if(result.outcomes.some(o=>o.outcome==='new'||o.outcome==='replaces'))carried++;
   }
   for(const [lid,rating] of Object.entries(current.films)){
    const known=linkedLid(linkIndex,lid);
    if(!known&&!watchlist.has(lid))continue;
    if(known&&view[lid]?.watched===true&&view[lid]?.actualRating===rating)continue;
    const factKey=known||await linkOrNote(env,watchlist.get(lid));
    if(!factKey){conflicts++;continue;}
    const seen=await summaryObservations('films-list',current,lid,factKey);
    const result=await recordObservations(env,factKey,watchlist.get(lid)||{letterboxd:lid},Object.entries(seen).map(([fact,o])=>({fact,observation:o})));
    count(result.outcomes);records.push(result.record);if(result.outcomes.some(o=>o.outcome==='new'||o.outcome==='replaces'))written++;
   }
   await projectRecords(env,records);
   return {written,carried,conflicts,outcomes};
  });
 }

 // A complete watchlist. Listed films become watchlist: true; a film whose projected membership is true and that the list no
 // longer shows becomes watchlist: false. Only changed records are written.
 async function applyWatchlistScan(env,{scanId,observedAt,films}){
  if(!scanId||!Array.isArray(films))throw new FactsError('invalid_scan','Watchlist summary is incomplete');
  if(typeof PersonalStageA!=='undefined'){
   const marker=await PersonalStageA.stageAMarker(env);
   if(marker.authority==='unavailable')throw new FactsError('stage_a_unavailable',marker.reason||'stage_not_open');
   if(marker.authority==='d1'){
    if(typeof WatchlistD1==='undefined')throw new FactsError('watchlist_facts_fenced','Watchlist authority is not in this runtime');
    const authority=await WatchlistD1.readAuthority(env);
    const listing=await WatchlistD1.readListingCapability(env);
    if(authority.state==='d1'&&authority.writes==='open'&&listing.ok===true&&listing.mode==='sealed')return {written:0,conflicts:0,outcomes:{},retired:true};
    throw new FactsError('watchlist_facts_fenced','Stage A is open and the sealed Watchlist publication is not open');
   }
  }
  const given=contextFilms(films.map(film=>typeof film==='object'?film:{id:film})),summary={schemaVersion:1,scanId,observedAt,films:given.map(film=>film.id)};
  return stagedScan(env,FACTS_KEYS.watchlist,summary,{watchlistFilms:given},async(current,previous,context)=>{
   const byLid=watchlistLinks(context.watchlistFilms);
   const [{value:links},{value:index}]=await Promise.all([readJSON(env,FACTS_KEYS.links),readJSON(env,FACTS_KEYS.viewIndex)]);
   const linkIndex=links||{},view=index||{},set=new Set(current.films),records=[],outcomes={};let written=0,conflicts=0;
   const write=async(lid,value)=>{
    const factKey=linkedLid(linkIndex,lid)||await linkOrNote(env,byLid.get(lid)||{letterboxd:lid});
    if(!factKey){conflicts++;return;}
    const o=await observation({factKey,fact:'watchlist',value,observedAt:current.observedAt,source:'letterboxd_watchlist',sourceRef:current.scanId});
    const result=await recordObservations(env,factKey,byLid.get(lid)||{letterboxd:lid},[{fact:'watchlist',observation:o}]);
    for(const item of result.outcomes)outcomes[item.outcome]=(outcomes[item.outcome]||0)+1;
    records.push(result.record);if(result.outcomes.some(item=>item.outcome==='new'||item.outcome==='replaces'))written++;
   };
   for(const lid of current.films)if(view[lid]?.watchlist!==true)await write(lid,true);
   for(const [id,item] of Object.entries(view))if(item?.watchlist===true&&LID.test(id)&&!set.has(id)&&linkedLid(linkIndex,id))await write(id,false);
   await projectRecords(env,records);
   return {written,conflicts,outcomes};
  });
 }

 // A single observation for one film by its Letterboxd id (per-film page lookup or owner edit). The scan summary's
 // observation is the floor, so a lookup older than the latest scan never overrides it.
 async function recordFilmFacts(env,lid,facts,{observedAt,source,sourceRef=null}){
  if(typeof PersonalStageA!=='undefined'&&(await PersonalStageA.stageAMarker(env)).authority==='d1'){
   // The scan documents are frozen since the flip and are not read; a floor is what `personal_floor` holds (AIR-996).
   const observations=[];
   for(const [fact,value] of Object.entries(facts))observations.push({fact,observation:await observation({factKey:lid,fact,value,observedAt,source,sourceRef})});
   const result=await recordObservations(env,lid,{letterboxd:lid},observations);
   const accepted=result.outcomes.length>0&&result.outcomes.every(item=>item.outcome==='new'||item.outcome==='replaces'||item.outcome==='unchanged');
   // The relational result names no value. Callers compare `record.rating`, so it is the Film's current fact: the written value, or the newer one that won.
   const current='rating' in facts&&result.filmId?await factsDb(env).prepare("SELECT value FROM personal_fact WHERE film_id=? AND kind='rating'").bind(result.filmId).first():null;
   const record=current?{...result.record,rating:{value:current.value==null?null:Number(current.value)}}:result.record;
   return {...result,record,conflict:false,accepted};
  }
  const factKey=await linkOrNote(env,{letterboxd:lid});
  if(!factKey)return {factKey:null,record:null,outcomes:[],conflict:true,accepted:false};
  const [{value:filmsList},{value:watchlist}]=await Promise.all([readJSON(env,FACTS_KEYS.filmsList),readJSON(env,FACTS_KEYS.watchlist)]);
  const floors={...await summaryObservations('films-list',filmsList,lid,factKey),...await summaryObservations('watchlist',watchlist,lid,factKey)};
  const observations=[];
  for(const [fact,value] of Object.entries(facts))observations.push({fact,observation:await observation({factKey,fact,value,observedAt,source,sourceRef})});
  const result=await recordObservations(env,factKey,{letterboxd:lid},observations,{floors});
  const accepted=result.outcomes.length>0&&result.outcomes.every(item=>item.outcome==='new'||item.outcome==='replaces'||item.outcome==='unchanged');
  if(!result.relational)await projectRecords(env,[result.record]);
  return {...result,conflict:false,accepted};
 }

 // AIR-287 (ADR 0054) and ADR 0067: diary evidence as facts, in one batch per diary page. Each film is linked by its
 // Letterboxd id only (one links compare-and-swap for the batch). watched: true and, when the page shows one, the rating
 // are observations at the watched date, so a newer observation from any other source (the films-list floor included)
 // still wins. The rating observation also carries `ingestedAt`, the page-read time (`readAt`, else now): a later read
 // of a different rating on that same date replaces the earlier diary observation, and a late write of an earlier read
 // does not. `ingestedAt` is not part of the observation id, so a reread of the same value is the same observation. A
 // film whose projection already shows the same watched and rating is not written. One view-index projection for the batch.
 // AIR-393: what a Diary page is about to change, read from the view index before anything is written (a new watched fact, or a different
 // rating). The ratings run saves this plan on its record before applying the page, so a crash after the facts are written cannot lose it.
 const diaryItems=evidence=>(evidence||[]).map(item=>({...item,ref:item?.lid?String(item.lid):item?.tmdb?'tmdb_'+item.tmdb:''})).filter(item=>(item.lid?LID.test(String(item.lid)):TMDB.test(String(item.tmdb||'')))&&/^\d{4}-\d{2}-\d{2}$/.test(String(item.watchedDate||'')));
 async function planDiaryChanges(env,evidence){
  const items=diaryItems(evidence);
  if(!items.length)return [];
  const view=await diaryView(env,items.map(item=>item.ref)),out=[];
  for(const item of items){
   const before=view[item.ref]||{};
   if(before.watched===true&&(item.rating==null||before.actualRating===item.rating))continue;
   const previous=typeof before.actualRating==='number'&&Number.isFinite(before.actualRating)?before.actualRating:null;
   if(before.watched!==true)out.push({lid:item.ref,kind:'added',rating:item.rating??null});
   else if(item.rating!=null&&previous!==item.rating)out.push({lid:item.ref,kind:'updated',from:previous,rating:item.rating});
  }
  return out;
 }
 // AIR-393: which planned effects the stored view really shows now. A replay of a page cannot tell its own earlier writes from none, but it can
// tell whether the effect is there: a film is watched, or carries exactly the planned rating. Another writer's different value, or a write the
// page lost as older, is not confirmed.
 async function confirmDiaryEffects(env,groups){
  const view=await diaryView(env,[...(groups?.added||[]),...(groups?.updated||[])].map(item=>item.id));
  return {added:(groups?.added||[]).filter(item=>view[item.id]?.watched===true),updated:(groups?.updated||[]).filter(item=>view[item.id]?.actualRating===item.rating)};
 }
 async function applyDiaryEvidence(env,evidence){
  const items=diaryItems(evidence);
  const summary={films:items.length,written:0,unchanged:0,older:0,skipped:0,conflicts:0,unresolved:[],ratings:{},changes:[],attributed:[]};
  if(!items.length)return summary;
  const relational=await stageAIsOpen(env);
  // The scan documents are read before the flip only; after it a floor is what `personal_floor` holds.
  const [view,{value:filmsList},{value:watchlist}]=await Promise.all([diaryView(env,items.map(item=>item.ref)),...(relational?[{},{}]:[readJSON(env,FACTS_KEYS.filmsList),readJSON(env,FACTS_KEYS.watchlist)])]);
  const due=items.filter(item=>!(view[item.ref]?.watched===true&&(item.rating==null||view[item.ref]?.actualRating===item.rating)));
  summary.skipped=items.length-due.length;
  const keys=new Map(),conflicted=[];
  // After the flip the claims say which Film it is, and the key only enters the observation id.
  if(relational)for(const item of due)keys.set(item.ref,factKeyFor(diaryRefLinks(item.ref)));
  else if(due.length)await withLinks(env,index=>{
   keys.clear();conflicted.length=0;let changed=false;
   for(const item of due){
    const alias=item.lid?'letterboxd:'+item.lid:item.ref,known=index[alias];
    if(known){keys.set(item.ref,known);continue;}
    const key=factKeyFor(diaryRefLinks(item.ref));
    if(Object.entries(index).some(([other,value])=>value===key&&other!==alias)){conflicted.push(item.ref);continue;}
    index[alias]=key;keys.set(item.ref,key);changed=true;
   }
   return changed?index:null;
  });
  for(const ref of conflicted){summary.conflicts++;await noteConflict(env,diaryRefLinks(ref),'alias_conflict');}
  const records=[];
  for(const item of due){
   const factKey=keys.get(item.ref);if(!factKey)continue;
   const tmdbFromKey=relational?null:/^tmdb-([1-9]\d{0,11})$/.exec(factKey)?.[1]||null;
   const base={factKey,observedAt:item.watchedDate+'T00:00:00.000Z',source:'letterboxd_diary',sourceRef:item.sourceRef||null};
   const observations=[{fact:'watched',observation:await observation({...base,fact:'watched',value:true})}];
   if(item.rating!=null){
    const rating=await observation({...base,fact:'rating',value:item.rating});
    const ingestedAt=typeof item.readAt==='string'&&ISO.test(item.readAt)?item.readAt:new Date().toISOString();
    observations.push({fact:'rating',observation:{...rating,ingestedAt}});
   }
   const floors={...await summaryObservations('films-list',filmsList,item.lid,factKey),...await summaryObservations('watchlist',watchlist,item.lid,factKey)};
   let result;
   try{result=await recordObservations(env,factKey,item.lid?{letterboxd:item.lid,...(tmdbFromKey?{tmdb:tmdbFromKey}:{})}:{tmdb:item.tmdb},observations,{floors});}
   catch(error){
    // One film without a Film identity must not cost the rest of the page.
    if(error.code!=='stage_a_film_unresolved'&&error.code!=='stage_a_identity_conflict')throw error;
    // Without a lid there is no claim to keep the observation under; the item is retried while it stays in the feed.
    if(item.lid)await keepSourceObservations(env,item.lid,observations,error.code);
    summary.unresolved.push(item.ref);
    continue;
   }
   records.push(result.record);
   if(result.outcomes.some(o=>o.outcome==='new'||o.outcome==='replaces')){
    summary.written++;
    // AIR-393: what this write changed for the film, from the view as it stood before the writes (a new watched fact, or a different rating).
    const before=view[item.ref]||{},previous=typeof before.actualRating==='number'&&Number.isFinite(before.actualRating)?before.actualRating:null;
    if(before.watched!==true)summary.changes.push({lid:item.ref,tmdb:result.record?.links?.tmdb||null,kind:'added',rating:item.rating??null});
    else if(item.rating!=null&&previous!==item.rating)summary.changes.push({lid:item.ref,tmdb:result.record?.links?.tmdb||null,kind:'updated',from:previous,rating:item.rating});
   }
   else if(result.outcomes.some(o=>o.outcome==='older'))summary.older++;else summary.unchanged++;
  }
  if(relational){
   const late=await attributeDiaryObservations(env);
   summary.attributed=late.changes;summary.unresolved=summary.unresolved.filter(lid=>!Object.hasOwn(late.settled,lid));
  }
  // A relational write returns no record values: what is effective now is read back from the facts.
  const current=relational?await diaryView(env,items.map(item=>item.ref)):null;
  for(const item of items){const record=records.find(r=>item.lid?r?.links?.letterboxd===item.lid:String(r?.links?.tmdb)===item.tmdb);const value=current?current[item.ref]?.actualRating:record?record.rating?.value:view[item.ref]?.actualRating;if(value!=null)summary.ratings[item.ref]=value;}
  await projectRecords(env,records.filter(Boolean));
  return summary;
 }

 // The owner's watched mark on a verified catalog film (ADR-0032) is the one writer that may create a record with only a trusted
 // TMDB alias: the identity is the catalog film the owner marked, never a Letterboxd id, a slug or a title. An existing record
 // that already holds tmdb:<n> is reused; no record is ever merged here.
 // Movie ids already linked to a fact. A rated-archive identity check uses this so a second short code cannot claim the same movie.
 async function knownMovieIds(env){
  const marker=await flippedOrLegacy(env);
  if(marker.authority==='d1'){
   const db=factsDb(env);
   if(!db||typeof db.prepare!=='function')return [];
   const rows=await db.prepare("SELECT value FROM film_external_id WHERE scheme='tmdb' AND trusted=1 AND conflicting=0").all();
   return (rows.results||[]).map(row=>String(row.value));
  }
  const {value}=await readJSON(env,FACTS_KEYS.links),ids=[];
  if(!value||typeof value!=='object')return ids;
  for(const alias of Object.keys(value)){const match=/^tmdb:([1-9]\d{0,11})$/.exec(alias);if(match)ids.push(match[1]);}
  return ids;
 }
 async function linkTmdbOnly(env,tmdb){
  if(!TMDB.test(String(tmdb)))throw new FactsError('invalid_identity','Invalid TMDB id');
  const alias='tmdb:'+tmdb;let factKey=null;
  await withLinks(env,index=>{factKey=index[alias]||factKeyFor({tmdb});if(index[alias])return null;index[alias]=factKey;return index;});
  return factKey;
 }
 // Writes only the `watched` fact from the owner. A value equal to the current effective value (stored, or the films-list scan
 // summary of a linked Letterboxd id) writes nothing, so a repeated click or a retry is `unchanged`.
 // ADR 0285 decision 4: a manual `watched: true` removes the Film's «Особо жду» subscription. While the table is absent nothing changes.
 async function recordOwnerWatchedMark(env,tmdb,watched,{observedAt}){
  if(typeof watched!=='boolean')throw new FactsError('invalid_observation','watched must be a boolean');
  const anticipating=watched&&typeof FilmAnticipation!=='undefined'&&await FilmAnticipation.anticipationPresent(env);
  // The mark that writes nothing (already watched): the delete is the only statement.
  const clearOnly=async()=>{
   const owner=await PersonalStageA.claimedFilm(env,{tmdb:String(tmdb)});
   if(owner.state==='owned')await FilmAnticipation.clearAnticipation(env,owner.filmId);
  };
  if(typeof PersonalStageA!=='undefined'){
   const marker=await PersonalStageA.stageAMarker(env);
   if(marker.authority==='unavailable')throw new FactsError('stage_a_unavailable','Stage A is not open');
   if(marker.authority==='d1'){
    const current=await PersonalStageA.effectiveWatched(env,String(tmdb));
    if(current&&current.value===watched){if(anticipating)await clearOnly();return {factKey:'tmdb:'+tmdb,outcome:'unchanged',watched};}
    const incoming=await observation({factKey:'tmdb:'+tmdb,fact:'watched',value:watched,observedAt,source:'owner'});
    const result=await recordObservations(env,'tmdb:'+tmdb,{tmdb:String(tmdb)},[{fact:'watched',observation:incoming}],{floors:{},companions:anticipating?(fact,filmId)=>fact==='watched'?FilmAnticipation.anticipationClearStatements(filmId):[]:null});
    const outcome=result.outcomes[0]?.outcome;
    // Nothing was written but the effective value is true (a concurrent writer): the delete stands alone. An effective `false` deletes nothing.
    if(anticipating&&(outcome==='unchanged'||outcome==='older'&&current?.value===true))await clearOnly();
    return {factKey:result.factKey,outcome:outcome==='new'||outcome==='replaces'?'saved':outcome==='older'?'older':'unchanged',watched:outcome==='older'&&current?current.value:watched};
   }
  }
  let key=await linkTmdbOnly(env,tmdb),{value:record}=await readJSON(env,recordKey(key));
  const next=record?.redirectTo||record?.migrating?.to;
  if(next){key=next;({value:record}=await readJSON(env,recordKey(key)));}
  const lid=record?.links?.letterboxd||null,{value:filmsList}=lid?await readJSON(env,FACTS_KEYS.filmsList):{value:null};
  const floor=(await summaryObservations('films-list',filmsList,lid,key)).watched||null,effective=greater(record?.watched||null,floor);
  // Before the Stage A flip the fact is a document, so the delete cannot share its batch; it follows the accepted mark.
  const legacyClear=async()=>{if(anticipating&&typeof PersonalStageA!=='undefined')await clearOnly();};
  if(effective&&effective.value===watched){await legacyClear();return {factKey:key,outcome:'unchanged',watched};}
  const incoming=await observation({factKey:key,fact:'watched',value:watched,observedAt,source:'owner'});
  const result=await recordObservations(env,key,{tmdb:String(tmdb)},[{fact:'watched',observation:incoming}],{floors:{watched:floor}});
  const outcome=result.outcomes[0]?.outcome;
  const saved=outcome==='new'||outcome==='replaces'?'saved':outcome==='older'?'older':'unchanged';
  if(result.relational){if(saved!=='older'||effective?.value===true)await legacyClear();return {factKey:result.factKey,outcome:saved,watched:saved==='saved'?watched:(effective?effective.value:null)};}
  await projectRecords(env,[result.record]);
  const current=greater(result.record?.watched||null,floor);
  if(current?.value===true)await legacyClear();
  return {factKey:result.factKey,outcome:saved,watched:current?current.value:null};
 }

 // ---- Baseline import (contract "Baseline import protocol"): a permanent owner-only maintenance route behind the Worker's
 // Cloudflare Access, with no switch: the former LETTERBOXD_BASELINE_IMPORT (ADR 0053) and LETTERBOXD_FACTS (ADR 0055) are
 // retired. The routine writers always record facts, so the next sync cannot clear imported ratings by absence.
 const VIEW_FIELDS={rating:'actualRating',watched:'watched',watchlist:'watchlist'};
 const HEX64=/^[0-9a-f]{64}$/,DAY=/^\d{4}-\d{2}-\d{2}$/,MAX_ITEMS=200,MAX_CHUNK=10000;
 const importKey=(sha,chunk,kind)=>FACTS_PREFIX.replace('facts/','imports/')+sha+'/chunks/'+chunk+'.'+kind+'.json';
 // Strict input: the origin binds the request to one archive; items name trusted ids and the facts the export showed.
 function validateBaselineRequest(body,{needItems=true,now=Date.now()}={}){
  const fail=message=>{throw new FactsError('invalid_request',message);};
  if(!body||typeof body!=='object'||Array.isArray(body))fail('Expected a JSON object');
  const origin=body.origin;
  if(!origin||!HEX64.test(String(origin.archiveSha256||'')))fail('origin.archiveSha256 must be a SHA-256');
  if(typeof origin.generatedAt!=='string'||!ISO.test(origin.generatedAt)||Date.parse(origin.generatedAt)>now||Date.parse(origin.generatedAt)<Date.UTC(2011,0,1))fail('origin.generatedAt must be a past ISO UTC time');
  if(!['archive_name','owner_declared'].includes(origin.generatedAtSource))fail('origin.generatedAtSource must be archive_name or owner_declared');
  if(!Number.isInteger(body.chunk)||body.chunk<0||body.chunk>MAX_CHUNK)fail('chunk must be an integer 0..'+MAX_CHUNK);
  if(!needItems)return {origin,chunk:body.chunk,items:[]};
  if(!Array.isArray(body.items)||!body.items.length||body.items.length>MAX_ITEMS)fail('items must hold 1..'+MAX_ITEMS+' films');
  const lids=new Set();
  const items=body.items.map(item=>{
   if(!item||!LID.test(String(item.lid||'')))fail('Invalid Letterboxd id');
   if(lids.has(item.lid))fail('A film appears twice in one chunk');lids.add(item.lid);
   if(item.tmdb!=null&&!TMDB.test(String(item.tmdb)))fail('Invalid TMDB id');
   if(item.identity!==undefined||item.admit!==undefined)fail('Inferred baseline identity is retired');
   const facts=item.facts||{},keys=Object.keys(facts);
   if(!keys.length||keys.some(key=>!FACT_NAMES.includes(key)))fail('Unknown or missing facts');
   if('watched' in facts&&facts.watched!==true)fail('An export can only show watched: true');
   if('watchlist' in facts&&facts.watchlist!==true)fail('An export can only show watchlist: true');
   if('rating' in facts&&!validValue('rating',facts.rating))fail('Invalid rating');
   if('rating' in facts&&facts.watched!==true)fail('A rating or "not rated" row is also watched');
   const effectiveOn={};for(const [fact,day] of Object.entries(item.effectiveOn||{})){if(!FACT_NAMES.includes(fact)||!DAY.test(String(day)))fail('Invalid effectiveOn');effectiveOn[fact]=day;}
   // A verified item keeps the exact shape (and chunk hash) it always had; only an inferred one carries its kind.
   return {lid:String(item.lid),tmdb:item.tmdb!=null?String(item.tmdb):null,facts,effectiveOn};
  });
  return {origin,chunk:body.chunk,items};
 }
 const itemsHash=async items=>sha256(JSON.stringify(items));
 async function exportObservations(factKey,item,origin){
  const list=[];
  for(const fact of FACT_NAMES)if(fact in item.facts)list.push({fact,observation:await observation({factKey,fact,value:item.facts[fact],observedAt:origin.generatedAt,source:'letterboxd_export',sourceRef:origin.archiveSha256,effectiveOn:item.effectiveOn[fact]??null})});
  return list;
 }
 async function floorsFor(env,lid,factKey){
  const [{value:filmsList},{value:watchlist}]=await Promise.all([readJSON(env,FACTS_KEYS.filmsList),readJSON(env,FACTS_KEYS.watchlist)]);
  return {...await summaryObservations('films-list',filmsList,lid,factKey),...await summaryObservations('watchlist',watchlist,lid,factKey)};
 }
 // The record key the link index would give these ids, or alias_conflict, without writing.
 function plannedKey(index,links){
  const aliases=aliasesOf(links),keys=[...new Set(aliases.map(alias=>index[alias]).filter(Boolean))];
  if(keys.length>1)return null;
  const key=keys[0]||factKeyFor(links);
  for(const [alias,value] of Object.entries(index))if(value===key&&!aliases.includes(alias)&&aliases.some(mine=>mine.split(':')[0]===alias.split(':')[0]))return null;
  return key;
 }
 const tally=(counts,outcomes)=>{for(const item of outcomes)counts[item.outcome]=(counts[item.outcome]||0)+1;if(outcomes.some(item=>item.tie))counts.tie=(counts.tie||0)+outcomes.filter(item=>item.tie).length;};

 // Validate: what a commit of this chunk would do now, with no write.
 async function previewBaselineChunk(env,body){
  const {origin,chunk,items}=validateBaselineRequest(body);
  const {value:links}=await readJSON(env,FACTS_KEYS.links),index=links||{},counts={},films={conflict:0,planned:0};
  for(const item of items){
   const factKey=plannedKey(index,{letterboxd:item.lid,tmdb:item.tmdb});
   if(!factKey){films.conflict++;continue;}
   films.planned++;
   const {value:stored}=await readJSON(env,recordKey(factKey)),record=clone(stored)||emptyRecord(factKey,{letterboxd:item.lid,tmdb:item.tmdb}),floors=await floorsFor(env,item.lid,factKey);
   tally(counts,(await exportObservations(factKey,item,origin)).map(({fact,observation:o})=>({fact,...applyObservation(record,fact,o,{floor:floors[fact]||null})})));
  }
  return {chunk,films,outcomes:counts};
 }

 const ADMISSIONS_KEY='letterboxd/admissions/verified-films.json';
 // ADR 0258: inferred admission helpers (admitInferredFilm, admitInferredAtD1, the pre-canonical link) are retired. Historical receipts stay readable.
 // AIR-489 / ADR 0166 (option A). The Film bridge of a rated-only Diary id, written only after a verified source check
 // (src/letterboxd-diary-identity.js). Reuses the receipt pattern of ADR 0105 and the alias protocol of linkFilm; nothing is merged.
 const DIARY_IDENTITY_KEY=FACTS_PREFIX+'scans/diary-identity.json',DIARY_IDENTITY_CAP=200;
 // AIR-599 (sixth review of PR #1009): THE contract of the check-reservation fence of a Letterboxd identity effect, built here once and consumed unchanged by the Ratings D1 writes (ratings-d1) and the canonical D1 writes
 // (canonical-mutations) through `env.effectGuard = {sql, params}`. The SQL boolean holds only while the LOGICALLY RECONSTRUCTED check document still contains this holder's `"reservation":{"checkId":"<id>"` text. The document
 // is stored in parts cut every 60,000 bytes with no regard to JSON tokens, so a needle may span two adjacent parts: besides one part, the tail of each part joined to the head of the next is searched (the needle is far
 // shorter than a part, so it spans at most two). It asserts the TOKEN (the reservation still on the entry), not the wall clock. Same batch, no schema, no second authority.
 function reservationGuard(checkId){
  if(typeof checkId!=='string'||!/^[\w-]{8,80}$/.test(checkId))return null;
  const needle='"reservation":{"checkId":"'+checkId+'"',length=needle.length;
  return {sql:'(EXISTS (SELECT 1 FROM ratings_document WHERE key=? AND instr(body,?)>0) OR EXISTS (SELECT 1 FROM ratings_document a JOIN ratings_document b ON b.key=a.key AND b.part=a.part+1 WHERE a.key=? AND instr(substr(a.body,-?)||substr(b.body,1,?),?)>0))',params:[DIARY_IDENTITY_KEY,needle,DIARY_IDENTITY_KEY,length-1,length-1,needle]};
 }
 // The movie id each lid's record already carries, from the link index and the record (one read of the index, one per lid).
 async function diaryLinksFromClaims(env,lids){
  const wanted=[...new Set((lids||[]).map(String))].filter(lid=>LID.test(lid));
  const out=new Map();
  // An id with no claim yet still has a Personal key: its Diary evidence is kept as a source observation, so the identity check must go on for it (it is what creates the claim).
  for(const lid of wanted)out.set(lid,{factKey:'lb-'+lid,tmdb:null});
  const db=factsDb(env);
  if(!wanted.length||!db||typeof db.prepare!=='function')return out;
  const lidRows=await db.prepare("SELECT value, film_id FROM film_external_id WHERE scheme='letterboxd' AND trusted=1 AND conflicting=0 AND value IN ("+wanted.map(()=>'?').join(',')+")").bind(...wanted).all();
  const films=[...new Set((lidRows.results||[]).map(row=>row.film_id))];
  let movies={results:[]};
  if(films.length)movies=await db.prepare("SELECT film_id, value FROM film_external_id WHERE scheme='tmdb' AND trusted=1 AND conflicting=0 AND film_id IN ("+films.map(()=>'?').join(',')+")").bind(...films).all();
  const tmdbByFilm=new Map();
  for(const row of movies.results||[])if(!tmdbByFilm.has(row.film_id))tmdbByFilm.set(row.film_id,String(row.value));
  // `claimed`: one Film holds the trusted claims of both ids.
  for(const row of lidRows.results||[]){const tmdb=tmdbByFilm.get(row.film_id)||null;out.set(row.value,{factKey:row.film_id,tmdb,...(tmdb?{claimed:true}:{})});}
  return out;
 }
 async function diaryLinks(env,lids){
  const marker=await stageAAuthority(env);
  if(marker.authority==='unavailable')throw new FactsError('stage_a_unavailable',marker.reason||'stage_not_open');
  if(marker.authority==='d1')return diaryLinksFromClaims(env,lids);
  const {value:index}=await readJSON(env,FACTS_KEYS.links),out=new Map();
  for(const lid of lids||[]){
   if(!LID.test(String(lid)))continue;
   let key=index?.['letterboxd:'+lid]||null,tmdb=null;
   if(key){const {value:record}=await readJSON(env,recordKey(key));tmdb=record?.links?.tmdb??null;}
   out.set(lid,{factKey:key,tmdb:tmdb==null?null:String(tmdb)});
  }
  return out;
 }
 // The movie id of Letterboxd ids for the read side only (no write): lid -> tmdb string.
 async function tmdbForLids(env,lids){
  const out=new Map(),links=await diaryLinks(env,[...new Set(lids||[])]);
  for(const [lid,item] of links)if(item.tmdb&&TMDB.test(item.tmdb))out.set(lid,item.tmdb);
  return out;
 }
 // Links the movie id to the record that already holds the Letterboxd id (history kept) through the alias protocol, then projects it.
 // A movie id already linked to another record is an alias_conflict: it is noted and nothing is joined.
 async function bridgeDiaryFilm(env,{lid,tmdb}){
  if(!LID.test(String(lid||''))||!TMDB.test(String(tmdb||'')))throw new FactsError('invalid_identity','Invalid Diary identity');
  if(await stageAIsOpen(env)){
   // Nothing to link after the flip: the pair holds when the Film domain claims the movie and does not claim the id for another Film.
   const pair={letterboxd:lid,tmdb:String(tmdb)},movie={letterboxd:null,tmdb:String(tmdb)};
   const {authority,byKey}=await PersonalStageA.previewArchiveFacts(env,[pair,movie]);
   if(authority!=='d1')throw new FactsError('stage_a_unavailable','Stage A moved during the link');
   const both=byKey[lid+'\0'+tmdb],own=byKey['\0'+tmdb];
   if(both.reason==='stage_a_identity_conflict')return {state:'conflict'};
   if(!own.filmId)throw new FactsError('stage_a_film_unresolved','No Film claims the movie yet');
   return {state:'linked',factKey:factKeyFor(pair)};
  }
  let factKey;
  try{factKey=await linkFilm(env,{letterboxd:lid,tmdb:String(tmdb)});}
  catch(error){if(error.code!=='alias_conflict')throw error;await noteConflict(env,{letterboxd:lid,tmdb:String(tmdb)},'alias_conflict');return {state:'conflict'};}
  const {record}=await recordObservations(env,factKey,{letterboxd:lid,tmdb:String(tmdb)},[]);
  if(String(record?.links?.tmdb)!==String(tmdb))return {state:'conflict'};
  await projectRecords(env,[record]);
  return {state:'linked',factKey};
 }
 // Repairs the projection of an id whose alias and record link are already committed (a bridge that failed after them): reads the committed record and projects it
 // again, idempotently. It writes no alias, record fact, admission or Film. {state:'projected'|'absent'|'conflict'}.
 async function reprojectDiaryFilm(env,lid){
  const own=(await diaryLinks(env,[lid])).get(lid);
  if(!own?.factKey||!own.tmdb)return {state:'absent'};
  if(await stageAIsOpen(env))return {state:'projected'}; // the claims name the movie and there is no projection to repair
  const {value:record}=await readJSON(env,recordKey(own.factKey));
  if(!record||String(record.links?.tmdb)!==own.tmdb||record.links?.letterboxd!==lid)return {state:'conflict'};
  await projectRecords(env,[record]);
  return {state:'projected'};
 }
 // The receipt entry of a verified Diary identity. An entry that already holds the movie is kept; a code bound to another movie is a conflict.
 async function admitDiaryFilm(env,item){
  const key='tmdb_'+item.tmdb;let outcome='present';
  await casJSON(env,ADMISSIONS_KEY,{schemaVersion:1,films:{}},current=>{
   const films=current.films&&typeof current.films==='object'&&!Array.isArray(current.films)?current.films:(current.films={});
   for(const other of Object.values(films))if(other&&other.sourceCode===item.lid&&String(other.tmdb)!==String(item.tmdb)){outcome='conflict';return null;}
   if(films[key]){outcome=films[key].sourceCode===item.lid?'present':'other_code';return null;}
   films[key]={tmdb:String(item.tmdb),sourceCode:item.lid,archiveSha256:item.evidenceSha256,title:item.title,year:item.year,filmPath:item.filmPath,verifiedAt:item.verifiedAt,identity:'diary_page'};
   outcome='admitted';return current;
  });
  return outcome;
 }
 async function readAdmissionReceipts(env){return readJSON(env,ADMISSIONS_KEY);}
 // AIR-599 / ADR 0207 decision 4b (review of PR #1009): ONE document holds the whole shared state of the Letterboxd check, so every transition is one compare-and-swap: `films` (at most 200 entries) and `backlog`
 // (at most 2,000 ids the full `films` could not take: {lid:{slug,queuedAt,attempts,requeued?}}). An id is in exactly one of the two, and an id moves between them only inside one write.
 const DIARY_BACKLOG_CAP=2000;
 const normDiary=value=>{const ok=value&&value.schemaVersion===1&&value.films&&typeof value.films==='object';return ok?{...value,backlog:value.backlog&&typeof value.backlog==='object'&&!Array.isArray(value.backlog)?value.backlog:{}}:{schemaVersion:1,films:{},backlog:{}};};
 async function readDiaryIdentity(env){const {value}=await readJSON(env,DIARY_IDENTITY_KEY);return normDiary(value);}
 // The same document with its stored version: the compare-and-swap token of the owner `requeue` and `dismiss` route.
 async function readDiaryIdentityVersioned(env){const {value,etag}=await readJSON(env,DIARY_IDENTITY_KEY);return {doc:normDiary(value),version:etag??null};}
 // The backlog as a view of the same document (the version is the document's).
 async function readDiaryBacklog(env){const read=await readDiaryIdentityVersioned(env);return {doc:{schemaVersion:1,ids:read.doc.backlog},version:read.version};}
 // Only a SETTLED entry may be evicted (`owner_dismissed`, the one settled state the document keeps: a verified id is cleared, not kept). A link intent, a pending claim, a reserved, transport-retained, not-now or
 // below-cap entry and an entry at the attempt cap are never evicted.
 const diaryEvictable=entry=>!!entry&&entry.reason==='owner_dismissed';
 const backlogRecord=(hint,at)=>({slug:typeof hint?.slug==='string'&&/^[a-z0-9-]{1,200}$/.test(hint.slug)?hint.slug:null,queuedAt:ISO.test(String(hint?.queuedAt||''))?hint.queuedAt:at,attempts:Number.isInteger(hint?.attempts)&&hint.attempts>0?Math.min(hint.attempts,6):0});
 // One write of the shared document.
 //  set: {lid: entry}, clear: [lid], backlogAdd: {lid: hint} (an id already in the backlog keeps its record), backlogRemove: [lid], checkedAt: the time of a real check that got an answer (`lastCheckAt`, for the Monitor).
 //  expect / expectBacklog: {lid: JSON text of the entry / backlog record the caller READ, or null for none}. Everything the call does for an id is installed only while BOTH still equal what the caller read; otherwise
 //  nothing is done for that id and it is returned in `conflicts`, so a stale write never overwrites an owner `requeue` / `dismiss`, another caller's check or an intake that landed in between.
 //  `extra`: [sql, params] guard statements that ride in the SAME batch (a guard that fails rolls the write back; the ledger row token of a seed). Without a D1-owned store a write with `extra` is refused whole (`atomic_unavailable`).
 //  Above the entry cap the settled entries leave first; when the cap is still exceeded the ids this call ADDED are refused (`refused`): they are not entries, they stay (or are put, from `backlogOnRefuse`) in the backlog,
 //  and an id the full backlog cannot hold is returned in `full`. An existing entry is never dropped.
 async function updateDiaryIdentity(env,{set={},clear=[],backlogAdd={},backlogRemove=[],backlogOnRefuse={},expect=null,expectBacklog=null,checkedAt=null,extra=[]}={}){
  if(!Object.keys(set).length&&!clear.length&&!Object.keys(backlogAdd).length&&!backlogRemove.length&&!checkedAt)return {changed:false,refused:[],conflicts:[],full:[]};
  let refused=[],conflicts=[],full=[];
  // After the Stage C flip an entry is a row: a read returns its stored columns in their own order, not the text the caller wrote. Both sides are then compared in the stored form.
  const rows=typeof PersonalStageC!=='undefined'&&(await PersonalStageC.stageCMarker(env)).authority==='d1';
  const entryForm=rows?await PersonalStageC.storedDiaryForm(env):null;
  const storedText=(text,form)=>{if(!rows||typeof text!=='string')return text??null;try{return JSON.stringify(form(JSON.parse(text)));}catch{return text;}};
  const out=await casJSON(env,DIARY_IDENTITY_KEY,{schemaVersion:1,films:{},backlog:{}},current=>{
   const before=current.films||{},backlogBefore=current.backlog||{},films={...before},backlog={...backlogBefore};let changed=false;refused=[];conflicts=[];full=[];
   const text=(map,lid)=>Object.hasOwn(map,lid)?JSON.stringify(map[lid]):null;
   const differs=(map,lid,expected,form)=>{const held=text(map,lid);return held!==expected&&storedText(held,form)!==storedText(expected,form);};
   const moved=lid=>(expect&&Object.hasOwn(expect,lid)&&differs(before,lid,expect[lid],entryForm))||(expectBacklog&&Object.hasOwn(expectBacklog,lid)&&differs(backlogBefore,lid,expectBacklog[lid],raw=>PersonalStageC.storedDiaryBacklog(raw)));
   let lastCheckAt=typeof current.lastCheckAt==='string'?current.lastCheckAt:null;
   if(checkedAt&&ISO.test(checkedAt)&&(!lastCheckAt||checkedAt>lastCheckAt)){lastCheckAt=checkedAt;changed=true;}
   const skip=new Set();
   for(const lid of new Set([...Object.keys(set),...clear,...backlogRemove,...Object.keys(backlogAdd)]))if(moved(lid)){conflicts.push(lid);skip.add(lid);}
   for(const lid of clear)if(!skip.has(lid)&&films[lid]){delete films[lid];changed=true;}
   for(const [lid,item] of Object.entries(set)){if(!LID.test(lid)||skip.has(lid))continue;if(JSON.stringify(films[lid])!==JSON.stringify(item)){films[lid]=item;changed=true;}}
   for(const lid of backlogRemove)if(!skip.has(lid)&&backlog[lid]){delete backlog[lid];changed=true;}
   let ids=Object.keys(films);
   if(ids.length>DIARY_IDENTITY_CAP){
    const settled=ids.filter(id=>diaryEvictable(films[id])).sort((a,b)=>String(films[a].lastAttemptAt||'')<String(films[b].lastAttemptAt||'')?-1:1);
    for(const id of settled.slice(0,ids.length-DIARY_IDENTITY_CAP)){delete films[id];changed=true;}
    ids=Object.keys(films);
    if(ids.length>DIARY_IDENTITY_CAP){
     const added=ids.filter(id=>!before[id]);
     refused=added.slice(Math.max(0,added.length-(ids.length-DIARY_IDENTITY_CAP)));
     const nowIso=new Date().toISOString();
     for(const id of refused){
      delete films[id];
      // The refused id stays recoverable: its previous backlog record is restored, else the caller's hint is recorded.
      if(!backlog[id]){
       if(Object.hasOwn(backlogBefore,id))backlog[id]=backlogBefore[id];
       else if(backlogOnRefuse[id]&&Object.keys(backlog).length<DIARY_BACKLOG_CAP)backlog[id]=backlogRecord(backlogOnRefuse[id],nowIso);
       else full.push(id);
      }
     }
    }
   }
   for(const [lid,hint] of Object.entries(backlogAdd)){
    if(!LID.test(lid)||skip.has(lid)||backlog[lid]||films[lid])continue;
    if(Object.keys(backlog).length>=DIARY_BACKLOG_CAP){full.push(lid);continue;}
    backlog[lid]=backlogRecord(hint,new Date().toISOString());changed=true;
   }
   if(JSON.stringify(backlog)!==JSON.stringify(backlogBefore))changed=true;
   return changed?{...current,schemaVersion:1,films,backlog,...(lastCheckAt?{lastCheckAt}:{})}:null;
  },{extra});
  return {...(out||{}),refused,conflicts,full};
 }
 // The owner `requeue` and `dismiss` for ids wherever the shared check holds them: the entry, the backlog record, and (through `extra`, the ledger statements the caller planned) the Watchlist ledger row. ONE
 // compare-and-swap of the document whose stored version the owner saw, in ONE D1 batch with `extra`: all three change or none does. A moved document, or a moved ledger row (the statements carry its token), refuses the
 // whole request (`stale_revision`, nothing written). The document is written in every request, so `extra` always rides in a batch. Without a D1-owned store the write is refused whole (`atomic_unavailable`).
 // `requeue` resets `attempts` (and `streak`) to 0 on the entry and the backlog record, keeps `queuedAt` and records who, when and why; an id with a live check reservation refuses the whole action (`check_in_flight`); `dismiss` settles an entry as `owner_dismissed`
 // and removes a backlog record. `createMissing` (the report lane) gives an id found nowhere a backlog record on `requeue`.
 async function ownerAction(env,{action,lids,slugs={},createMissing=false,expectedVersion,by,why,at,extra=[]}){
  const results={};let stale=false,full=false,inFlight=[];
  try{
   await casJSON(env,DIARY_IDENTITY_KEY,{schemaVersion:1,films:{},backlog:{}},(raw,etag)=>{
    if((etag??null)!==(expectedVersion??null)){stale=true;return null;}
    // The audit of an owner action is bounded: who (100 chars), when, why (200). A backlog record keeps only who and when (the reason is kept on the entry), so the worst serialized document stays near 1 MB.
    const current=normDiary(raw),requeued={by:String(by).slice(0,100),at,why:String(why).slice(0,200)},requeuedLight={by:requeued.by,at};
    // An id with a LIVE check reservation has an effect in flight (a source check, an admission, a link): the action is refused whole, nothing is written, so it can never be reported as committed while that effect can still land.
    // The reservation expires by itself (a step that was cut off), and the owner retries then or after the step finishes.
    inFlight=lids.filter(lid=>{const reservation=current.films[lid]?.reservation;return reservation&&Date.parse(reservation.until)>Date.parse(at);});
    if(inFlight.length)return null;
    const films={...current.films},backlog={...current.backlog};full=false;
    for(const lid of lids){
     const entry=films[lid],record=backlog[lid];let done=null;
     if(entry){
      const {reservation:_dropped,...rest}=entry;
      if(action==='requeue'){
       const reason=LINK_REASONS_FACTS.has(entry.reason)||entry.reason==='claim_pending'?entry.reason:'owner_requeued';
       films[lid]={...rest,reason,class:'not_now',attempts:0,streak:0,queuedAt:entry.queuedAt||entry.lastAttemptAt||at,nextAttemptAt:at,requeued};done='requeued';
      }else{films[lid]={...rest,reason:'owner_dismissed',class:'settled',nextAttemptAt:null,lastAttemptAt:at,requeued:{...requeued,action:'dismiss'}};done='dismissed';}
     }
     if(record){
      if(action==='requeue'){backlog[lid]={...record,attempts:0,requeued:requeuedLight};done=done||'requeued';}
      else{delete backlog[lid];done=done||'dismissed';}
     }
     if(!done&&action==='requeue'&&createMissing){
      if(Object.keys(backlog).length>=DIARY_BACKLOG_CAP){full=true;results[lid]='backlog_full';continue;}
      backlog[lid]={...backlogRecord({slug:slugs[lid],queuedAt:at,attempts:0},at),requeued:requeuedLight};done='created';
     }
     results[lid]=done||'absent';
    }
    if(full)return null; // a full backlog refuses the whole request: nothing is written, the ledger rows stay as they are
    return {...current,schemaVersion:1,films,backlog,ownerActionAt:at};
   },{extra});
  }catch(error){
   // Nothing was written: the batch is atomic. Contention (the document moved, or a ledger row's token did not hold) is the owner's to re-read.
   if(error&&error.code==='write_contention')return {state:'stale_revision',results:{}};
   throw error;
  }
  if(stale)return {state:'stale_revision',results:{}};
  if(inFlight.length)return {state:'check_in_flight',results:{},ids:inFlight};
  if(full)return {state:'backlog_full',results};
  const after=await readDiaryIdentityVersioned(env);
  return {state:'applied',results,version:after.version,entries:Object.fromEntries(lids.map(lid=>[lid,after.doc.films[lid]??null])),backlog:Object.fromEntries(lids.map(lid=>[lid,after.doc.backlog[lid]??null]))};
 }
 const LINK_REASONS_FACTS=new Set(['linking','link_failed']);

 // ADR 0184: the canonical Letterboxd claim of the lids of a chunk whose Ratings link is durable AND COMMITTED (called after the chunk receipt) and whose movie id is the chunk's. Only verified entries are offered: an INFERRED link (ADR 0104) is a title/year match, not proof of the lid, so it is never offered, and the claim planner refuses a pair the import marked as inferred (`identity`, or its `inferredPairs` entry written before the alias) whichever flow offers it (since ADR 0192 no unlink can withdraw such a link; a mistaken one is repaired case by case). Never throws into the import. Inactive until the
 // claim module's activation line is turned on. A replay of a committed chunk offers it again: that is the recovery of an interrupted claim (the import is owner-driven, so a replay is its ordinary retry).
 async function ensureChunkClaims(env,items,films){
  if(typeof CanonicalLetterboxdClaim==='undefined')return;
  try{
   const ok=new Set((films||[]).filter(film=>film&&!film.conflict&&film.factKey).map(film=>film.lid));
   const pairs=(items||[]).filter(item=>item?.tmdb&&item.identity!=='inferred'&&ok.has(item.lid)).map(item=>({lid:item.lid,tmdb:String(item.tmdb)}));
   if(pairs.length)await CanonicalLetterboxdClaim.ensureLetterboxdClaims(env,{pairs});
  }catch{/* the claim is retried by the next ordinary run of the flow */}
 }
 // Commit: intent (with the projection's before-image) before any write, idempotent fact writes, receipt after read-back.
 async function commitBaselineChunk(env,body){
  const {origin,chunk,items}=validateBaselineRequest(body),hash=await itemsHash(items),sha=origin.archiveSha256;
  const stageC=typeof PersonalStageC!=='undefined'?await PersonalStageC.stageCMarker(env):{authority:'legacy'};
  if(stageC.authority==='unavailable')throw new FactsError('admission_unavailable','Stage C is not open');
  if(stageC.authority==='d1')return commitBaselineChunkRows(env,{origin,chunk,items,hash,sha});
  const {value:receipt}=await readJSON(env,importKey(sha,chunk,'receipt'));
  if(receipt){
   if(receipt.itemsHash!==hash)throw new FactsError('chunk_conflict','This chunk was committed with other items');
   await ensureChunkClaims(env,items,(receipt.entries||[]).map(entry=>({lid:entry.lid,factKey:entry.factKey||null,conflict:!!entry.conflict})));
   return {...receipt,replay:true};
  }
  const {value:view}=await readJSON(env,FACTS_KEYS.viewIndex);
  const before={};for(const item of items)for(const id of projectionIds({letterboxd:item.lid,tmdb:item.tmdb})){const entry=view?.[id]||{};before[id]=Object.fromEntries(Object.values(VIEW_FIELDS).filter(field=>Object.hasOwn(entry,field)).map(field=>[field,entry[field]]));}
  let intent=null;
  const opened=await casJSON(env,importKey(sha,chunk,'intent'),null,current=>{
   if(current){if(current.itemsHash!==hash)throw new FactsError('chunk_conflict','This chunk was opened with other items');intent=current;return null;}
   intent={schemaVersion:1,archiveSha256:sha,chunk,itemsHash:hash,origin,films:items.map(item=>item.lid),viewBefore:before,openedAt:new Date().toISOString()};return intent;
  });
  if(opened&&opened.refused===true)throw new FactsError('admission_not_settled','The chunk intent was refused');
  const storedIntent=intent||(await readJSON(env,importKey(sha,chunk,'intent'))).value;
  if(!storedIntent||storedIntent.itemsHash!==hash)throw new FactsError('admission_not_settled','The chunk intent was not stored');
  intent=storedIntent;
  const counts={},films=[],records=[];let conflicts=0;
  for(const item of items){
   const links={letterboxd:item.lid,tmdb:item.tmdb};
   // Once Stage A is open the Film comes from its claims (AIR-996); the frozen link index is neither read nor written.
   const stageOpen=typeof PersonalStageA!=='undefined'&&(await PersonalStageA.stageAMarker(env)).authority==='d1';
   let writeItem=item;
   if(stageOpen){
    const facts={...item.facts},effectiveOn={...(item.effectiveOn||{})};
    delete facts.watchlist;delete effectiveOn.watchlist;
    if(!Object.keys(facts).length)continue;
    writeItem={...item,facts,effectiveOn};
   }
   const target=stageOpen?await PersonalStageA.archiveTarget(env,links):null;
   const factKey=stageOpen?(target.state==='owned'?factKeyFor(links):null):await linkOrNote(env,links);
   if(!factKey){conflicts++;films.push({lid:item.lid,factKey:null,conflict:true});continue;}
   const observations=await exportObservations(stageOpen?target.filmId:factKey,writeItem,origin),floors=stageOpen?{}:await floorsFor(env,item.lid,factKey),result=await recordObservations(env,factKey,target?.links||links,observations,{floors,archive:true});
   tally(counts,result.outcomes);if(!result.relational)records.push(result.record);
   films.push({lid:item.lid,factKey:result.factKey,filmId:result.filmId||null,relational:result.relational===true,observations:observations.map(({fact,observation:o})=>({fact,observationId:o.observationId,observation:o})),outcomes:result.outcomes});
  }
  await projectRecords(env,records);
  // Read back: every fact this import made current is still current, or a greater observation replaced it.
  // After Stage A is open the authority is the relational fact row. The legacy fact document is not a fallback.
  for(const film of films.filter(film=>!film.conflict)){
   for(const {fact,outcome} of film.outcomes){
    if(outcome!=='new'&&outcome!=='replaces')continue;
    const mine=film.observations.find(item=>item.fact===fact);
    let current;
    if(film.relational){
     if(typeof PersonalStageA==='undefined'||!film.filmId)throw new FactsError('readback_failed','Fact '+fact+' has no relational readback');
     try{current=await PersonalStageA.readCommittedFact(env,film.filmId,fact);}
     catch(error){if(error&&error.code==='stage_a_unavailable')throw new FactsError('readback_failed','Stage A is not the open authority for '+fact);throw error;}
    }else{
     const {value:stored}=await readJSON(env,recordKey(film.factKey));
     current=stored?.[fact];
    }
    if(!current||current.observationId!==mine.observationId&&compareObservations(current,mine.observation)<=0)throw new FactsError('readback_failed','Fact '+fact+' is not current after commit');
   }
  }
  const entries=films.map(film=>film.conflict?film:{...film,observations:film.observations.map(({fact,observationId})=>({fact,observationId}))});
  const next={schemaVersion:1,archiveSha256:sha,chunk,itemsHash:hash,origin,committedAt:new Date().toISOString(),films:films.length,conflicts,outcomes:counts,entries,viewBefore:intent.viewBefore};
  const sealed=await casJSON(env,importKey(sha,chunk,'receipt'),null,current=>current?null:next);
  if(sealed&&sealed.refused===true)throw new FactsError('admission_not_settled','The operation history of an admission moved: the chunk stops before its receipt');
  // After the receipt: a claim is never written for a chunk whose commit could still fail.
  await ensureChunkClaims(env,items,films);
  return {...next,replay:false};
 }

 // After Stage C is open the chunk intent, per-item application and receipt are I5b rows. The live document CAS is not used.

 async function commitBaselineChunkRows(env,{origin,chunk,items,hash,sha}){
  if(typeof PersonalControl==='undefined'||typeof PersonalControl.openImportChunk!=='function')throw new FactsError('admission_unavailable','Stage C writers are not loaded');
  if(typeof PersonalStageA==='undefined'||(await PersonalStageA.stageAMarker(env)).authority!=='d1')throw new FactsError('admission_unavailable','Stage A is not the open fact authority');
  const manifest=await readJSON(env,'letterboxd/imports/documents-manifest.json');
  const manifestId=manifest.value&&typeof manifest.value.manifestId==='string'?manifest.value.manifestId:null;
  if(!manifestId)throw new FactsError('admission_unavailable','The Stage C documents manifest is absent');
  let opened;
  try{
   opened=await PersonalControl.openImportChunk(env,{archiveSha:sha,chunk,originGeneratedAt:origin.generatedAt,originGeneratedSource:origin.generatedAtSource,items});
  }catch(error){
   if(error&&error.code==='chunk_conflict')throw new FactsError('chunk_conflict','This chunk was opened with other items');
   throw error;
  }
  if(opened.outcome==='sealed'){
   const stored=await PersonalControl.readImportChunk(env,sha,chunk);
   const receipt=await receiptView(env,sha,chunk,stored,hash);
   await ensureChunkClaims(env,items,(receipt.entries||[]).map(entry=>({lid:entry.lid,factKey:entry.factKey||null,conflict:!!entry.conflict})));
   return {...receipt,replay:true};
  }
  const stored=await PersonalControl.readImportChunk(env,sha,chunk);
  const byLid=new Map((stored.items||[]).map(row=>[row.lid,row]));
  const counts={},films=[],records=[];let conflicts=0;
  for(const item of items){
   const row=byLid.get(item.lid);
   if(row&&row.state!=='planned'){
    if(row.state==='conflict'){conflicts++;films.push({lid:item.lid,factKey:null,conflict:true});}
    else films.push({lid:item.lid,factKey:item.tmdb!=null?'tmdb-'+item.tmdb:'lb-'+item.lid,filmId:row.film_id||null,relational:true,conflict:false});
    continue;
   }
   const links={letterboxd:item.lid,tmdb:item.tmdb};
   const facts={...item.facts},effectiveOn={...(item.effectiveOn||{})};
   delete facts.watchlist;delete effectiveOn.watchlist;
   if(!Object.keys(facts).length){
    const recorded=await PersonalControl.recordChunkItemApplication(env,{archiveSha:sha,chunk,lid:item.lid,state:'applied',outcome:'not_applied',facts:[]});
    if(recorded.outcome!=='recorded'&&recorded.outcome!=='already_applied')throw new FactsError('admission_not_settled','The watchlist-only item was not recorded');
    continue;
   }
   const target=await PersonalStageA.archiveTarget(env,links),factKey=factKeyFor(links),filmId=target.filmId||null;
   if(!filmId){
    const recorded=await PersonalControl.recordChunkItemApplication(env,{archiveSha:sha,chunk,lid:item.lid,state:'conflict',outcome:'alias_conflict',facts:[]});
    if(recorded.outcome!=='recorded'&&recorded.outcome!=='already_conflict')throw new FactsError('admission_not_settled','The conflict item was not recorded');
    conflicts++;films.push({lid:item.lid,factKey:null,conflict:true});continue;
   }
   const observations=[];
   for(const fact of ['rating','watched'])if(fact in facts)observations.push({fact,observation:await observation({factKey:filmId,fact,value:facts[fact],observedAt:origin.generatedAt,source:'letterboxd_export',sourceRef:origin.archiveSha256,effectiveOn:effectiveOn[fact]??null})});
   const result=await recordObservations(env,factKey,target.links,observations,{archive:true});
   tally(counts,result.outcomes);if(!result.relational)records.push(result.record);
   const appliedFacts=result.outcomes.filter(entry=>entry.fact==='rating'||entry.fact==='watched').map(entry=>({kind:entry.fact,observationId:observations.find(item=>item.fact===entry.fact).observation.observationId,outcome:entry.outcome}));
   const recorded=await PersonalControl.recordChunkItemApplication(env,{archiveSha:sha,chunk,lid:item.lid,state:'applied',filmId:result.filmId||filmId,facts:appliedFacts});
   if(recorded.outcome!=='recorded'&&recorded.outcome!=='already_applied')throw new FactsError('admission_not_settled','The chunk item was not recorded: '+(recorded.reason||recorded.outcome));
   films.push({lid:item.lid,factKey:result.factKey,filmId:result.filmId||filmId,relational:result.relational===true,observations:observations.map(({fact,observation:o})=>({fact,observationId:o.observationId,observation:o})),outcomes:result.outcomes});
  }
  await projectRecords(env,records);
  for(const film of films.filter(film=>!film.conflict&&film.outcomes)){
   for(const {fact,outcome} of film.outcomes){
    if(outcome!=='new'&&outcome!=='replaces')continue;
    const mine=film.observations.find(item=>item.fact===fact);
    if(typeof PersonalStageA==='undefined'||!film.filmId)throw new FactsError('readback_failed','Fact '+fact+' has no relational readback');
    let current;
    try{current=await PersonalStageA.readCommittedFact(env,film.filmId,fact);}
    catch(error){if(error&&error.code==='stage_a_unavailable')throw new FactsError('readback_failed','Stage A is not the open authority for '+fact);throw error;}
    if(!current||current.observationId!==mine.observationId&&compareObservations(current,mine.observation)<=0)throw new FactsError('readback_failed','Fact '+fact+' is not current after commit');
   }
  }
  let sealed;
  try{sealed=await PersonalControl.sealImportChunk(env,{archiveSha:sha,chunk,manifestId});}
  catch(error){
   if(error&&error.code==='chunk_conflict')throw new FactsError('chunk_conflict','This chunk was committed with other items');
   throw error;
  }
  if(sealed.outcome==='refused')throw new FactsError('admission_not_settled','The chunk receipt was refused: '+(sealed.reason||'refused'));
  if(sealed.outcome!=='sealed'&&sealed.outcome!=='already')throw new FactsError('admission_not_settled','The chunk receipt was not stored');
  const receipt=await receiptView(env,sha,chunk,await PersonalControl.readImportChunk(env,sha,chunk),hash,{origin,counts,films,conflicts});
  await ensureChunkClaims(env,items,films);
  return {...receipt,replay:sealed.outcome==='already'};
 }
 async function receiptView(env,sha,chunk,stored,hash,extra={}){
  const receipt=stored.receipt;
  if(!receipt)throw new FactsError('admission_not_settled','The chunk receipt is absent');
  if(receipt.items_hash!==hash)throw new FactsError('chunk_conflict','This chunk was committed with other items');
  const liveHash=hash;
  const entries=(stored.items||[]).map(item=>({lid:item.lid,conflict:item.state==='conflict',filmId:item.film_id||null,factKey:item.tmdb?'tmdb-'+item.tmdb:'lb-'+item.lid}));
  return {schemaVersion:1,archiveSha256:sha,chunk,itemsHash:liveHash,origin:extra.origin||{generatedAt:stored.intent?.origin_generated_at,generatedAtSource:stored.intent?.origin_generated_source,archiveSha256:sha},committedAt:receipt.committed_at,films:Number(receipt.item_count),conflicts:Number(receipt.conflict_count),outcomes:extra.counts||{},entries,viewBefore:null,replay:false};
 }

 return {stageAIsOpen,linkAttachedPair,completeAttachedLink,validValue,FACTS_KEYS,DIARY_IDENTITY_KEY,reservationGuard,DIARY_IDENTITY_CAP,DIARY_BACKLOG_CAP,readDiaryIdentityVersioned,readDiaryBacklog,ownerAction,reprojectDiaryFilm,diaryLinks,tmdbForLids,bridgeDiaryFilm,admitDiaryFilm,readAdmissionReceipts,readDiaryIdentity,updateDiaryIdentity,applyDiaryEvidence,attributeDiaryObservations,planDiaryChanges,confirmDiaryEffects,validateBaselineRequest,previewBaselineChunk,plannedKey,commitBaselineChunk,SOURCE_RANK,FACT_NAMES,recordKey,FactsError,factKeyFor,aliasesOf,projectionIds,emptyRecord,observation,compareObservations,applyObservation,overlay,mergeRatingHistories,summaryObservations,linkFilm,resolveAlias,confirmedFilmRating,recordObservations,projectRecords,applyFilmsListScan,applyWatchlistScan,recordFilmFacts,knownMovieIds,linkTmdbOnly,linksObservation,linkLidOnly,recordOwnerWatchedMark};
})();
