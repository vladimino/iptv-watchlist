// AIR-1070 / ADR 0291 (Accepted), stage 1: the one level-triggered reconciling step of the Notification Center. It keeps one `film_show_episode` row per canonical Film and appends the reasons
// `anticipated`, `find` and (stage 2, AIR-1135) `person` to one notification per (Film, episode). No API, no UI.
// AIR-1275 / ADR 0322 section 7: `rare` (a Watchlist Film) and `rare_find` (outside it, unwatched, above the exceptional-find thresholds), only after the owner's activation of the rarity projection.
// `person` exists only while the table `person_subscription` (migration 0105) does; `reconcilePersonNotifications` is the same step for one Person, run after a subscribe.
//
// Input is `readGuideWindow`; an `unavailable` answer writes nothing.
// Everything it reads is an owning domain (published EPG, film_redirect, film_external_id, anticipation, Person subscriptions and credits, Personal, Watchlist, Predictions); it writes only its own tables of migration 0099.
// No foreign key to `film`: merges are resolved through `film_redirect` here (episode rows of one survivor are combined, notifications are looked up across the retired ids).
import {notRemoved,removalAware} from './film-removal-sql.js';
import {database,many,one,PERSON_NAME_FACTS_SQL,PERSON_ORIGINAL_SQL,personNameTablePresent,readPersonNameRows} from './film-person-authority.js';
import {personSubscriptionsPresent,readSubscribedPersons} from './person-subscriptions.js';
import {readPersonGate} from './canonical-person-reader.js';
import {canonicalCreditName} from './domain/canonical-person-read-model.js';
import {declaredLanguage} from './localization-resolution.js';
import {readOwnerSettings} from './owner-settings.js';
import {readGuideWindow} from './availability-reader.js';
import {anticipationPresent,listAnticipated} from './film-anticipation.js';
import {readFactAuthorities,watchedFilmSql} from './person-film-facts.js';
import {createPredictionReadFacade,DORMANT_ROUTE,MAX_FILMS_PER_CALL} from './film-prediction-read-facade.js';
import {madridDayKey} from './domain/orchestration-policy.js';
import {RARITY_MARKED_SQL,RARITY_REDIRECT_HOPS,addDays,coveredRarityDays,parseDays,rarityActivatedAt,readRarityReliability} from './airing-rarity.js';

export const NOTIFICATION_PAUSE_MS=48*3600000;   // ADR 0291 section 5, provisional
export const NOTIFICATION_GAP_DAYS=14;            // ADR 0291 section 3: covered Madrid days without a known show
export const NOTIFICATION_ANTICIPATED_GAP_DAYS=3; // amendment 4 (AIR-1153): the same count for a Film with an active «Особо жду» subscription
export const NOTIFICATION_FIND_RATING=4.5;
export const NOTIFICATION_FIND_HIGH_RATING=4.0;
// Amendment 5: the four numbers above are the defaults; the owner's stored value wins. An unreadable store fails the pass, so no reason is written on a guess.
const RULE_KEYS={findRating:'find.rating',findHighRating:'find.high_rating',gapDays:'reminder.gap_days',anticipatedGapDays:'reminder.anticipated_gap_days'};
export const NOTIFICATION_RULE_DEFAULTS=Object.freeze({findRating:NOTIFICATION_FIND_RATING,findHighRating:NOTIFICATION_FIND_HIGH_RATING,gapDays:NOTIFICATION_GAP_DAYS,anticipatedGapDays:NOTIFICATION_ANTICIPATED_GAP_DAYS});
export async function notificationRules(env){
 const {rows}=await readOwnerSettings(env);
 return Object.fromEntries(Object.entries(NOTIFICATION_RULE_DEFAULTS).map(([name,fallback])=>[name,rows[RULE_KEYS[name]]?.value??fallback]));
}
const COVERED_BEFORE_MS=72*3600000;
// A generation can cover days up to 7 days after it was published: older ones cannot reach a gap that starts after the last known show.
const GENERATION_REACH_MS=9*24*3600000;
export const NOTIFICATION_REDIRECT_HOPS=8;   // the identity contract's redirect depth bound (a test pins the two)
const BULK_ROWS=2000;       // Films per bound JSON parameter: an engineering batch size, never a limit
const BATCH_STATEMENTS=90;    // statements per D1 batch of the Films that get a reason
const NOTE_GUARDS=10;     // reasons per notification insert: at most 6 binds each
const SUBJECT='';             // `anticipated`, `find`, `rare` and `rare_find` have no subject; `person` has the Person id
const RARE_KINDS=Object.freeze(['rare','rare_find']); // one class: an episode gets at most one of them

