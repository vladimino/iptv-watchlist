// AIR-837 (ADR 0246 node I2, decisions 5 and 7). The consumer layer over the typed Personal read: the ONE authority routing
// (Stage A marker -> legacy or D1, never a dual-read), the shared per-film terms (typed read + Watchlist listing evidence) and
// the per-surface adapters of decision 7 (Finds exclusion, Film Page fields, enrichment-view attach, footer counts,
// diagnostics disposition). The Worker bundles this module. Until Stage A has flipped the routing answers `legacy` and
// every route keeps its legacy path. After Stage A is open at its flip generation a route asks
// `readPersonalConsumerAuthority(env)` once; `legacy` keeps today's code untouched, `d1` calls the adapters below, and
// `unavailable` is the route's existing typed fail-closed answer — a flipped-but-moved marker NEVER falls back to legacy.
//
// Contracts: docs/reference/integrations/letterboxd-user-facts.md ("Consumer predicates and the typed API (AIR-837, dormant)"),
// the FilmAggregate reference, docs/reference/api/enrichment.md, docs/reference/api/catalog.md.
// The typed values themselves come from the ONE derivation of AIR-836 (`deriveFilm` via `readFilms`); "ever listed" comes from
// the ONE reader of AIR-844 (`everListed`), pinned at this stage's flip generation. This module resolves no identity: the
// caller hands over the Film's resolved `film.id` and its verified external-id keys (the Film domain's bridge/resolver output).
import {database} from './film-person-authority.js';
import {deriveFilm,markerState,readFilms,PersonalFactsError,READ_MAX_FILMS} from './personal-facts.js';
import {everListed,readListingEvidenceState,EVER_LISTED_MAX_KEYS} from './watchlist-listing-evidence.js';

const FILM_ID=/^film:[^\s]{1,190}$/;
const NO_TABLE=/no such table|no such column/i;
const AUTHORITY_REASONS=new Set(['schema_absent','stage_not_open','marker_generation_mismatch']);
const refuse=(code,detail)=>new PersonalFactsError(code,detail);
const message=error=>String(error?.cause?.message??error?.message??error);
const historyPending=()=>({state:'partial',reason:'history_migration_pending'});
const unavailableRead=(filmId,reason)=>deriveFilm(typeof filmId==='string'?filmId:'film:unknown',{}, {state:'unavailable',reason},historyPending());