const STATE_SQL='SELECT baseline_at,last_success_at FROM notification_pass WHERE id=1';
const SETTINGS_SQL='SELECT kind,enabled,enabled_at FROM notification_setting';
const GENERATION_SQL='SELECT published_at,created_at FROM published_epg_generation WHERE programme_run_id=?';
// The retired ids behind each Film (itself excluded), by the existing film_redirect_by_target index.
const FAMILY_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.from_id,f.depth+1 FROM f CROSS JOIN film_redirect r ON r.to_film_id=f.id WHERE f.depth<'+NOTIFICATION_REDIRECT_HOPS+') SELECT root,id FROM f WHERE depth>0';
const EPISODE_SQL='SELECT film_id,episode_at,silent,last_show_start_ms,merged_episode_ats FROM film_show_episode WHERE film_id IN (SELECT value FROM json_each(?))';
const claim=(scheme,column)=>'(s.'+column+' IS NULL OR EXISTS (SELECT 1 FROM film_external_id e WHERE e.film_id=p.root AND e.scheme=\''+scheme+'\' AND e.value=s.'+column+' AND e.trusted=1 AND e.conflicting=0))';
// The latest ACCEPTED stored show of each Film (or of a Film merged into it) before the given start. A stale attachment (a source reference the Film does not hold) does not count.
// ADR 0314: stored history is the show rows AND the airing history, because old generations lose their show rows.
const historyOf=table=>'SELECT p.root AS root,s.start_ms AS start FROM p CROSS JOIN '+table+' s ON s.canonical_film_id=p.id AND s.canonical_film_id IS NOT NULL '
 +'WHERE s.start_ms<p.before AND '+claim('letterboxd','source_lid')+' AND '+claim('tmdb','source_tmdb');
const HISTORY_SQL="WITH p(root,id,before) AS (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]') FROM json_each(?)) "
 +'SELECT root,MAX(start) AS start FROM ('+historyOf('published_epg_show')+' UNION ALL '+historyOf('airing_history')+') GROUP BY root';
// ADR 0314: a generation without documents is pruned; its publication time stands in for its latest show start. A kept generation without show rows still covers nothing.
const COVERAGE_SQL="SELECT COALESCE(g.published_at,g.created_at) AS at,CASE WHEN EXISTS (SELECT 1 FROM published_epg_document d WHERE d.programme_run_id=g.programme_run_id) "
 +"THEN (SELECT MAX(start_ms) FROM published_epg_show INDEXED BY published_epg_show_by_generation WHERE programme_run_id=g.programme_run_id) "
 +"ELSE CAST(ROUND((julianday(COALESCE(g.published_at,g.created_at))-2440587.5)*86400000) AS INTEGER) END AS maxStart "
 +"FROM published_epg_generation g WHERE g.phase='published' AND g.discovery_replayed_at IS NOT NULL AND COALESCE(g.published_at,g.created_at)>=?";
const FIND_DONE_SQL="SELECT DISTINCT n.film_id AS film_id FROM notification n JOIN notification_reason r ON r.notification_id=n.id AND r.kind='find' WHERE n.film_id IN (SELECT value FROM json_each(?))";
const NOTES_SQL='SELECT n.id,n.film_id,n.episode_at,(SELECT json_group_array(json_array(r.kind,r.subject_id)) FROM notification_reason r WHERE r.notification_id=n.id) AS reasons FROM notification n WHERE n.film_id IN (SELECT value FROM json_each(?))';
// ADR 0311: a removed Film gets no new «find» or Person reason; like a watched one, it is left out here.
const VIEWED_SQL='SELECT j.value AS film_id FROM json_each(?) j WHERE '+watchedFilmSql('j.value')+' OR EXISTS (SELECT 1 FROM personal_viewing v WHERE v.film_id=j.value) OR NOT ('+notRemoved('j.value')+')';
const LISTED_SQL='SELECT film_id FROM watchlist_film WHERE film_id IN (SELECT value FROM json_each(?))';
// The rarity snapshot of exactly the decided episode, when it says `rare` (ADR 0322 sections 4 and 7). A stale row, a retired id not yet folded in and a removed Film give nothing.
// Binds: [[filmId, episodeAt], ...].
const SNAPSHOT_SQL="SELECT x.film_id AS film_id,x.held_from_day AS from_day,x.held_previous_day AS previous_day FROM json_each(?) j CROSS JOIN film_airing_rarity x ON x.film_id=json_extract(j.value,'$[0]') "
 +"WHERE x.stale=0 AND x.held_state='rare' AND x.held_from_day IS NOT NULL AND x.held_episode_at=json_extract(j.value,'$[1]') AND "+notRemoved('x.film_id')
 +' AND NOT EXISTS (WITH RECURSIVE f(id,n) AS (SELECT r.from_id,1 FROM film_redirect r WHERE r.to_film_id=x.film_id UNION ALL SELECT r.from_id,f.n+1 FROM f CROSS JOIN film_redirect r ON r.to_film_id=f.id WHERE f.n<'+RARITY_REDIRECT_HOPS+') SELECT 1 FROM f CROSS JOIN film_airing_rarity o ON o.film_id=f.id)';
const RARITY_STATE_SQL='SELECT strict_from_day,early_covered_days,history_since FROM film_airing_rarity_state WHERE id=1';
// The subscribed Persons' credits, by the index film_person_credit_record_by_person: it reads their credit rows only, never the programme's Films.
const CREDITS_SQL="SELECT DISTINCT c.person_id AS person_id,c.film_id AS film_id,c.role AS role FROM json_each(?) j CROSS JOIN film_person_credit_record c ON c.person_id=j.value AND c.role IN ('actor','director')";
const NAMES_SQL='SELECT j.value AS person_id,NULL AS name,'+PERSON_NAME_FACTS_SQL('j.value')+' AS name_facts,'+PERSON_ORIGINAL_SQL('j.value')+' AS original FROM json_each(?) j';
const SURVIVOR_SQL='WITH RECURSIVE f(root,id,depth) AS (SELECT value,value,0 FROM json_each(?) UNION ALL SELECT f.root,r.to_film_id,f.depth+1 FROM f CROSS JOIN film_redirect r ON r.from_id=f.id WHERE f.depth<'+NOTIFICATION_REDIRECT_HOPS+') SELECT root,id FROM f ORDER BY depth';
const PREDICTION_AUTHORITY_SQL='SELECT mode FROM prediction_domain_authority WHERE id=1';
// The legacy Predictions authority: pointers are keyed by storage ids, the Film's own trusted claims. With two pointers the latest wins.
const LEGACY_PREDICTION_SQL="SELECT e.film_id AS film_id,p.predicted_rating AS rating,json_extract(p.display_json,'$.confidence') AS confidence,p.updated_at AS updatedAt "
 +"FROM film_external_id e CROSS JOIN prediction_pointer p ON p.film_id=CASE e.scheme WHEN 'tmdb' THEN 'tmdb_'||e.value ELSE e.value END "
 +"WHERE e.film_id IN (SELECT value FROM json_each(?)) AND e.scheme IN ('letterboxd','tmdb') AND e.trusted=1 AND e.conflicting=0";

const iso=ms=>new Date(ms).toISOString();
const list=ids=>JSON.stringify(ids);
const chunks=(items,size)=>Array.from({length:Math.ceil(items.length/size)},(_,at)=>items.slice(at*size,at*size+size));
async function manyFor(db,sql,items){
 const out=[];
 for(const part of chunks(items,BULK_ROWS))out.push(...await many(db,sql,[list(part)]));
 return out;
}

// Covered Madrid days: every day from the day of (published_at - 72 h) to the day of the latest show start of a published and replayed generation.
const nextDay=key=>new Date(Date.parse(key+'T12:00:00Z')+24*3600000).toISOString().slice(0,10);
export function coveredDays(generations){
 const days=new Set();
 for(const {at,maxStart} of generations){
  const from=Date.parse(at);
  if(!Number.isFinite(from)||maxStart==null)continue;
  const last=madridDayKey(Number(maxStart));
  for(let day=madridDayKey(from-COVERED_BEFORE_MS);day<=last;day=nextDay(day))days.add(day);
 }
 return days;
}
export function coveredBetween(days,fromMs,toMs){
 const from=madridDayKey(fromMs),to=madridDayKey(toMs);
 let count=0;
 for(const day of days)if(day>from&&day<to)count++;
 return count;
}

const parseAts=value=>{if(!value)return [];try{const parsed=JSON.parse(value);return Array.isArray(parsed)?parsed.map(String):[];}catch{return [];}};
// ADR 0291 section 7: the episode rows of one surviving Film become one. The maximum start wins with its episode_at and silent (a tie: silent, then the earlier time).
export function combineEpisodes(rows){
 const [head,...rest]=[...rows].sort((a,b)=>b.last-a.last||b.silent-a.silent||(a.episodeAt<b.episodeAt?-1:a.episodeAt>b.episodeAt?1:0));
 const merged=new Set([...head.merged,...rest.flatMap(row=>[row.episodeAt,...row.merged])]);
 merged.delete(head.episodeAt);
 return {episodeAt:head.episodeAt,silent:head.silent,last:head.last,merged:[...merged].sort()};
}

// The Predictions answer by canonical film id through the authority-routed facade. This module does not choose the authority: `readRoute` is the caller's seam.
async function predictionsOf(env,filmIds,{readRoute=DORMANT_ROUTE,repository=null}={}){
 const db=database(env);
 const legacy={async current(ids){
  if((await one(db,PREDICTION_AUTHORITY_SQL))?.mode!=='d1')return Object.fromEntries(ids.map(id=>[id,{state:'unknown',reason:'prediction_domain_not_authoritative'}]));
  const best=new Map();
  for(const row of await many(db,LEGACY_PREDICTION_SQL,[list(ids)])){const held=best.get(row.film_id);if(!held||row.updatedAt>held.updatedAt)best.set(row.film_id,row);}
  return Object.fromEntries(ids.map(id=>{const row=best.get(id);return [id,row?{state:'present',predictedRating:row.rating,confidence:row.confidence}:{state:'absent'}];}));
 }};
 const facade=createPredictionReadFacade({repository,legacy,readRoute});
 const out={};
 for(const part of chunks(filmIds,Math.min(BULK_ROWS,MAX_FILMS_PER_CALL)))Object.assign(out,(await facade.current(part)).films);
 return out;
}
const isFind=(answer,rules)=>answer?.state==='present'&&(answer.predictedRating>=rules.findRating||(answer.predictedRating>=rules.findHighRating&&answer.confidence==='high'));

// The current Russian-first display name of each surviving Person id, null when the record has none. The feed routes use the same reader.
export async function notificationPersonNames(db,personIds){
 const rows=await personNameTablePresent(db)?await readPersonNameRows((sql,params)=>many(db,sql,params),personIds):await manyFor(db,NAMES_SQL,personIds);
 return new Map(rows.map(row=>[row.person_id,canonicalCreditName(row,declaredLanguage).name??null]));
}

// The credits of the given Persons (surviving id -> {family}). Throws when the Person authority cannot be read: the credit table is authoritative only in `canonical` mode.
async function creditsOf(env,persons){
 if((await readPersonGate(env)).authority.mode!=='canonical')throw new Error('person_authority_unavailable');
 const personOf=new Map([...persons].flatMap(([personId,person])=>person.family.map(id=>[id,personId])));
 return (await manyFor(database(env),CREDITS_SQL,[...personOf.keys()])).map(row=>({personId:personOf.get(row.person_id),filmId:row.film_id,role:row.role}));
}