// ---- authority routing (the one named authority) ----
// Pure decision over the Stage A marker row: never flipped (`flip_generation IS NULL`, or no row at all) is `legacy` — the
// adapters are not called and today's paths run byte-identically. Open at its flip generation is `d1`. A flip that was
// recorded and no longer matches (held, closed, or reopened at another generation) is `unavailable`: after the flip there is
// no legacy authority to fall back to, so the consumer fails closed instead of dual-reading.
export function stageAuthority(row){
 if(!row||row.flip_generation==null)return {authority:'legacy'};
 const marker=markerState(row);
 if(marker.open)return {authority:'d1',generation:marker.generation};
 return {authority:'unavailable',reason:marker.reason};
}
// One bounded read: probe for the staged table (absent in production today -> `legacy`, no error escapes), then the Stage A
// row. A database that cannot answer is `unavailable`, never silently `legacy` once the schema exists but cannot be read.
export async function readPersonalConsumerAuthority(env){
 let db;
 try{db=database(env);}catch{return {authority:'unavailable',reason:'unavailable'};}
 if(!db||typeof db.prepare!=='function')return {authority:'unavailable',reason:'unavailable'};
 let probe;
 try{probe=await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='personal_stage'").bind().all();}
 catch(error){return NO_TABLE.test(message(error))?{authority:'legacy'}:{authority:'unavailable',reason:'unavailable'};}
 if(!(probe.results||[]).length)return {authority:'legacy'};
 let row;
 try{row=await db.prepare('SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage=?').bind('A').first();}
 catch(error){return NO_TABLE.test(message(error))?{authority:'legacy'}:{authority:'unavailable',reason:'unavailable'};}
 if(!row)return {authority:'legacy'};
 if(row.generation==null||(row.flip_generation!=null&&Number.isNaN(Number(row.flip_generation))))return {authority:'unavailable',reason:'unavailable'};
 return stageAuthority(row);
}

// ---- the shared terms: typed read + listing evidence, per addressed film ----
// One item per addressed film: `{key, filmId, sourceKeys}` — `key` is the caller's own addressing (a legacy index id, a tmdb
// identity, ...), `filmId` the resolved canonical id (null when identity is unresolved) and `sourceKeys` the Film's verified
// external-id keys in evidence form (`letterboxd:<lid>` / `tmdb:<n>`). Returns:
//   {state:'legacy'}                                        -> the caller runs its untouched legacy path;
//   {state:'unavailable',reason}                            -> the caller's existing typed fail-closed answer (Finds 503,
//                                                              footer unknown, ...), never an empty or guessed term set;
//   {state:'ok',generation,terms:Map<key,{read,listed,listedUnknown}>}.
// A term is fail-closed per film: an unresolved identity, an empty or malformed key set, or a coverage that is not complete
// can never read as "not listed" or "new" — `listedUnknown` and the unavailable read keep the film out of every offer while
// the rest of the batch still answers. Evidence is read only in the sealed state at the Stage A flip generation (the pin
// AIR-844 requires); one state check gates the batch, then the keys are looked up through `everListed` in chunks of its own
// key bound, so a lagged or unsealed evidence set refuses the whole batch rather than reading as empty.
const validKey=key=>typeof key==='string'&&key.length>=6&&key.length<=111&&(key.startsWith('letterboxd:')||key.startsWith('tmdb:'));
export async function readPersonalConsumerTerms(env,items,{needListing=true}={}){
 if(!Array.isArray(items))throw refuse('invalid_items','items');
 const authority=await readPersonalConsumerAuthority(env);
 if(authority.authority==='legacy')return {state:'legacy'};
 if(authority.authority!=='d1')return {state:'unavailable',reason:authority.reason};
 const generation=authority.generation;
 const seen=new Set(),addressed=[];
 for(const item of items){
  if(!item||typeof item.key!=='string'||!item.key||seen.has(item.key))continue;
  seen.add(item.key);addressed.push(item);
 }
 const reads=new Map();
 const readable=[...new Set(addressed.map(item=>item.filmId).filter(id=>typeof id==='string'&&FILM_ID.test(id)))];
 try{
  for(let at=0;at<readable.length;at+=READ_MAX_FILMS){
   for(const read of await readFilms(env,readable.slice(at,at+READ_MAX_FILMS)))reads.set(read.filmId,read);
  }
 }catch(error){
  if(error instanceof PersonalFactsError)return {state:'unavailable',reason:'personal_unavailable'};
  throw error;
 }
 // A marker that moved under the routing read (or a partially applied schema) answers the affected chunk unavailable with
 // an authority reason: ANY such failure refuses the whole batch, not only when every chunk fails — with more than one
 // chunk, a hold landing between chunks must not return the earlier chunk's candidates under `ok`. Ordinary per-Film
 // partial/conflict results stay independent terms.
 const failed=readable.map(id=>reads.get(id)).find(read=>read?.coverage.state==='unavailable'&&AUTHORITY_REASONS.has(read.coverage.reason));
 if(failed)return {state:'unavailable',reason:failed.coverage.reason};
 const keysOf=new Map(addressed.map(item=>[item.key,Array.isArray(item.sourceKeys)?item.sourceKeys:[]]));
 const listedByKey=new Map(),listedUnknown=new Set();
 const flat=[];
 for(const item of addressed){
  const keys=keysOf.get(item.key);
  if(!keys.length||keys.some(key=>!validKey(key))){listedUnknown.add(item.key);continue;}
  for(const key of new Set(keys))flat.push([item.key,key]);
 }
 // Listing evidence is a Finds/footer exclusion. The Film page and enrichment view only need the typed read; paging
 // everListed (20 keys per round trip) over a whole view index overloads D1 the same way paintFacts did. The GET pin is
 // the bound capability⋈pointer SELECT, not a sqlite_master listing catalogue.
 if(needListing&&flat.length){
  const state=await readListingEvidenceState(env,{expectedGeneration:generation});
  if(state.state!=='sealed')return {state:'unavailable',reason:state.reason};
  for(let at=0;at<flat.length;at+=EVER_LISTED_MAX_KEYS){
   const chunk=flat.slice(at,at+EVER_LISTED_MAX_KEYS);
   const found=await everListed(env,chunk.map(([,key])=>key),{expectedGeneration:generation});
   if(found.state!=='available')return {state:'unavailable',reason:found.reason};
   const listed=new Set(found.listed);
   for(const [itemKey,key] of chunk)if(listed.has(key))listedByKey.set(itemKey,true);
  }
 }
 const terms=new Map();
 for(const item of addressed){
  const read=typeof item.filmId==='string'&&FILM_ID.test(item.filmId)
   ?(reads.get(item.filmId)??unavailableRead(item.filmId,'unavailable'))
   :unavailableRead(item.filmId,'identity_unresolved');
  terms.set(item.key,{read,listed:listedByKey.get(item.key)===true,listedUnknown:listedUnknown.has(item.key)});
 }
 return {state:'ok',generation,terms};
}

// ---- decision 5/7 presentation terms (pure, over one typed read) ----
// `consumed` is re-derived from the typed facts, never trusted from a payload flag (the server derivation and this one are the
// same rule; a disagreeing flag proves nothing). Coverage gates both buckets: a partial, conflict or unavailable read is in
// NEITHER «Новые» nor «Пересмотр», even when a fact row is already known — an open source observation can still supersede it.
export const consumerConsumed=read=>read.watched.state==='known'&&read.watched.value===true||read.rating.state==='known';
export const consumerBucket=read=>read.coverage.state!=='complete'?'none':consumerConsumed(read)?'rewatch':'new';
export const consumerFirstWatch=read=>consumerBucket(read)==='new';

// ---- Finds (server): personal exclusion terms over the preserved candidate rules ----
// The caller keeps every other Finds term verbatim (programme and Watchlist exclusion sets, freshness, shows window, title
// exclusion); this adapter only replaces the two Personal terms: consumed is the typed read by `film.id` (no TMDB bridge, no
// ratings_view walk), and the Watchlist exclusion is listing evidence by the Film's verified keys — never available before
// the seal, never a Personal watchlist fact. A film is excluded when listed (or listing unproved), consumed, or unproved
// (coverage not complete): an unproved read is not offered as reliably new. The TMDB-id sets below are the caller's keys.
export function findsPersonalExclusions(termsResult){
 if(termsResult.state!=='ok')return termsResult;
 const excluded=new Set(),unproved=new Set();
 for(const [key,term] of termsResult.terms){
  if(term.listed||term.listedUnknown||consumerBucket(term.read)!=='new'){excluded.add(key);if(term.read.coverage.state!=='complete'||term.listedUnknown)unproved.add(key);}
 }
 return {state:'ok',excluded,unproved};
}
export async function readFindsPersonalExclusions(env,items){
 const authored=await readPersonalConsumerTerms(env,items);
 return authored.state==='ok'?findsPersonalExclusions(authored):authored;
}

// ---- Film Page API and enrichment view: the typed fields ----
// `watched` is true, false or the string "unknown" (never a boolean false for missing); `rating` is known/none/unknown with
// its value only when known. Facts stay hidden exactly when the typed read hides them. The Film Page adapter keeps the legacy
// `actualRating` as a derived compat shadow (known value or null) beside the typed `rating`; every non-Personal field of the
// page is preserved untouched.
export function personalFieldsOf(read){
 return {
  watched:read.watched.state==='known'?read.watched.value:'unknown',
  rating:read.rating.state==='known'?{state:'known',value:read.rating.value}:{state:read.rating.state},
  consumed:consumerConsumed(read),
  firstWatchCandidate:consumerFirstWatch(read),
  coverage:read.coverage,
  history:read.history,
 };
}
export function applyFilmPagePersonal(page,read){
 return {...page,...personalFieldsOf(read),actualRating:read.rating.state==='known'?read.rating.value:null};
}
export function personalViewEntry(read){return personalFieldsOf(read);}
// Attach the typed entry to every enrichment-view entry by its addressed key, deriving the legacy compat shadows from the
// typed read in the same step: `actualRating` is the known value or null, `watched` the known value or null (unknown is
// null, the view's existing unknown spelling). A stale legacy `actualRating`/`watched` beside a contradicted or
// unavailable typed read never survives the attach — the threshold, score badges and Film Page presentation that still
// read those fields see only the typed authority's shadow. `readsByKey` maps the entry id to that film's typed read; an
// entry without one is identity-unresolved and gets the unavailable typed entry (and null shadows). Input entries are
// not mutated.
export function attachPersonalToEntries(entries,readsByKey){
 const out={};
 for(const [id,entry] of Object.entries(entries||{})){
  const read=readsByKey?.get?.(id)??readsByKey?.[id]??null;
  const basis=read??unavailableRead(null,'identity_unresolved');
  out[id]={...entry,personal:personalViewEntry(basis),
   actualRating:basis.rating.state==='known'?basis.rating.value:null,
   watched:basis.watched.state==='known'?basis.watched.value:null};
 }
 return out;
}

// ---- Footer "new unseen": count only proved first-watch candidates ----
// The caller's preserved terms decide the prediction bucket (verified catalog scope, freshness, the 4.0/0.7/confidence floor,
// exactly as today's `footerNewUnseen`); this counter replaces only its Personal terms: listed (by evidence, either witness
// value gone with the watchlist fact) and watched/rated (by the typed read) exclude, and only a complete-coverage
// first-watch candidate is counted. A listed-unknown or unproved term is not counted. The whole-counts `unknown` shape (and
// the caller's `legacy` path) are the terms reader's states, mapped by `readFooterPersonalCounts`.
export function footerPersonalCounts(items){
 let rating40to44=0,rating45plus=0;
 for(const {term,predictionBucket} of items){
  if(predictionBucket!=='40to44'&&predictionBucket!=='45plus')continue;
  if(term.listed||term.listedUnknown||consumerBucket(term.read)!=='new')continue;
  if(predictionBucket==='45plus')rating45plus++;else rating40to44++;
 }
 return {state:'ok',rating40to44,rating45plus};
}
export async function readFooterPersonalCounts(env,items){
 const authored=await readPersonalConsumerTerms(env,items.map(item=>item.address));
 if(authored.state==='legacy')return {state:'legacy'};
 if(authored.state!=='ok')return {state:'unknown',rating40to44:null,rating45plus:null};
 return footerPersonalCounts(items.map(item=>({term:authored.terms.get(item.address.key),predictionBucket:item.predictionBucket})));
}

// ---- Diagnostics freeze: the rating disposition at freeze time ----
// Three-valued where the freeze collapsed unknown to unrated: a film is `rated` only on a complete read with a known rating,
// `unrated` on a complete read without one (explicit none and proved absence are the same cohort), and `unknown` on every
// partial, conflict or unavailable read — excluded from the cohort with its own reason at adoption, never silently eligible.
export function diagnosticsRatingDisposition(read){
 if(read.coverage.state!=='complete')return {disposition:'unknown',ratingState:read.rating.state,coverageState:read.coverage.state};
 return {disposition:read.rating.state==='known'?'rated':'unrated',ratingState:read.rating.state,coverageState:read.coverage.state};
}