// ADR 0291 sections 3 and 4: `person` needs neither a non-silent episode nor a time after enabling: it is true while the Film has a known show, is unwatched, is not in the Watchlist (AIR-1149) and credits a subscribed Person.
async function personReasons(env,{films,persons,add}){
 const db=database(env);
 const rootOf=new Map([...films].flatMap(([filmId,film])=>film.family.map(id=>[id,filmId])));
 const found=new Map();
 for(const {personId,filmId,role} of await creditsOf(env,persons)){
  const root=rootOf.get(filmId);
  if(root===undefined)continue;
  const of=found.get(root)??found.set(root,new Map()).get(root);
  (of.get(personId)??of.set(personId,new Set()).get(personId)).add(role);
 }
 if(!found.size)return;
 const authorities=await readFactAuthorities(env);
 if(!authorities.personal.ok||!authorities.watchlist.ok)throw new Error('facts_unavailable');
 const ids=[...found.keys()].flatMap(id=>films.get(id).family);
 const viewed=new Set((await removalAware(sql=>manyFor(db,sql(VIEWED_SQL),ids))).map(row=>row.film_id));
 const listed=new Set((await manyFor(db,LISTED_SQL,ids)).map(row=>row.film_id));
 const open=[...found].filter(([filmId])=>!films.get(filmId).family.some(id=>viewed.has(id)||listed.has(id)));
 const names=await notificationPersonNames(db,[...new Set(open.flatMap(([,of])=>[...of.keys()]))]);
 for(const [filmId,of] of open)for(const [personId,roles] of of){
  add(filmId,'person',{personId,name:names.get(personId)??null,roles:[...roles].sort()},personId,persons.get(personId).family);
 }
}

// The active «Особо жду» subscriptions by surviving or retired Film id: empty while the table is absent, null when they cannot be read.
async function activeSubscriptions(env){
 try{
  if(!(await anticipationPresent(env)))return new Map();
  return new Map((await listAnticipated(env)).map(item=>[item.filmId,item.subscribedAt]));
 }catch{return null;}
}

// ADR 0322 section 7: the Films whose decided episode is a first known airing or a return after `gapDays` covered days. The days counted are the rarity coverage, not the episode coverage above.
async function rareEpisodes(env,{films,candidates,gapDays,nowMs}){
 const db=database(env);
 if(!(await readRarityReliability(db,{nowMs})).reliable)throw new Error('rarity_unreliable');
 const rows=await removalAware(sql=>manyFor(db,sql(SNAPSHOT_SQL),candidates.map(id=>[id,films.get(id).episodeAt])));
 const out=new Map();
 if(!rows.length)return out;
 const state=await one(db,RARITY_STATE_SQL),generations=await many(db,RARITY_MARKED_SQL,['']),earlyDays=parseDays(state.early_covered_days);
 for(const row of rows){
  const previousDay=row.previous_day??null;
  const coveredGap=previousDay===null?null:coveredRarityDays({generations,strictFromDay:state.strict_from_day,earlyDays,historySince:state.history_since,from:addDays(previousDay,1),to:addDays(row.from_day,-1)}).size;
  if(previousDay!==null&&coveredGap<gapDays)continue;
  out.set(row.film_id,{startDay:row.from_day,previousDay,coveredDays:coveredGap});
 }
 return out;
}

// `rare` and `rare_find`. What cannot be read skips its kind for this pass.
async function rareReasons(env,{rules,films,open,openFind,predictions,nowMs,add,skipped}){
 const db=database(env);
 let episodes,authorities,listed;
 try{
  const candidates=[...new Set([...open,...openFind].map(([filmId])=>filmId))];
  episodes=await rareEpisodes(env,{films,candidates,gapDays:rules.gapDays,nowMs});
  if(!episodes.size)return;
  authorities=await readFactAuthorities(env);
  if(!authorities.watchlist.ok)throw new Error('facts_unavailable');
  listed=new Set((await manyFor(db,LISTED_SQL,[...episodes.keys()].flatMap(id=>films.get(id).family))).map(row=>row.film_id));
 }catch{if(open.length)skipped.push('rare');if(openFind.length)skipped.push('rare_find');return;}
 const inList=filmId=>films.get(filmId).family.some(id=>listed.has(id));
 // Watched Films included: a rewatch.
 for(const [filmId] of open)if(episodes.has(filmId)&&inList(filmId))add(filmId,'rare',episodes.get(filmId));
 let outside=openFind.map(([filmId])=>filmId).filter(filmId=>episodes.has(filmId)&&!inList(filmId));
 if(!outside.length)return;
 try{
  if(!authorities.personal.ok)throw new Error('facts_unavailable');
  const answers=await predictionsOf(env,outside,predictions);
  if(outside.every(id=>answers[id]?.state==='unknown'))throw new Error('predictions_unavailable');
  outside=outside.filter(id=>isFind(answers[id],rules));
  if(!outside.length)return;
  const viewed=new Set((await removalAware(sql=>manyFor(db,sql(VIEWED_SQL),outside.flatMap(id=>films.get(id).family)))).map(row=>row.film_id));
  for(const filmId of outside){
   if(films.get(filmId).family.some(id=>viewed.has(id)))continue;
   add(filmId,'rare_find',{...episodes.get(filmId),predictedRating:answers[filmId].predictedRating,confidence:answers[filmId].confidence});
  }
 }catch{skipped.push('rare_find');}
}

// The reasons true now. `persons` is the subscribed Persons of this run, or null while `person` does not apply. An authority that cannot be read skips its kind for this pass.
async function reasonsOf(env,{rules,films,enabledAfter,predictions,persons,subscriptions,nowMs}){
 const db=database(env),reasons=new Map(),skipped=[];
 const add=(filmId,kind,details,subject=SUBJECT,subjects=[SUBJECT])=>{if(!reasons.has(filmId))reasons.set(filmId,[]);reasons.get(filmId).push({kind,subject,subjects,details:{...details,firstShow:films.get(filmId).firstShow}});};
 const eligible=kind=>{const after=enabledAfter.get(kind)??null;return after===null?[]:[...films].filter(([,film])=>!film.silent&&film.episodeAt>after);};

 const anticipated=eligible('anticipated');
 if(anticipated.length){
  if(!subscriptions)skipped.push('anticipated');
  else for(const [filmId,film] of anticipated){
   const subscribedAt=subscriptions.get(filmId);
   if(subscribedAt!==undefined&&Date.parse(film.episodeAt)>Date.parse(subscribedAt))add(filmId,'anticipated',{subscribedAt});
  }
 }

 const open=eligible('find');
 if(open.length){
  try{
   const done=new Set((await manyFor(db,FIND_DONE_SQL,open.flatMap(([,film])=>film.family))).map(row=>row.film_id));
   let candidates=open.filter(([,film])=>!film.family.some(id=>done.has(id))).map(([filmId])=>filmId);
   const authorities=await readFactAuthorities(env);
   if(!authorities.personal.ok||!authorities.watchlist.ok)throw new Error('facts_unavailable');
   const answers=await predictionsOf(env,candidates,predictions);
   if(candidates.length&&candidates.every(id=>answers[id]?.state==='unknown'))throw new Error('predictions_unavailable');
   candidates=candidates.filter(id=>isFind(answers[id],rules));
   if(candidates.length){
    const ids=candidates.flatMap(id=>films.get(id).family);
    const viewed=new Set((await removalAware(sql=>manyFor(db,sql(VIEWED_SQL),ids))).map(row=>row.film_id));
    const listed=new Set((await manyFor(db,LISTED_SQL,ids)).map(row=>row.film_id));
    for(const filmId of candidates){
     if(films.get(filmId).family.some(id=>viewed.has(id)||listed.has(id)))continue;
     add(filmId,'find',{predictedRating:answers[filmId].predictedRating,confidence:answers[filmId].confidence});
    }
   }
  }catch{skipped.push('find');}
 }
 const rare=eligible('rare'),rareFind=eligible('rare_find');
 if(rare.length||rareFind.length)await rareReasons(env,{rules,films,open:rare,openFind:rareFind,predictions,nowMs,add,skipped});
 if(persons?.size){
  try{await personReasons(env,{films,persons,add});}
  catch{skipped.push('person');}
 }
 return {reasons,skipped};
}

// ---- writes ----
// Every notification statement is conditioned on the episode still being the one the pass decided on (compare-and-set) and on the reason not existing anywhere in the Film family,
// so a repeat or an overlapping pass adds nothing. `find` is once per Film ever; `anticipated` once per episode (with the values a merge kept); `person` once per Film ever (the Persons of that one episode are all listed).
// `person` applies to a silent episode too, so its compare-and-set does not require a non-silent one.
const casOf=(filmId,film,kind)=>({sql:'EXISTS (SELECT 1 FROM film_show_episode WHERE film_id=? AND episode_at=?'+(kind==='person'?'':' AND silent=0')+')',params:[filmId,film.episodeAt]});
// The kinds that exclude a reason: `rare` and `rare_find` are one class.
const classOf=kind=>RARE_KINDS.includes(kind)?RARE_KINDS:[kind];
const HELD_SQL='SELECT 1 FROM notification x JOIN notification_reason r ON r.notification_id=x.id WHERE x.film_id IN (SELECT value FROM json_each(?)) AND r.kind IN (SELECT value FROM json_each(?))';
const SUBJECT_SQL='r.subject_id IN (SELECT value FROM json_each(?))',EPISODE_IN_SQL='x.episode_at IN (SELECT value FROM json_each(?))';
// `person` is once per Film (ADR 0291 amendment 9): a notification of an earlier episode with any Person stops it; inside the current episode each Person is added once.
const absent=(film,reason)=>{
 const family=[list(film.family),list(classOf(reason.kind))],subjects=list(reason.subjects),ats=list([film.episodeAt,...film.merged]);
 if(reason.kind==='find')return {sql:'NOT EXISTS ('+HELD_SQL+' AND '+SUBJECT_SQL+')',params:[...family,subjects]};
 if(reason.kind==='person')return {sql:'NOT EXISTS ('+HELD_SQL+' AND (NOT '+EPISODE_IN_SQL+' OR '+SUBJECT_SQL+'))',params:[...family,ats,subjects]};
 return {sql:'NOT EXISTS ('+HELD_SQL+' AND '+SUBJECT_SQL+' AND '+EPISODE_IN_SQL+')',params:[...family,subjects,ats]};
};
function reasonStatements(filmId,film,reasons,notes,now){
 const ats=[film.episodeAt,...film.merged];
 const family=notes.filter(note=>film.family.includes(note.film_id));
 const own=family.filter(note=>ats.includes(note.episode_at));
 const earlier=family.some(note=>!ats.includes(note.episode_at)&&note.reasons.some(([kind])=>kind==='person'));
 const fresh=reasons.filter(reason=>!(reason.kind==='person'&&earlier)&&!(reason.kind==='find'?family:own).some(note=>note.reasons.some(([kind,subject])=>classOf(reason.kind).includes(kind)&&reason.subjects.includes(subject))));
 if(!fresh.length)return [];
 const target=own.sort((a,b)=>(b.film_id===filmId&&b.episode_at===film.episodeAt)-(a.film_id===filmId&&a.episode_at===film.episodeAt)||a.id-b.id)[0];
 const statements=[];
 if(!target){
  const guards=fresh.map(reason=>{const cas=casOf(filmId,film,reason.kind),none=absent(film,reason);return {sql:'('+cas.sql+' AND '+none.sql+')',params:[...cas.params,...none.params]};});
  // One statement per few reasons, so many subscribed Persons of one Film stay under the D1 bound-parameter limit; the unique key makes the second one a no-op.
  for(const part of chunks(guards,NOTE_GUARDS))statements.push(['INSERT OR IGNORE INTO notification (film_id,episode_at,created_at) SELECT ?,?,? WHERE '+part.map(guard=>guard.sql).join(' OR '),
   [filmId,film.episodeAt,now,...part.flatMap(guard=>guard.params)]]);
 }
 for(const reason of fresh){
  const cas=casOf(filmId,film,reason.kind),none=absent(film,reason);
  statements.push(['INSERT OR IGNORE INTO notification_reason (notification_id,kind,subject_id,added_at,details_json) SELECT n.id,?,?,?,? FROM notification n WHERE '
   +(target?'n.id=?':'n.film_id=? AND n.episode_at=?')+' AND '+cas.sql+' AND '+none.sql,
   [reason.kind,reason.subject,now,JSON.stringify(reason.details),...(target?[target.id]:[filmId,film.episodeAt]),...cas.params,...none.params]]);
 }
 return statements;
}

const mergedValue=merged=>merged.length?JSON.stringify(merged):null;
const INSERT_SQL="INSERT INTO film_show_episode (film_id,episode_at,silent,last_show_start_ms,merged_episode_ats) SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]'),json_extract(value,'$[4]') FROM json_each(?) WHERE true ON CONFLICT(film_id) DO NOTHING";
// The compare-and-set of an existing row: it changes only while it still holds the episode the pass read; last_show_start_ms never moves back.
const UPDATE_SQL="UPDATE film_show_episode SET episode_at=json_extract(v.value,'$[1]'),silent=json_extract(v.value,'$[2]'),last_show_start_ms=MAX(last_show_start_ms,json_extract(v.value,'$[3]')),merged_episode_ats=json_extract(v.value,'$[4]') "
 +"FROM json_each(?) v WHERE film_show_episode.film_id=json_extract(v.value,'$[0]') AND film_show_episode.episode_at=json_extract(v.value,'$[5]')";
const COMBINE_SQL='INSERT INTO film_show_episode (film_id,episode_at,silent,last_show_start_ms,merged_episode_ats) VALUES (?,?,?,?,?) ON CONFLICT(film_id) DO UPDATE SET episode_at=excluded.episode_at,silent=excluded.silent,last_show_start_ms=excluded.last_show_start_ms,merged_episode_ats=excluded.merged_episode_ats WHERE excluded.last_show_start_ms>=film_show_episode.last_show_start_ms';
const DELETE_SQL='DELETE FROM film_show_episode WHERE film_id IN (SELECT value FROM json_each(?))';
const rowOf=(filmId,film)=>[filmId,film.episodeAt,film.silent,film.last,mergedValue(film.merged)];

async function write(db,films,reasons,notes,now){
 const inserts=[],updates=[],groups=[];
 for(const [filmId,film] of films){
  const own=reasons.has(filmId)?reasonStatements(filmId,film,reasons.get(filmId),notes,now):[];
  const changed=!film.stored||film.stored.episodeAt!==film.episodeAt||film.stored.silent!==film.silent||film.last>film.stored.last||mergedValue(film.stored.merged)!==mergedValue(film.merged);
  const episode=[];
  if(film.retired.length)episode.push([COMBINE_SQL,rowOf(filmId,film)],[DELETE_SQL,[list(film.retired)]]);
  else if(changed){
   const row=rowOf(filmId,film);
   if(!own.length){if(film.stored)updates.push([...row,film.stored.episodeAt]);else inserts.push(row);}
   else episode.push(film.stored?[UPDATE_SQL,[list([[...row,film.stored.episodeAt]])]]:[INSERT_SQL,[list([row])]]);
  }
  // One Film's episode and notification go into one batch.
  if(episode.length||own.length)groups.push([...episode,...own]);
 }
 const statements=[...chunks(inserts,BULK_ROWS).map(rows=>[[INSERT_SQL,[list(rows)]]]),...chunks(updates,BULK_ROWS).map(rows=>[[UPDATE_SQL,[list(rows)]]]),...groups];
 let batch=[],batches=0;
 const flush=async()=>{if(!batch.length)return;await db.batch(batch.map(([sql,params])=>db.prepare(sql).bind(...params)));batch=[];batches++;};
 for(const group of statements){
  if(batch.length+group.length>BATCH_STATEMENTS)await flush();
  batch.push(...group);
 }
 await flush();
 return {episodes:inserts.length+updates.length+groups.length,batches};
}

// The subscribed Persons the `person` reason is evaluated for, or null: the table is absent, the type is disabled or nobody is subscribed. An unreadable table skips only this kind.
async function subscribedPersons(db,env,settings,only){
 if(!(await personSubscriptionsPresent(env)))return null;
 const setting=settings.get('person');
 if(setting&&!setting.enabled)return null;
 const persons=await readSubscribedPersons(db);
 if(only===null)return persons.size?persons:null;
 const own=[...persons].filter(([personId,person])=>personId===only||person.family.includes(only));
 return own.length?new Map(own):null;
}

// `only` is null for the hourly pass. A Person id restricts the step to that Person's Films and reason, and then it never writes `notification_pass`.
async function pass(env,{nowMs,predictions,read,only=null}){
 const db=database(env),now=iso(nowMs);
 const state=await one(db,STATE_SQL);
 let candidates=null,persons=null,settings=null,personSkipped=false;
 const loadPersons=async()=>{
  settings=new Map((await many(db,SETTINGS_SQL)).map(row=>[row.kind,row]));
  try{persons=await subscribedPersons(db,env,settings,only);}catch{personSkipped=true;}
 };
 if(only!==null){
  // Before the baseline and after a pause the next full passes do the work.
  if(!state||nowMs-Date.parse(state.last_success_at)>NOTIFICATION_PAUSE_MS)return {outcome:'deferred'};
  await loadPersons();
  if(!persons)return {outcome:personSkipped?'person_unreadable':'nothing'};
  const credited=[...new Set((await creditsOf(env,persons)).map(row=>row.filmId))];
  if(!credited.length)return {outcome:'nothing'};
  candidates=new Set((await manyFor(db,SURVIVOR_SQL,credited)).map(row=>row.id));
 }
 const rules=await notificationRules(env);
 const window=await read(env,{nowMs});
 if(window.status!=='ok'&&window.status!=='partial')return {outcome:'window_unavailable',reason:window.reason??null};
 const mode=!state?'baseline':nowMs-Date.parse(state.last_success_at)>NOTIFICATION_PAUSE_MS?'rebaseline':'normal';
 if(mode!=='normal'&&window.reasons.includes('replay_not_complete'))return {outcome:'awaiting_replay',mode};

 const shows=new Map();
 for(const show of window.shows){
  if(candidates&&!candidates.has(show.filmId))continue;
  const held=shows.get(show.filmId);
  if(!held)shows.set(show.filmId,{earliest:show.startMs,latest:show.startMs,starts:[show.startMs],firstShow:{startMs:show.startMs,channelId:show.channelId,channel:show.channel}});
  else{held.latest=Math.max(held.latest,show.startMs);held.starts.push(show.startMs);}
 }
 const ids=[...shows.keys()];
 const family=new Map(ids.map(id=>[id,[id]]));
 for(const row of await manyFor(db,FAMILY_SQL,ids))family.get(row.root).push(row.id);
 const stored=new Map((await manyFor(db,EPISODE_SQL,[...family.values()].flat())).map(row=>[row.film_id,{filmId:row.film_id,episodeAt:row.episode_at,silent:Number(row.silent),last:Number(row.last_show_start_ms),merged:parseAts(row.merged_episode_ats)}]));

 // Read before any episode is decided: the gap depends on it, also in a rebaseline and in the after-subscribe step. A baseline measures no gap.
 const subscriptions=mode==='baseline'?new Map():await activeSubscriptions(env);
 const films=new Map(),probes=[];
 for(const [filmId,show] of shows){
  const own=family.get(filmId),rows=own.map(id=>stored.get(id)).filter(Boolean),retired=rows.filter(row=>row.filmId!==filmId).map(row=>row.filmId);
  const held=rows.length?combineEpisodes(rows):null;
  // `short`: the 3-day rule applies. `unsure`: the subscriptions cannot be read, so either rule may apply.
  // A rebaseline cannot skip a Film (the pause would be announced later); it writes silently, so it measures with the short gap.
  const short=own.some(id=>subscriptions?.has(id))||!subscriptions&&mode==='rebaseline',unsure=!subscriptions&&mode!=='rebaseline';
  const film={...show,family:own,retired,short,unsure,stored:stored.get(filmId)??null,held,merged:held?.merged??[]};
  films.set(filmId,film);
  // The shows a gap can end at: every one later than everything known. The 3-day rule reads them all, because an older show can still be in the window (it spans
  // about 10 days, so a 14-day gap cannot hide this way); the 14-day rule reads only the earliest current show.
  film.returns=show.starts.filter(start=>!held||start>held.last).sort((a,b)=>a-b);
  if(!short&&!unsure&&held&&show.earliest<=held.last)film.returns=[];
  // The gap rule needs stored history only for a Film with no row (never in a baseline or a rebaseline) or with a show that starts after everything known.
  if(held?film.returns.length:mode==='normal')for(const id of own)probes.push([filmId,id,film.returns[0]]);
 }
 const history=new Map();
 for(const part of chunks(probes,BULK_ROWS))for(const row of await many(db,HISTORY_SQL,[list(part)])){
  if(row.start!=null)history.set(row.root,Math.max(history.get(row.root)??0,Number(row.start)));
 }
 // The known starts a gap is measured along, oldest first; empty when there is nothing to measure. `short`: every new show, else the earliest current one only.
 const chainOf=(filmId,film,short)=>{
  const before=history.get(filmId),last=film.held?.last;
  if(!film.returns.length||(!short&&film.held&&film.earliest<=last))return [];
  const returns=short?film.returns:film.returns.slice(0,1);
  if(!film.held)return before==null?[]:[before,...returns];
  if(before>last)return short?[before,...returns]:[];
  return [last,...returns];
 };
 const froms=[...films].map(([filmId,film])=>chainOf(filmId,film,film.short||film.unsure)[0]).filter(value=>value!=null);
 const days=froms.length?coveredDays(await many(db,COVERAGE_SQL,[iso(froms.reduce((a,b)=>Math.min(a,b))-GENERATION_REACH_MS)])):new Set();
 const gapAlong=(chain,needed)=>chain.some((start,at)=>at>0&&coveredBetween(days,chain[at-1],start)>=needed);
 const generation=await one(db,GENERATION_SQL,[window.marker.programmeRunId]);
 const published=Date.parse(generation?.published_at??generation?.created_at??'');
 if(!Number.isFinite(published))return {outcome:'generation_unreadable',mode};
 const generationAt=iso(published);

 // ADR 0291 amendment: the short gap is an absence, not a distance between two show dates. The Film must have had no known show for that many covered days up to its
 // reappearance (the publication that lists it again, or the new show if that is earlier); while its last known show is still ahead it never left the programme. The long rule also applies to a subscribed Film.
 const opens=(filmId,film,short)=>{
  if(gapAlong(chainOf(filmId,film,false),rules.gapDays))return true;
  const chain=short?chainOf(filmId,film,true):[];
  return chain.length>1&&coveredBetween(days,chain[0],Math.min(published,chain[1]))>=rules.anticipatedGapDays;
 };
 // A Film whose answer depends on the unreadable subscriptions is left untouched: advancing its last known show would lose the episode. A later pass decides it.
 for(const [filmId,film] of films){
  if(film.unsure&&opens(filmId,film,true)&&!opens(filmId,film,false))films.delete(filmId);
 }

 for(const [filmId,film] of films){
  const held=film.held,gap=opens(filmId,film,film.short);
  film.last=Math.max(held?.last??0,film.latest);
  if(mode!=='normal'){
   film.silent=1;
   film.episodeAt=held&&!(mode==='rebaseline'&&gap)?held.episodeAt:now;
   if(held&&mode==='rebaseline'&&gap)film.merged=[];
  }else if(gap||(!held&&!history.has(filmId))){
   film.silent=0;film.episodeAt=generationAt;film.merged=[];
  }else if(held){
   film.silent=held.silent;film.episodeAt=held.episodeAt;
  }else{
   film.silent=1;film.episodeAt=now;
  }
 }

 let reasons=new Map(),skipped=[],notes=[];
 if(mode==='normal'){
  if(only===null)await loadPersons();
  const enabledAfter=new Map((only===null?['anticipated','find']:[]).map(kind=>{
   const setting=settings.get(kind);
   if(setting&&!setting.enabled)return [kind,null];
   return [kind,setting?.enabled_at>state.baseline_at?setting.enabled_at:state.baseline_at];
  }));
  // ADR 0322 section 7: a rare kind is effective from the latest of the baseline, the activation and its own re-enabling. Unreadable activation skips both kinds.
  let unread=false;
  if(only===null)try{
   const activated=await rarityActivatedAt(db);
   if(activated)for(const kind of RARE_KINDS){
    const setting=settings.get(kind);
    if(!setting||setting.enabled)enabledAfter.set(kind,[state.baseline_at,activated,setting?.enabled_at??''].sort().at(-1));
   }
  }catch{unread=true;}
  ({reasons,skipped}=await reasonsOf(env,{rules,films,enabledAfter,predictions,persons,subscriptions,nowMs}));
  if(unread)skipped.push(...RARE_KINDS);
  if(personSkipped)skipped.push('person');
  if(reasons.size)notes=(await manyFor(db,NOTES_SQL,[...reasons.keys()].flatMap(id=>films.get(id).family))).map(row=>({...row,reasons:JSON.parse(row.reasons)}));
 }
 const written=await write(db,films,reasons,notes,now);
 // Written last: a partial pass is completed by the next one, and only a complete baseline is recorded as one.
 if(only===null)await db.prepare('INSERT INTO notification_pass (id,baseline_at,last_success_at) VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET last_success_at=MAX(last_success_at,excluded.last_success_at)').bind(now,now).run();
 return {outcome:'ok',mode,window:window.status,films:films.size,...written,filmsWithReasons:reasons.size,skipped};
}

// The hourly entry. `predictions` is {readRoute,repository} of the Predictions seam; `read` is the window reader. One typed log line per pass while the flag is on; no film id or title in it.
async function typed(event,log,run){
 const started=Date.now();
 let result;
 try{result=await run();}
 catch(error){result={outcome:'failed',reason:String(error?.message||error).slice(0,160)};}
 log(JSON.stringify({event,...result,ms:Date.now()-started}));
 return result;
}
export async function reconcileNotifications(env,{now=Date.now(),predictions={},read=readGuideWindow,log=line=>console.log(line)}={}){
 return typed('notification_pass',log,()=>pass(env,{nowMs:now,predictions,read}));
}
// ADR 0291 section 4: the same step for one surviving Person, run best effort after a subscribe; the hourly pass is its retry. It never writes `notification_pass`.
export async function reconcilePersonNotifications(env,personId,{now=Date.now(),read=readGuideWindow,log=line=>console.log(line)}={}){
 return typed('notification_person_step',log,()=>pass(env,{nowMs:now,predictions:{},read,only:personId}));
}
