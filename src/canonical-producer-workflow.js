// AIR-497 / ADR 0141. Bounded Producer Workflow chain. Dormant unless the Film/Person marker is d1/open
// AND env.PRODUCER_WORKFLOW exists. Launched ONLY from hourly reconcileProducerChain. No new cron, flag or Task.
import {ownerRunEnv,parkWhileHeld} from './background-pause.js';
import {database,many,one,readAuthority} from './film-person-authority.js';
import {readDocument,readMembers,readAuthority as readPublished} from './published-epg.js';
import {buildEpgPlan,runEpgProducerPass,retryEpgProducerResults,readCanonicalFreshness,classifyProducerError,createCauseRecorder,diagnoseFailure,interpretApply,applyEpgUnits,planEpgUnitsWithRefusals,epgEvent} from './canonical-producer-driver.js';
import {reconcileEpgRun,applyEpgPersonUnits,planEpgPersonUnitsWithRefusals} from './canonical-epg-person-producer.js';
import {sourceNameAliases} from './canonical-person-mutation-producer.js';
import {
 CHAIN_BOUNDARY_MARGIN_MS,CHAIN_CREATE_ATTEMPTS,CHAIN_FLOOR_D1_CALLS,CHAIN_FLOOR_D1_STATEMENTS,CHAIN_LEASE_MS,
 CHAIN_MAX_SLICES,CHAIN_QUIET_MS,CHAIN_REBASE_CAP,CHAIN_SLICE_DEADLINE_MS,CHAIN_SLICE_SIZE,successorDecision,operationCost,admitOperation,leaseRemainingMs,
 snapshotLabel,generationOrder,producerInstanceId,requireFence,proofGatedRecoverable,ledgerStateOf,recoveryClassOf,producerNotBefore,handoffAdmission,leaseExpired,STOP_TRIES,READBACK_MAX,REPLAY_TRIES,REPLAY_READS,FINALIZER_READS,
} from './canonical-producer-fence.js';
import {
 claimChain,completeChain,completeRepairChain,handoffChain,launchChain,listNonterminalChains,markWorkEntered,parseReleasePin,pinChainReleases,renewChainLease,
 readChain,readChainRun,rebaseChain,recordHeldOutcome,recoverChain,recoverIdentityChain,IDENTITY_RECOVERY_CODE,relaunchChain,reopenChain,reopenRepairChain,stopChain,publishedGuards,supersedeChain,takeoverChain,yieldChain,
} from './canonical-producer-chain.js';
import {epgRunForGeneration,liveFilmIdentityResults,settleResult,unitResultColumnProbe} from './canonical-producer-store.js';
import {recoveryTransitionEvent,streakNoticeEvent,claimEvent,epochEndEvent,emitTelemetry,newProgress,noteSlice} from './canonical-producer-telemetry.js';
import {drainOutcomes,outcomeId,readOutcomeSchema,readOutcomeSchemaDetail} from './canonical-producer-events.js';
import {composeOwedPass,owedRetryBindings} from './canonical-producer-owed-stage.js';
import {EPG_FILM_METADATA_RETIRED,childKindBlocksIdentitySettle,emitEpgFilmCredits,planPersonUnitsForIdentity} from './canonical-producer-required-children.js';

const iso=ms=>new Date(ms).toISOString();
// Failures of a stop write that prove nothing was written and that a retry cannot cure (the route refusals of `writerRoute`, thrown before any batch, and the batch rollbacks that `refuse` maps in `commit`). `producer_store_missing` is deliberately NOT here: `readChain` also throws it AFTER a committed stop, so by code alone it is not proof of no write. A lost CAS is not here either: it is read back and retried.
const DEFINITE_REFUSAL=new Set(['film_person_held','film_person_not_open','film_person_unavailable','film_person_fence','producer_marker_unreadable']);
// AIR-572 delivery hold: a static guard in code. While true, neither Producer entrypoint performs any I/O: the hourly
// `reconcileProducerChain` reads nothing, writes nothing and creates no Workflow instance, and an already existing instance entering
// `runProducerWorkflow` returns before its nonce, claim or any D1 access. It depends on no secret, env, D1 state or Cloudflare setting.
// Production callers never pass `hold`, so the default applies. LIFTED (false) by the owner-approved AIR-572 PR after the Watchlist
// membership writer switched to the Letterboxd Sync (ADR 0203, marker `sync` generation 1, 23 Nov 2026): the Producer now plans and
// writes Film/Person facts without membership. Re-imposing it is a code change too, never a flag. Only an explicit `false` runs.
export const PRODUCER_DELIVERY_HOLD=false;
export const HELD_BY_DELIVERY='held_by_delivery';
function meterD1(db,meter){
 if(!db||typeof db.prepare!=='function')return db;
 return new Proxy(db,{get(target,prop){
  if(prop===Symbol.for('iptv.d1.binding'))return target[prop]??target;
  if(prop==='prepare')return sql=>{meter.statements++;meter.calls++;return target.prepare(sql);};
  if(prop==='batch')return statements=>{meter.batches++;meter.calls++;return target.batch(statements);};
  const value=Reflect.get(target,prop,target);
  return typeof value==='function'?value.bind(target):value;
 }});
}
function meteredEnv(env,meter){
 if(!env?.DB)return env;
 return new Proxy(env,{get(target,prop){return prop==='DB'?meterD1(target.DB,meter):Reflect.get(target,prop,target);}});
}
function createError(error){
 const text=String(error?.message||error||'');
 if(/already exists|duplicate/i.test(text))return 'exists';
 return 'uncertain';
}

function canonicalFilmId(raw,resolved){
 const s=String(raw||'');
 if(!s)return null;
 if(resolved&&resolved.has(s))return resolved.get(s);
 if(s.startsWith('film:'))return s;
 if(s.startsWith('tmdb_'))return 'film:tmdb:'+s.slice(5);
 if(s.startsWith('tmdb:'))return 'film:'+s;
 return 'film:'+s;
}
function canonicalPersonId(raw){
 const s=String(raw||'');
 if(!s)return null;
 return s.startsWith('person:')?s:'person:'+s;
}
function clockOf(value){return typeof value==='string'&&value.length?value:null;}
function plain(value){return !!value&&typeof value==='object'&&!Array.isArray(value);}
function sealedDimension(raw,name){
 if(!plain(raw)||raw.dimension!==name||typeof raw.status!=='string'||!clockOf(raw.updatedAt)||!plain(raw.provenance))return null;
 if(!Number.isInteger(raw.attempts)||typeof raw.nextAction!=='string')return null;
 return {
  dimension:name,status:raw.status,source:typeof raw.source==='string'?raw.source:null,sourceVersion:raw.sourceVersion??null,
  provenance:raw.provenance,value:raw.value??null,updatedAt:clockOf(raw.updatedAt),attempts:raw.attempts,nextAction:raw.nextAction,
  lastError:raw.lastError??null,failureReason:raw.failureReason??null,retryAt:raw.retryAt??null,
  ...(typeof raw.authority==='string'?{authority:raw.authority}:{}),
 };
}
export function filmFactsOf(film,watchlisted,{metadataRetired=EPG_FILM_METADATA_RETIRED}={}){
 // ADR 0203: `watchlisted === undefined` plans NO membership at all (the key is absent, not false): the Producer then never sets or clears `watchlist_film`.
 const facts={...(watchlisted===undefined?{}:{watchlist:watchlisted}),film:{contractVersion:1,canonicalIdentity:film?.canonicalIdentity||null,originalTitle:film?.original||film?.title||null}};
 const metadataAt=clockOf(film?.metadataAt);
 if(metadataAt&&!metadataRetired)facts.metadata={schemaVersion:1,year:film.year??null,runtime:film.runtime??null,synopsis:film.synopsis??null,poster:film.poster??null,url:film.url??null,genres:Array.isArray(film.genres)?film.genres:[],peopleVersion:film.peopleVersion??null,payload:{},r2Key:null,contentSha256:null,updatedAt:metadataAt};
 const dimensions={};
 const identity=sealedDimension(film?.dimensions?.identity,'identity');
 const metadataDim=sealedDimension(film?.dimensions?.metadata,'metadata');
 if(identity)dimensions.identity=identity;
 if(metadataDim)dimensions.metadata=metadataDim;
 if(identity||metadataDim)facts.dimensions=dimensions;
 const sync={metadataAt,synopsisFetchedAt:clockOf(film?.synopsisFetchedAt),peopleNamesVersion:Number.isInteger(film?.peopleNamesVersion)?film.peopleNamesVersion:null,peopleLocalizedAt:clockOf(film?.peopleLocalizedAt)};
 if(!metadataRetired&&(sync.metadataAt||sync.synopsisFetchedAt||sync.peopleNamesVersion!=null||sync.peopleLocalizedAt))facts.sync=sync;
 return facts;
}
function sourceIdsOf(document,members){
 if(Array.isArray(members)&&members.length)return members.map(row=>String(row.filmId||'')).filter(Boolean);
 return (Array.isArray(document?.films)?document.films:[]).map(film=>String(film?.id||'')).filter(Boolean);
}
// Raw Watchlist ids of a sealed snapshot (the owed gate's `listed`). Live `runProducerWorkflow` passes them through `composeOwedPass`.
export const watchlistSourceIds=sourceIdsOf;
function idsOf(document,members,resolved){
 const sources=sourceIdsOf(document,members);
 if(!resolved)return sources.map(id=>canonicalFilmId(id)).filter(Boolean);
 return sources.filter(id=>resolved.has(id)).map(id=>resolved.get(id)).filter(Boolean);
}
const LOCAL_IDENTITY=new Set(['producer_identity_unresolved','producer_identity_ambiguous','producer_identity_redirect_chain']);

// AIR-572. Identity resolution of the source film ids BEFORE any target is formed. An id with a `film:` prefix is an explicit canonical Film key and names its
// Film directly (a one-hop redirect is followed to the survivor). A typed movie reference (`tmdb_<n>`, `tmdb:<n>`, AIR-671) is resolved from the claims of the movie id (see below).
// A bare Letterboxd lid is NEVER turned into `film:<lid>` by spelling: it is
// resolved through the one trusted, non-conflicting `film_external_id` (scheme `letterboxd`) claim, else through an EXISTING Film `film:<lid>`.
// A `film_alias` of kind `letterboxd_short_code` is not a claim and is not read here (ADR 0241 decision 10).
// A lid with a competing/untrusted claim, a redirect chain longer than one hop, or neither a claim nor an existing Film is refused by name:
// the Producer never creates a second Film from a spelling and never guesses from title or year (a legitimate new Film is admitted by the
// admission paths, not here). Reads are bounded: at most IDENTITY_LOOKUP_CAP distinct lids (the cap is on lids only: the supported Watchlist is larger and its typed movie references are read in the same IDENTITY_CHUNK-sized
// read-only statements without a cap of their own), one statement per chunk.
export const IDENTITY_LOOKUP_CAP=1000;
export const IDENTITY_CHUNK=200;
const DIRECT=/^(film:|tmdb_|tmdb:)/;
// ADR 0217 decision 8d (AIR-671). A TYPED MOVIE REFERENCE of a source (`tmdb_<n>`, `tmdb:<n>`) is an external claim, not a Film key: the Film that holds the movie id today is resolved from `film_external_id`, like a Letterboxd id. An explicit
// canonical Film id (`film:...`) is a permanent entity key and is never reinterpreted, whatever its spelling.
const MOVIE_REF=/^(?:tmdb_|tmdb:)([1-9]\d{0,11})$/;
export const movieOf=raw=>MOVIE_REF.exec(String(raw??''))?.[1]??null;
export function resolveIdentity(raw,{claims=[],films=new Set(),redirects=new Map(),trustedMovies=new Map(),moved=new Map()}={}){
 // `via` is the provenance of the decision; `guardsOf` turns it into write-time proofs.
 const follow=(id,via)=>{
  if(!redirects.has(id))return {target:id,via,owner:id};
  const next=redirects.get(id);
  return redirects.has(next)?{refused:'producer_identity_redirect_chain'}:{target:next,via,owner:id,redirected:true};
 };
  // A typed movie reference: the one trusted, non-conflicting `tmdb` claim names the Film (a LID-minted Film that was attached keeps its id and is the survivor); any other row of the movie id, of any trust, on any Film, holds the id
 // as ambiguous identity evidence and nothing is written. No row at all: the movie id is unclaimed and the target is its own minting spelling `film:tmdb:<n>`, whose absence of competing claims is asserted at the write.
 const movie=movieOf(raw);
 if(movie!==null){
  const rows=claims.filter(row=>Number(row.trusted)===1&&Number(row.conflicting)===0);
  const found=[...new Set(rows.map(row=>row.film_id))];
  if(found.length>1||(found.length===1&&claims.length>rows.length)||(found.length===0&&claims.length>0))return {refused:'producer_identity_ambiguous'};
  if(found.length===1){const decided=follow(found[0],'movie_claim');return decided.refused?decided:{...decided,movie};}
  // ADR 0305: an id its Film left because TMDB removed it names that Film.
  const left=claims.length?[]:moved.get(movie)||[];
  if(left.length){
   if(left.length>1)return {refused:'producer_identity_ambiguous'};
   const decided=follow(left[0],'movie_retired');
   return decided.refused?decided:{...decided,movie};
  }
  // Unclaimed: the minting spelling is only the target of a genuinely unclaimed, eligible Film. The spelling is not current identity (ADR 0217 I1): a redirect, or a Film that already holds a DIFFERENT trusted movie id,
  // is refused, as the Discovery admission refuses both (`planAdmissionFilm`). It is never followed.
  const candidate='film:tmdb:'+movie;
  if(redirects.has(candidate)||(trustedMovies.get(candidate)||[]).some(value=>String(value)!==movie))return {refused:'producer_identity_ambiguous'};
  return {target:candidate,via:'movie_unclaimed',owner:candidate,movie};
 }
 if(DIRECT.test(raw))return follow(canonicalFilmId(raw),'direct');
 const clean=claims.filter(row=>Number(row.trusted)===1&&Number(row.conflicting)===0);
 const other=claims.length-clean.length;
 const owners=[...new Set(clean.map(row=>row.film_id))];
 if(owners.length>1||(owners.length===1&&other>0)||(owners.length===0&&other>0))return {refused:'producer_identity_ambiguous'};
 if(owners.length===1)return follow(owners[0],'claim');
 const own='film:'+raw;
 if(films.has(own))return follow(own,'own');
 return {refused:'producer_identity_unresolved'};
}
// AIR-572. The write-time proofs of one resolution, asserted INSIDE the fenced batch of every Film write to the target (film_facts and credits, replay
// included), so a claim or redirect that changes after the plan fails the batch whole and writes nothing:
//   claim: the owner still holds the lid as its one trusted, non-conflicting claim and no other Film claims the lid;
//   own:   no other Film claims the lid (the Film is addressed by its own name, never because a claim says so);
//   redirected: the redirect owner -> target still exists (the writer itself already asserts no redirect leaves the target).
// A direct (prefixed) id carries only the redirect proof when one was followed.
export function guardsOf(raw,decision){
 const out=[];
 if(!decision||!decision.target)return out;
 // A typed movie reference (ADR 0217 decision 8d): the exact owner proof, asserted INSIDE the fenced batch of every write to the target (replay included). `movie_claim`: the owner still holds the movie id as its one trusted,
 // non-conflicting claim and no other row of the movie id exists on any Film. `movie_unclaimed`: see below.
 if(decision.movie!==undefined){
  if(decision.via==='movie_retired'){
   out.push({sql:"EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb_dead' AND value=?)",params:[decision.owner,decision.movie]});
   out.push({sql:"NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme='tmdb' AND value=?)",params:[decision.movie]});
  }else if(decision.via==='movie_claim'){
   out.push({sql:"EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0)",params:[decision.owner,decision.movie]});
   out.push({sql:"NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme='tmdb' AND value=? AND NOT (film_id=? AND trusted=1 AND conflicting=0))",params:[decision.movie,decision.owner]});
  }else{
   // Unclaimed: no row of the movie id exists on any Film, except the target's own trusted, non-conflicting one (a benign concurrent Discovery admission of the same movie on the same target), and the target holds no different trusted movie.
   out.push({sql:"NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme='tmdb' AND value=? AND NOT (film_id=? AND trusted=1 AND conflicting=0))",params:[decision.movie,decision.target]});
   out.push({sql:"NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND value<>? AND trusted=1 AND conflicting=0)",params:[decision.target,decision.movie]});
  }
  if(decision.redirected)out.push({sql:'EXISTS (SELECT 1 FROM film_redirect WHERE from_id=? AND to_film_id=?)',params:[decision.owner,decision.target]});
  return out;
 }
 if(decision.via==='claim')out.push({sql:"EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='letterboxd' AND value=? AND trusted=1 AND conflicting=0)",params:[decision.owner,raw]});
 if(decision.via==='claim'||decision.via==='own')out.push({sql:"NOT EXISTS (SELECT 1 FROM film_external_id WHERE scheme='letterboxd' AND value=? AND film_id<>? AND film_id<>?)",params:[raw,decision.owner,decision.target]});
 if(decision.redirected)out.push({sql:'EXISTS (SELECT 1 FROM film_redirect WHERE from_id=? AND to_film_id=?)',params:[decision.owner,decision.target]});
 return out;
}
export async function resolveSourceIdentities(env,rawIds,options){
 const all=await resolveSourceIdentitiesEach(env,rawIds,options);
 if(!all.ok)return all;
 const {resolved,guards,refused}=all;
 if(refused.length){
  const code=refused.some(item=>item.code==='producer_identity_ambiguous')?'producer_identity_ambiguous':refused[0].code;
  return {ok:false,code,refused:refused.slice(0,20),refusedCount:refused.length};
 }
 return {ok:true,resolved,guards};
}
// ADR 0203 (AIR-582): the same bounded, read-only resolution, but a refused id does NOT fail the rest: every id is answered on its own (`byId`: {target,guards} or {refused}). The membership projection needs this, because one
// unresolvable Letterboxd id must never hold the other films of a version. Same reads, same decisions and the same write-time proofs as `resolveSourceIdentities`.
export async function resolveSourceIdentitiesEach(env,rawIds,{onError}={}){
 const unique=[...new Set(rawIds.filter(Boolean))];
 const lids=unique.filter(id=>!DIRECT.test(id));
 const movies=unique.filter(id=>movieOf(id)!==null);
 if(lids.length>IDENTITY_LOOKUP_CAP)return {ok:false,code:'producer_identity_bounded'};
 const claims=new Map(),films=new Set(),redirects=new Map(),trustedMovies=new Map(),moved=new Map();
 const db=database(env);
 try{
  // The typed movie references: ALL rows of each movie id, of any trust (the resolution must see an untrusted or conflicting claim, not ignore it). One statement per chunk.
  for(let i=0;i<movies.length;i+=IDENTITY_CHUNK){
   const chunk=JSON.stringify([...new Set(movies.slice(i,i+IDENTITY_CHUNK).map(movieOf))]);
   const byMovie=new Map();
   for(const row of await many(db,"SELECT film_id,value,trusted,conflicting FROM film_external_id WHERE scheme='tmdb' AND value IN (SELECT value FROM json_each(?))",[chunk])){
    if(!byMovie.has(row.value))byMovie.set(row.value,[]);
    byMovie.get(row.value).push(row);
   }
   for(const id of movies.slice(i,i+IDENTITY_CHUNK))claims.set(id,byMovie.get(movieOf(id))||[]);
  }
  const unclaimed=[...new Set(movies.filter(id=>!claims.get(id).length).map(movieOf))];
  for(let i=0;i<unclaimed.length;i+=IDENTITY_CHUNK){
   for(const row of await many(db,"SELECT film_id,value FROM film_external_id WHERE scheme='tmdb_dead' AND value IN (SELECT value FROM json_each(?))",[JSON.stringify(unclaimed.slice(i,i+IDENTITY_CHUNK))])){
    if(!moved.has(row.value))moved.set(row.value,[]);
    moved.get(row.value).push(row.film_id);
   }
  }
  // The unclaimed candidates: the trusted movie ids their minting spelling already holds (a Film holding a DIFFERENT trusted movie is another identity). One statement per chunk.
  const candidates=[...new Set(movies.filter(id=>!claims.get(id).length).map(id=>'film:tmdb:'+movieOf(id)))];
  for(let i=0;i<candidates.length;i+=IDENTITY_CHUNK){
   for(const row of await many(db,"SELECT film_id,value FROM film_external_id WHERE scheme='tmdb' AND trusted=1 AND conflicting=0 AND film_id IN (SELECT value FROM json_each(?))",[JSON.stringify(candidates.slice(i,i+IDENTITY_CHUNK))])){
    if(!trustedMovies.has(row.film_id))trustedMovies.set(row.film_id,[]);
    trustedMovies.get(row.film_id).push(row.value);
   }
  }
  for(let i=0;i<lids.length;i+=IDENTITY_CHUNK){
   const chunk=JSON.stringify(lids.slice(i,i+IDENTITY_CHUNK));
   for(const row of await many(db,"SELECT film_id,value,trusted,conflicting FROM film_external_id WHERE scheme='letterboxd' AND value IN (SELECT value FROM json_each(?))",[chunk])){
    if(!claims.has(row.value))claims.set(row.value,[]);
    claims.get(row.value).push(row);
   }
   for(const row of await many(db,"SELECT id FROM film WHERE id IN (SELECT 'film:'||value FROM json_each(?))",[chunk]))films.add(row.id);
  }
  const targets=new Set();
  for(const id of unique){
   if(movieOf(id)!==null){targets.add('film:tmdb:'+movieOf(id));for(const row of claims.get(id)||[])targets.add(row.film_id);}
   else if(DIRECT.test(id))targets.add(canonicalFilmId(id));
   else for(const row of claims.get(id)||[])targets.add(row.film_id);
  }
  for(const id of lids)targets.add('film:'+id);
  for(const owners of moved.values())for(const owner of owners)targets.add(owner);
  const list=[...targets];
  for(let i=0;i<list.length;i+=IDENTITY_CHUNK){
   const chunk=JSON.stringify(list.slice(i,i+IDENTITY_CHUNK));
   for(const row of await many(db,"SELECT from_id,to_film_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))",[chunk]))redirects.set(row.from_id,row.to_film_id);
  }
 }catch(error){try{onError?.(error);}catch{/* a diagnostic seam never changes the answer */}return {ok:false,code:'producer_identity_unreadable'};}
 const resolved=new Map(),refused=[],guards=new Map(),byId=new Map(),left=new Set();
 for(const id of unique){
  const out=resolveIdentity(id,{claims:claims.get(id)||[],films,redirects,trustedMovies,moved});
  if(out.via==='movie_retired')left.add(out.target);
  if(out.target){resolved.set(id,out.target);const g=guardsOf(id,out);byId.set(id,{target:out.target,guards:g});if(g.length){if(!guards.has(out.target))guards.set(out.target,[]);guards.get(out.target).push(...g);}}
  else{refused.push({id,code:out.refused});byId.set(id,{refused:out.refused});}
 }
 return {ok:true,resolved,guards,refused,byId,left};
}
function peopleOf(film){
 const out=[];
 for(const [role,list] of [['director',film?.directors],['actor',film?.actors]]){
  if(!Array.isArray(list))continue;
  for(const person of list){
   const id=canonicalPersonId(person?.id);
   if(!id)continue;
   out.push({id,role,name:typeof person?.name==='string'?person.name:null,original:typeof person?.original==='string'?person.original:null});
  }
 }
 return out;
}
function uniqueGuards(list=[]){
 const seen=new Set(),out=[];
 for(const guard of list){const key=JSON.stringify(guard);if(!seen.has(key)){seen.add(key);out.push(guard);}}
 return out;
}
function planFromSealed({programme,watchlist,watchMembers,previousIds=[],resolved,guards=new Map(),membershipOwned=false,left=new Set()}){
 const listed=idsOf(watchlist,watchMembers,resolved);
 const byFilm=new Map();
 for(const film of [...(programme?.films||[]),...(watchlist?.films||[])]){
  const id=canonicalFilmId(film?.id,resolved);
  if(id&&!byFilm.has(id))byFilm.set(id,film);
 }
 const seen=new Set(),films=[];
 for(const id of listed){
  if(seen.has(id))continue;
  seen.add(id);
  const proofs=uniqueGuards(guards.get(id));
  const facts=filmFactsOf(byFilm.get(id)||{id},membershipOwned?undefined:true);
  // ADR 0305: a source that still spells the removed movie id carries the removed record's facts. Only membership applies to the moved Film.
  if(left.has(id)){facts.film.canonicalIdentity=null;facts.film.originalTitle=null;delete facts.metadata;delete facts.dimensions;delete facts.sync;}
  films.push({id,facts:{...facts,...(proofs.length?{guards:proofs}:{})}});
 }
 const listedSet=new Set(listed);
 // Under the Letterboxd Sync membership projection (ADR 0203) the Producer releases nothing: removal is the Sync's `membership` effect, never a diff of the EPG copy.
 const departed=membershipOwned?[]:[...new Set(previousIds.map(id=>canonicalFilmId(id)).filter(id=>id&&!listedSet.has(id)))].sort();
 const personRows=[],persons=[],credits=[],personSeen=new Set(),names=new Map();
 for(const item of films){
  const people=left.has(item.id)?[]:peopleOf(byFilm.get(item.id)||{});
  if(!people.length)continue;
  const unitCredits=[];
  for(const person of people){
   // AIR-1013: the source's own name of the Person, from the first Film that gives one. A Letterboxd id takes `original` before the localized `name` (which may be a dictionary or AI translation); a TMDB id takes `name`,
   // so that a Latin spelling does not occupy the fill-only `name` alias that the Russian TMDB spelling belongs to.
   if(!names.get(person.id)){const [first,second]=/^person:tmdb_/.test(person.id)?[person.name,person.original]:[person.original,person.name];names.set(person.id,first?.trim()||second?.trim()||null);}
   if(!personSeen.has(person.id)){
    personSeen.add(person.id);
    const bare=person.id.slice('person:'.length);
    personRows.push({id:person.id,roleId:bare.includes('/')?bare:person.role+'/'+bare,contractVersion:1});
   }
   unitCredits.push({personId:person.id,role:person.role});
  }
  if(unitCredits.length)credits.push({filmId:item.id,credits:unitCredits,...(item.facts.guards?{guards:item.facts.guards}:{})});
 }
 for(const row of personRows){const aliases=sourceNameAliases({name:names.get(row.id)});if(aliases.length)row.aliases=aliases;}
 return {films,departed,persons,credits,personRows};
}

// The membership marker of schema 37: 'producer' (legacy, also when the table is absent) or 'sync'. Read only. Throws on a storage failure other than an absent table.
export async function readMembershipMode(env){
 try{
  const row=await one(database(env),'SELECT mode FROM watchlist_membership_authority WHERE id=1');
  if(!row||(row.mode!=='producer'&&row.mode!=='sync'))throw Object.assign(new Error('membership_marker_invalid'),{code:'membership_marker_invalid'});
  return row.mode;
 }catch(error){
  if(/no such table/i.test(String(error?.cause?.message||error?.message||error)))return 'producer';
  throw error;
 }
}
export async function acquireSealedSnapshot(env,programmeRunId,{previousIds,onError}={}){
 // ADR 0238 2.7: `onError` is a PRIVATE diagnostic seam (in memory only): it receives the raw error of the catches below, which otherwise keep only a code. The return values are unchanged.
 const seen=error=>{try{onError?.(error);}catch{/* never part of the snapshot */}};
 const before=await readPublished(env);
 if(!before?.ready||before.programmeRunId!==programmeRunId)return {ok:false,code:'producer_generation_superseded'};
 const g0=Number(before.generation);
 const programme=await readDocument(env,programmeRunId,'programme');
 const watchlist=await readDocument(env,programmeRunId,'watchlist');
 const members=await readMembers(env,programmeRunId,'watchlist');
 // ADR 0203: who owns membership is read ONCE per snapshot from the marker (schema 37). An absent table is the legacy state; any other read failure fails the snapshot closed, never "legacy".
 let membershipOwned=false;
 try{membershipOwned=(await readMembershipMode(env))==='sync';}catch(error){seen(error);return {ok:false,code:'producer_membership_marker_unreadable'};}
 let prior=previousIds;
 if(!membershipOwned&&!Array.isArray(prior)){
  try{prior=(await many(database(env),'SELECT film_id AS filmId FROM watchlist_film',[])).map(row=>row.filmId);}
  catch(error){seen(error);return {ok:false,code:'producer_membership_unreadable'};}
 }
 const after=await readPublished(env);
 if(!after?.ready||after.programmeRunId!==programmeRunId||Number(after.generation)!==g0)return {ok:false,code:'producer_input_superseded'};
 // Identity is resolved for the LISTED ids only (programme-only films never become a target). Under sync (ADR 0203 / ADR 0266) a local
 // refusal quarantines that id as film_identity and the rest of the sealed list proceeds; legacy producer mode still fails the snapshot closed.
 const identity=await resolveSourceIdentitiesEach(env,[...new Set([...sourceIdsOf(watchlist,members)])],{onError});
 if(!identity.ok)return {ok:false,code:identity.code,refused:identity.refused,refusedCount:identity.refusedCount};
 if(identity.refused.length&&!membershipOwned){
  const code=identity.refused.some(item=>item.code==='producer_identity_ambiguous')?'producer_identity_ambiguous':identity.refused[0].code;
  return {ok:false,code,refused:identity.refused.slice(0,20),refusedCount:identity.refused.length};
 }
 const planned=planFromSealed({programme,watchlist,watchMembers:members,previousIds:prior,resolved:identity.resolved,guards:identity.guards,membershipOwned,left:identity.left});
 return {ok:true,generation:g0,programmeRunId,membershipOwned,...planned,label:snapshotLabel(programmeRunId,g0),members,watchlist,programme,identityRefused:identity.refused||[]};
}
async function identityPrereqSnapshot(env,id){
 const source={id:String(id||''),revision:null};
 const claims=[],seen=new Set(),filmIds=new Set();
 const db=database(env);
 const movie=movieOf(id);
 if(movie!==null){
  for(const row of await many(db,"SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme='tmdb' AND value=?",[movie])){
   filmIds.add(row.film_id);
   const revision=Number(row.trusted)===1&&Number(row.conflicting)===0?1:0;
   if(!seen.has(row.film_id)){seen.add(row.film_id);claims.push({id:row.film_id,revision});}
   else if(revision>0){const i=claims.findIndex(item=>item.id===row.film_id);if(i>=0)claims[i]={id:row.film_id,revision};}
  }
 }else if(typeof id==='string'&&id.startsWith('film:'))filmIds.add(id);
 else{
  for(const row of await many(db,"SELECT film_id,trusted,conflicting FROM film_external_id WHERE scheme='letterboxd' AND value=?",[id])){
   filmIds.add(row.film_id);
   const revision=Number(row.trusted)===1&&Number(row.conflicting)===0?1:0;
   if(!seen.has(row.film_id)){seen.add(row.film_id);claims.push({id:row.film_id,revision});}
   else if(revision>0){const i=claims.findIndex(item=>item.id===row.film_id);if(i>=0)claims[i]={id:row.film_id,revision};}
  }
  filmIds.add('film:'+id);
 }
 claims.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
 const redirects=[],redirectSeen=new Set(),list=[...filmIds];
 for(let i=0;i<list.length;i+=IDENTITY_CHUNK){
  const chunk=JSON.stringify(list.slice(i,i+IDENTITY_CHUNK));
  for(const row of await many(db,"SELECT from_id FROM film_redirect WHERE from_id IN (SELECT value FROM json_each(?))",[chunk])){
   if(redirectSeen.has(row.from_id))continue;
   redirectSeen.add(row.from_id);
   redirects.push({id:row.from_id,revision:null});
  }
 }
 redirects.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
 return {source,claims,redirects};
}

// ADR 0238 2.5: the platform create of a (deterministic) instance id, at most CHAIN_CREATE_ATTEMPTS tries and NO hidden retry loop inside a try. An uncertain answer is retried only for the
// SAME id and only after `revalidate` has proved the successor is still ours to start (it runs before every retry; `revalidateFirst` also before the first create, for a predecessor that
// was replayed after the hand-off CAS and so did not just commit it). A platform `exists` answer proves only that the id exists (`attached`), never that a live instance holds the claim.
// `revalidate` returns {ok:true}, {ok:true,claimed:true} (the successor already claimed: observed, nothing to create) or {ok:false,reason}.
async function createInstance(env,id,params,{revalidate=null,revalidateFirst=false}={}){
 const binding=env.PRODUCER_WORKFLOW;
 if(!binding||typeof binding.create!=='function')return {ok:false,reason:'workflow_unavailable'};
 for(let attempt=0;attempt<CHAIN_CREATE_ATTEMPTS;attempt++){
  if(revalidate&&(attempt>0||revalidateFirst)){
   let verdict;
   try{verdict=await revalidate();}catch{verdict={ok:false,reason:'revalidation_unreadable'};}
   if(verdict.ok&&verdict.claimed)return {ok:true,reason:'claimed'};
   if(!verdict.ok)return {ok:false,reason:verdict.reason||'revalidation_failed'};
  }
  try{await binding.create({id,params});return {ok:true,reason:'started'};}
  catch(error){
   if(createError(error)==='exists')return {ok:true,reason:'attached'};
  }
 }
 return {ok:false,reason:'create_uncertain'};
}

// AIR-572 / ADR 0228 D6. The Monitor's whole D1 read of the Producer stays THREE SQL statements plus ONE conditional indexed lookup of an earlier generation (AIR-692), on the stock schema and after the Stage M columns exist. The authority statement carries an instr() probe. The run statement then includes the film and unannounced scalars only when that probe says the columns are there, so a missing column is never named. No schema_contract read, no scan, no write. Unlike
// `PublishedEpg.readAuthority` (two statements on an installed domain: the bound marker and `schema_contract`; `sqlite_master` only when the marker table is absent) it does not validate the install; it only names the published (P,g) when the marker row says
// `d1`/`open`. Any failure throws (the Monitor reports `unreadable`).
export async function readProducerMonitorFacts(env,{prior=null}={}){
 const db=database(env);
 const row=await one(db,'SELECT a.mode AS mode,a.cutover AS cutover,a.programme_run_id AS programmeRunId,a.generation AS generation,g.published_at AS publishedAt,'+unitResultColumnProbe('resolved_target')+' AS has_target,'+unitResultColumnProbe('repair_outcome_id')+' AS has_outcome FROM published_epg_authority a LEFT JOIN published_epg_generation g ON g.programme_run_id=a.programme_run_id WHERE a.id=1',[]);
 if(!row||row.mode!=='d1'||row.cutover!=='open'||!row.programmeRunId)return {ready:false};
 const label=snapshotLabel(row.programmeRunId,Number(row.generation));
 const columns={target:Number(row.has_target)===1,outcome:Number(row.has_outcome)===1};
 const [chain,covered]=await Promise.all([readChain(env,row.programmeRunId),epgRunForGeneration(env,{sourceGeneration:label,coverage:true,columns})]);
 const run=covered?.run??null;
 // AIR-692: ONE conditional indexed read, only when the Monitor remembers an earlier observed generation it never saw proven current. It answers whether that
 // exact generation durably passed (never inferred from the publication); a failure is `{error:true}` and clears nothing.
 let priorProof=null;
 if(typeof prior==='string'&&prior&&prior!==label){
  try{priorProof={label:prior,run:await epgRunForGeneration(env,{sourceGeneration:prior})};}catch{priorProof={label:prior,error:true};}
 }
 const settlement={recoveredSources:covered?.recoveredSources??null,recoveredFilms:covered?.recoveredFilms??null,unannounced:covered?.unannounced??null,unannouncedOlder:covered?.unannouncedOlder??null};
 return {ready:true,programmeRunId:row.programmeRunId,generation:Number(row.generation),label,publishedAt:row.publishedAt||null,chain,run,prior:priorProof,proofGated:proofGatedRecoverable(chain,Number(row.generation)),
  liveCoverage:covered?.liveCoverage??null,repair:{open:covered?.repairOpen??null,phaseA:covered?.repairPhaseA??null,oldest:covered?.repairOldest??null,settled:covered?.repairSettled??null},settlement};
}

// AIR-594 / ADR 0208 (Accepted, option B). The outcome rows are written by the terminal batches themselves (stop, completion, and here the in-flight supersede and the
// fenced `held`). The reconcile probes the schema ONCE per tick: `absent` (proven) is today's behaviour; an unreadable or inconsistent schema never falls back to writing
// no outcome: the tick then supersedes no in-flight chain, records no `held` and drains nothing (it reports `outcomes` with the code), and the next tick tries again.
// The drain of pending rows to the R2 Events Log runs last; R2 never blocks or fails the Producer.
const producerEventLog=line=>{try{console.log(JSON.stringify(line));}catch{/* a log line is never part of the reconcile */}};

// AIR-698 / ADR 0226, cadence AIR-977 / ADR 0265, qualified by ADR 0266. One proof-gated restart used by both the hourly reconcile and the two-minute recovery tick.
// Caps are checked BEFORE the probe. The proof is a fresh read-only sealed snapshot of the same (P,g) whose membership is the sync-owned contract (ADR 0203). Remaining
// local identity quarantines are not a wait: a systemic-ok snapshot (readable, sync, same generation) restarts, and the successor quarantines what is still unresolved.
// Unreadable, not-sync or generation mismatch still wait (no write). The due function does not apply: elapsed time is not the gate.
async function proveAndRecoverIdentity(env,{chain,P,g,at,nowMs}){
 if(!proofGatedRecoverable(chain,g))return {state:ledgerStateOf(chain)==='invalid'?'schema_invalid':'capped'};
 const probe=await acquireSealedSnapshot(env,P).catch(()=>({ok:false,code:'producer_identity_unreadable'}));
 if(!(probe.ok&&probe.membershipOwned===true&&Number(probe.generation)===g))return {state:'wait',code:probe.code||'identity_unresolved'};
 return recoverIdentityChain(env,{chain,generation:g,at,nowMs});
}
function producerRunKey(label){return epgEvent(label);}
async function proveAndReopenRepair(env,{chain,P,g,at,nowMs}){
 if(chain.owner_state!=='complete'||Number(chain.input_generation)!==g)return {state:'skip',chain};
 const label=snapshotLabel(P,g);
 const covered=await epgRunForGeneration(env,{sourceGeneration:label,coverage:true}).catch(()=>null);
 if(!covered||!(covered.repairOpen>0))return {state:'skip',chain};
 const live=await liveFilmIdentityResults(env,{runKey:producerRunKey(label)}).catch(()=>[]);
 if(!live.length)return {state:'skip',chain};
 const identity=await resolveSourceIdentitiesEach(env,live.map(row=>row.unit_id));
 if(!identity.ok)return {state:'wait',code:identity.code||'producer_identity_unreadable'};
 if(!live.some(row=>identity.byId.get(row.unit_id)?.target))return {state:'wait',code:'identity_unresolved'};
 return reopenRepairChain(env,{chain,generation:g,at,nowMs});
}
async function applyRepairUnit(env,kind,unit,at){
 const event=unit.event;
 const plan={event,units:[{kind,id:unit.id,...(kind==='film_facts'?{release:unit.release===true,input:unit.input}:{input:unit.input})}]};
 const result=kind==='film_facts'
  ?await applyEpgUnits(env,{plan:{event,units:[{id:unit.id,release:unit.release===true,input:unit.input}]},cursor:0,limit:1,now:at,requireExisting:true})
  :await applyEpgPersonUnits(env,{plan:{event,units:[{kind,id:unit.id,input:unit.input}]},cursor:0,limit:1,now:at});
 return interpretApply(result);
}
// ADR 0266 D3 / ADR 0228 D9: a recoverable or permanent child failure maps to the Film target(s) of this repair plan
// (Person unit ids are `person:`) so film_identity is not settled. Planner refusals are the same gate.
function repairFilmTargets(unit,credits,fallback){
 if(unit.kind==='film_facts'||unit.kind==='film_credits')return typeof unit.id==='string'&&unit.id?[unit.id]:[...fallback];
 const hits=[];
 for(const item of credits){
  if((item.credits||[]).some(row=>row.personId===unit.id))hits.push(item.filmId);
 }
 return hits.length?hits:[...fallback];
}
async function runIdentityRepair(env,{snap,fence,at,P,epoch,chain,noteEnd,stopWithReadback,completeRepair}){
 const runKey=producerRunKey(snap.label);
 const live=await liveFilmIdentityResults(env,{runKey});
 if(!live.length)return completeRepair();
 const identity=await resolveSourceIdentitiesEach(env,live.map(row=>row.unit_id));
 if(!identity.ok)return stopWithReadback(env,identity.code||'producer_identity_unreadable');
 const newly=live.filter(row=>identity.byId.get(row.unit_id)?.target);
 if(!newly.length)return completeRepair();
 const resolved=new Map(newly.map(row=>[row.unit_id,identity.byId.get(row.unit_id).target]));
 const guards=new Map();
 for(const row of newly){
  const target=resolved.get(row.unit_id);
  const g=identity.byId.get(row.unit_id)?.guards||[];
  if(g.length){if(!guards.has(target))guards.set(target,[]);guards.get(target).push(...g);}
 }
 const planned=planFromSealed({programme:snap.programme,watchlist:snap.watchlist,watchMembers:snap.members,previousIds:[],resolved,guards,membershipOwned:snap.membershipOwned===true,left:identity.left});
 const targets=new Set(resolved.values());
 const films=planned.films.filter(item=>targets.has(item.id));
 const credits=planned.credits.filter(item=>targets.has(item.filmId));
 const credited=new Set(credits.flatMap(item=>(item.credits||[]).map(row=>row.personId)));
 const persons=planned.persons.filter(item=>credited.has(item.id));
 const personRows=planned.personRows.filter(item=>credited.has(item.id));
 const filmPlan=planEpgUnitsWithRefusals({runId:snap.label,at,films,departed:[]});
 const personPlan=planEpgPersonUnitsWithRefusals({runId:snap.label,at,persons,credits:emitEpgFilmCredits()?credits:[],personRows});
 const units=[
  ...filmPlan.units.map(unit=>({kind:'film_facts',id:unit.id,release:unit.release===true,input:unit.input,event:filmPlan.event})),
  ...planPersonUnitsForIdentity({units:personPlan.units}).map(unit=>({kind:unit.kind,id:unit.id,input:unit.input,event:personPlan.event})),
 ];
 const blocked=new Set();
 const blockChild=unit=>{if(!childKindBlocksIdentitySettle(unit.kind))return;for(const id of repairFilmTargets(unit,credits,targets))blocked.add(id);};
 for(const unit of [...(filmPlan.refused||[]),...(personPlan.refused||[])]){
  if(classifyProducerError(unit.code).action==='stop')return stopWithReadback(env,unit.code||'unclassified');
  blockChild(unit);
 }
 for(const unit of units){
  const verdict=await applyRepairUnit(env,unit.kind,unit,at);
  if(verdict.type==='stop')return stopWithReadback(env,verdict.code||'canonical_producer_invalid');
  if(verdict.type==='failed'){
   if(classifyProducerError(verdict.error?.code).action==='stop')return stopWithReadback(env,verdict.error?.code||'unclassified');
   blockChild(unit);
   continue;
  }
 }
 for(const row of newly){
  const target=resolved.get(row.unit_id);
  if(blocked.has(target))continue;
  const answer=await settleResult(env,{row,state:'settled',settledBy:'prerequisite_resolved',at});
  if(answer.state==='skipped')return stopWithReadback(env,'film_person_not_open');
 }
 const done=await completeRepair();
 if(done?.chain?.owner_state==='complete'&&done.chain.owner_epoch===epoch){
  try{if(chain)emitTelemetry(streakNoticeEvent({before:chain,after:done.chain}));}catch{/* telemetry only */}
  noteEnd({result:'complete',at:done.chain.updated_at,observed:false});
 }
 return {state:'complete',pass:{state:'complete',repair:true},repair:true};
}

// ADR 0208, amendment of 2026-12-26: delivery of recorded outcomes. It never throws and never changes what the Producer did. `fresh` publishes at the transition; without it this is the retry drain.
async function publishOutcomes(env,{nowMs,fresh=false}={}){
 let drained;
 try{drained=await drainOutcomes(env,{nowMs,fresh});}catch(error){drained={failed:true,code:String(error?.code||'error').slice(0,60)};}
 if(drained&&(drained.taken||drained.failed===true))producerEventLog({event:'canonical_producer_outcomes',...(fresh?{at:'transition'}:{}),...drained});
}
// The hourly retry that does not depend on the Producer reconcile: it delivers facts already recorded, so no pause (the owner's, or an unreadable one) holds it.
export async function deliverProducerOutcomes(env,{now=Date.now(),hold=PRODUCER_DELIVERY_HOLD}={}){
 if(hold!==false)return;
 let schema;
 try{schema=await readOutcomeSchema(env);}catch(error){producerEventLog({event:'canonical_producer_outcomes',schema:String(error?.code||'error').slice(0,60)});return;}
 if(schema==='active')await publishOutcomes(env,{nowMs:now});
}

// `clock` is the real execution clock: the decision and the CAS of a new-schema recover/takeover read it at that moment (never the time taken before the publication/chain/outcome reads); `now` pins it for a test.
export async function reconcileProducerChain(env,{now:nowPin,clock=Date.now,hold=PRODUCER_DELIVERY_HOLD,wake=false}={}){
 if(hold!==false)return {ran:false,reason:HELD_BY_DELIVERY};
 const tick=()=>Number.isFinite(nowPin)?nowPin:clock();
 let now=tick();
 let outcomes=null;
 try{
  if(typeof env?.PRODUCER_WORKFLOW?.create!=='function')return {ran:false,reason:'workflow_unavailable'};
  let marker;
  try{marker=await readAuthority(env);}catch{return {ran:false,reason:'marker_unreadable'};}
  if(marker.state!=='open')return {ran:false,reason:'dormant',marker:marker.state};
  let published;
  try{published=await readPublished(env);}catch{return {ran:false,reason:'authority_unreadable'};}
  if(!published?.ready||!published.programmeRunId)return {ran:false,reason:'epg_not_open'};
  const P=published.programmeRunId,g=Number(published.generation);let at=iso(now);
  const counts={launched:0,takeover:0,relaunch:0,reopen:0,recover:0,supersede:0,skipped:0};
  // An unreadable chain is NOT a missing chain: never fall into the launch branch on a failed read (the launch is for a proven absence only).
  let chain;
  try{chain=await readChain(env,P);}catch(error){return {ran:false,reason:error?.code||'chain_unreadable'};}
  const passed=await epgRunForGeneration(env,{sourceGeneration:snapshotLabel(P,g)}).catch(()=>null);
  const rows=await listNonterminalChains(env).catch(()=>[]);
  let outcomeDetail=null;
  try{outcomeDetail=await readOutcomeSchemaDetail(env);outcomes=outcomeDetail.verdict;}catch(error){outcomes=error?.code||'producer_outcome_schema_unreadable';}
  const active=outcomeDetail?.verdict==='active',known=active||outcomeDetail?.verdict==='absent';
  for(const row of rows){
   if(row.programme_run_id===P)continue;
   // An in-flight chain's supersede must carry its outcome row; without a proven schema it waits for a tick that can write it.
   if(!known&&['pending','active','released'].includes(row.owner_state)){counts.skipped++;continue;}
   // AIR-1095: a stopped chain of an older run is never resumed (every recovery acts on the published run). Its `stopped_by` must be cleared with the state (table CHECK), which
   // `supersedeChain` allows only on the proven `stopped` outcome row of the same (P, epoch, cause); the published pointer this tick read is pinned in the same batch.
   const ofStop=row.owner_state==='stopped'?{clearStop:true,guards:publishedGuards(P,g,row.programme_run_id)}:{};
   try{await supersedeChain(env,{chain:row,at,outcome:active,provenance:outcomeDetail?.payload===true,...ofStop});counts.supersede++;}catch{counts.skipped++;}
  }
  // ADR 0208 decision 3: the reconcile held an eligible stop at the current revision; the row is fenced and written once.
  const held=async row=>{
   if(!active)return;
   try{const out=await recordHeldOutcome(env,{chain:row,at,provenance:outcomeDetail?.payload===true});if(out.state==='recorded')counts.held=(counts.held||0)+1;}
   catch(error){producerEventLog({event:'canonical_producer_held_failed',code:String(error?.code||'error').slice(0,60)});}
  };
  // ADR 0238 decision 9: one typed event per CONFIRMED durable restart transition (a `pending` answer), built from the row this tick read and the row the transition returned. No read, no write, never part of the tick.
  // Stage 3: the due function's `notBefore` of the row this tick decided on (proven new schema only; an unreadable fact is null, never a time).
  let dueRun;
  if(ledgerStateOf(chain)==='new'&&['pending','active','stopped'].includes(chain.owner_state)){try{dueRun=await readChainRun(env,chain);}catch{dueRun=undefined;}}
  const dueNotBefore=()=>{if(dueRun===undefined)return null;const floor=producerNotBefore(chain,dueRun);return floor.known?floor.notBefore:null;};
  const tele=(transition,result)=>{try{emitTelemetry(recoveryTransitionEvent({transition,before:chain,after:result?.chain,marginMs:CHAIN_BOUNDARY_MARGIN_MS,notBeforeMs:dueNotBefore()}));emitTelemetry(streakNoticeEvent({before:chain,after:result?.chain}));}catch{/* telemetry is never part of the reconcile */}};
  // Proven new schema: the same revalidated successor series as the fast path and the hand-off (an uncertain create is retried for the SAME id and only while the chain is still ours to start; an observed claim is no create).
  // The check runs before the FIRST create as well (the publication and the marker move independently of the chain). Old and invalid schemas keep today's bare create.
  const start=async(result)=>{
   if(!result||result.state==='skipped'||result.state==='skip'||result.state==='live'||result.state==='wait'||result.state==='held')return;
   const id=result.instanceId||producerInstanceId(P,result.epoch);
   if(ledgerStateOf(chain)!=='new'){await createInstance(env,id,{programmeRunId:P,epoch:result.epoch});return;}
   // ADR 0238 6.3: the check runs immediately BEFORE the first create too. The publication and the marker move independently of the chain, so a pending row that looks fresh proves nothing about them.
   await createInstance(env,id,{programmeRunId:P,epoch:result.epoch},{revalidate:fastSuccessorCheck(env,{P,g,epoch:result.epoch,id,clock:tick}),revalidateFirst:true});
  };
  if(!chain){
   if(passed?.pass_state==='passed')return {ran:true,reason:'already_current',...counts,outcomes};
   const launched=await launchChain(env,{programmeRunId:P,generation:g,at,nowMs:now});
   if(launched.state==='launched'||launched.state==='exists'){
    counts.launched++;
    await createInstance(env,launched.instanceId||producerInstanceId(P,launched.chain?.owner_epoch||1),{programmeRunId:P,epoch:launched.epoch||launched.chain?.owner_epoch||1});
   }
   return {ran:true,reason:'launch',...counts,outcomes};
  }
  // The decision time is read NOW (after the reads above), on the real clock.
  now=tick();at=iso(now);
  // ADR 0307: the owner's run under a pause looks up the pending instance, which permits and so wakes one that sleeps at its start.
  if(wake&&chain.owner_state==='pending'&&chain.owner_instance){
   const found=await env.PRODUCER_WORKFLOW.get?.(chain.owner_instance)?.then?.(()=>true,()=>false);
   if(found)counts.woken=1;
  }
  const expired=leaseExpired(chain,now);
  if((chain.owner_state==='pending'||chain.owner_state==='active')&&expired){
   const t=await takeoverChain(env,{chain,generation:g,at,nowMs:now,run:dueRun});if(t.state==='pending'){counts.takeover++;tele('takeover',t);await start(t);}else if(t.state==='wait')counts.wait=(counts.wait||0)+1;
  }else if(chain.owner_state==='released'){
   const t=await relaunchChain(env,{chain,generation:g,at,nowMs:now});counts.relaunch++;tele('relaunch',t);await start(t);
  }else if(chain.owner_state==='complete'||chain.owner_state==='stopped'){
   const quiet=chain.updated_at&&(now-Date.parse(chain.updated_at)>=CHAIN_QUIET_MS);
   if(chain.owner_state==='stopped'&&chain.stopped_by===IDENTITY_RECOVERY_CODE&&chain.recovery_class==='fail_closed'&&Number(chain.input_generation)===g){
    // AIR-698 / ADR 0226, cadence AIR-977 / ADR 0265: the same proof-and-restart as the two-minute path. Caps are checked BEFORE the probe; a capped chain is a returned `held` (a persisted `held` outcome exists only when the immutable stop row was eligible).
    const t=await proveAndRecoverIdentity(env,{chain,P,g,at,nowMs:now});
    if(t.state==='capped'||t.state==='schema_invalid'){
     // ADR 0238 decision 1: a partial or unreadable progress schema is reported as such, never as a capped chain; a capped or ledger-vetoed chain is `identityCapped`.
     if(t.state==='schema_invalid')counts.progressSchemaInvalid=(counts.progressSchemaInvalid||0)+1;else counts.identityCapped=(counts.identityCapped||0)+1;
     await held(chain);
    }else if(t.state==='wait'||t.state==='skip')counts.identityWait=(counts.identityWait||0)+1;
    else if(t.state==='pending'){counts.recover++;counts.identity=(counts.identity||0)+1;producerEventLog({event:'canonical_producer_identity_recovered',epoch:t.epoch});tele('identity_restart',t);await start(t);}
    else if(t.state==='held'){
     // typed fail-closed results of the restart itself: the schema went invalid, or the schema trigger refused the restart (the ledger bound)
     if(t.code==='progress_schema_invalid')counts.progressSchemaInvalid=(counts.progressSchemaInvalid||0)+1;else counts.identityCapped=(counts.identityCapped||0)+1;
     await held(chain);
    }
   }else if(chain.owner_state==='stopped'&&(chain.recovery_class==='transient'||chain.recovery_class==='receipt'||chain.recovery_class==='authority')){
    const t=await recoverChain(env,{chain,generation:g,at,nowMs:now,run:dueRun});if(t.state==='pending'){counts.recover++;tele('recover',t);await start(t);}
    if(t.state==='wait')counts.wait=(counts.wait||0)+1;
    if(t.state==='held')await held(chain);
   }else if(chain.owner_state==='complete'&&Number(chain.input_generation)===g){
    const t=await proveAndReopenRepair(env,{chain,P,g,at,nowMs:now});
    if(t.state==='pending'){counts.reopen++;counts.identityRepair=(counts.identityRepair||0)+1;tele('reopen',t);await start(t);}
    else if(t.state==='wait')counts.identityWait=(counts.identityWait||0)+1;
   }else{
    const t=await reopenChain(env,{chain,generation:g,at,nowMs:now,quiet});if(t.state==='pending'){counts.reopen++;tele('reopen',t);await start(t);}
    if(t.state==='held'&&chain.owner_state==='stopped')await held(chain);
   }
  }
  return {ran:true,reason:'reconciled',...counts,outcomes};
 }catch(error){
  return {ran:false,reason:error?.code||'error'};
 }finally{
  // After every decision of the tick: deliver at most OUTCOME_DRAIN_MAX pending outcome rows to the Events Log. A failure here changes nothing above.
  if(outcomes==='active')await publishOutcomes(env,{nowMs:now});
  else if(outcomes&&outcomes!=='absent')producerEventLog({event:'canonical_producer_outcomes',schema:String(outcomes).slice(0,60)});
 }
}

// ADR 0238 decision 6 (stage 3), identity cadence qualified by ADR 0265: the fast Producer path on the existing `1-59/2 * * * *` tick. It reads, in order and stopping at the first
// "nothing to do": the delivery hold and the Workflow binding, the Film/Person marker, the published pointer (P, g) and `readChain(P)` by key. No scan of nonterminal chains, no plan,
// no outcome-schema probe, no drain; an idle tick (nothing identity-stopped) writes nothing and acquires no snapshot. A proof-gated identity stop acquires one sealed snapshot of the
// same (P, g) and otherwise writes nothing. Every write goes through the existing recover/takeover/identity CAS (the due function decides recover/takeover; identity is proof-gated,
// not due-gated) or is a bare create of the deterministic successor id, revalidated immediately before. Only a PROVEN new schema takes part: under old/invalid the hourly path keeps
// today's rules. The eligibility rules are those of ADR 0238 6.3 as qualified by ADR 0265, in that order.
export const PRODUCER_FAST_TICK_MS=120000;
export function fastProducerRule(chain,nowMs,{notBefore=null,repairOpen=0}={}){
 if(!chain)return {rule:1,action:'noop',reason:'no_chain'};
 const state=chain.owner_state;
 if(state==='released'||state==='superseded')return {rule:1,action:'noop',reason:state};
 if(state==='complete'){
  if(Number(repairOpen)>0)return {rule:12,action:'identity_repair'};
  return {rule:1,action:'noop',reason:state};
 }
 if(state==='stopped'){
  if(chain.stopped_by===IDENTITY_RECOVERY_CODE){
   // ADR 0265: only the fail_closed identity stop is proof-gated on this tick. Any other class with this code is not a recoverChain candidate.
   if(chain.recovery_class==='fail_closed')return {rule:2,action:'identity'};
   return {rule:2,action:'noop',reason:'identity_gated'};
  }
  const cls=chain.recovery_class;
  if(cls!=='transient'&&cls!=='receipt')return {rule:2,action:'noop',reason:'class_'+String(cls||'none')};
  if(!Number.isFinite(notBefore))return {rule:4,action:'noop',reason:'due_unknown'};
  return nowMs>=notBefore?{rule:3,action:'recover'}:{rule:4,action:'noop',reason:'recover_wait'};
 }
 if(state!=='pending'&&state!=='active')return {rule:1,action:'noop',reason:'state_'+String(state)};
 const leaseMs=Date.parse(chain.lease_expires_at);
 // An unparsable lease is an unreadable fact, never "not expired": no decision (and never an ensure on the age alone).
 if(!Number.isFinite(leaseMs))return {rule:state==='pending'?8:11,action:'noop',reason:'lease_unreadable'};
 const expired=leaseExpired(chain,nowMs);
 if(expired){
  if(!Number.isFinite(notBefore))return {rule:state==='pending'?6:10,action:'noop',reason:'due_unknown'};
  if(nowMs>=notBefore)return {rule:state==='pending'?5:9,action:'takeover'};
  return {rule:state==='pending'?6:10,action:'noop',reason:'takeover_wait'};
 }
 if(state==='active')return {rule:11,action:'noop',reason:'live_owner'};
 const age=nowMs-Date.parse(chain.updated_at);
 if(Number.isFinite(age)&&age>=PRODUCER_FAST_TICK_MS)return {rule:7,action:'ensure'};
 return {rule:8,action:'noop',reason:'in_flight'};
}
// The successor check shared by the fast path's creates (ADR 0238 6.3): immediately before a create and after every uncertain answer the path re-reads the marker, the published (P, g) and the chain, and requires the
// chain `pending` at the observed epoch with the deterministic `owner_instance`, no claim, the generation of this decision, a proven new schema and (rule 7) a lease that has not elapsed. An observed claim is no create.
function fastSuccessorCheck(env,{P,g,epoch,id,leaseValid=false,clock=Date.now}){
 return async()=>{
  const m=await readAuthority(env);if(m.state!=='open')return {ok:false,reason:'dormant'};
  const pub=await readPublished(env);if(!pub?.ready||pub.programmeRunId!==P||Number(pub.generation)!==g)return {ok:false,reason:'published_changed'};
  const row=await readChain(env,P);
  if(!row||Number(row.owner_epoch)!==epoch||row.owner_instance!==id||Number(row.input_generation)!==g)return {ok:false,reason:'chain_changed'};
  if(ledgerStateOf(row)!=='new')return {ok:false,reason:'ledger_not_new'};
  // The successor of this epoch already claimed (a live owner holds it): observed, nothing to create.
  if(row.owner_state==='active'||(row.owner_state==='pending'&&row.claim_nonce!=null))return {ok:true,claimed:true};
  if(row.owner_state!=='pending')return {ok:false,reason:'chain_changed'};
  if(leaseValid){if(!Number.isFinite(Date.parse(row.lease_expires_at))||leaseExpired(row,clock()))return {ok:false,reason:'lease_expired'};}
  return {ok:true};
 };
}
// `clock` is the real execution clock, read at the decision and again at the CAS (never the nominal fire time of the cron, never a time taken before the reads); `now` pins it for a test.
export async function reconcileProducerRecovery(env,{now,clock=Date.now,hold=PRODUCER_DELIVERY_HOLD}={}){
 if(hold!==false)return {ran:false,reason:HELD_BY_DELIVERY,fast:true};
 const tick=()=>Number.isFinite(now)?now:clock();
 try{
  if(typeof env?.PRODUCER_WORKFLOW?.create!=='function')return {ran:false,reason:'workflow_unavailable',fast:true};
  let marker;
  try{marker=await readAuthority(env);}catch{return {ran:false,reason:'marker_unreadable',fast:true};}
  if(marker.state!=='open')return {ran:false,reason:'dormant',marker:marker.state,fast:true};
  let published;
  try{published=await readPublished(env);}catch{return {ran:false,reason:'authority_unreadable',fast:true};}
  if(!published?.ready||!published.programmeRunId)return {ran:false,reason:'epg_not_open',fast:true};
  const P=published.programmeRunId,g=Number(published.generation);
  let chain;
  try{chain=await readChain(env,P);}catch(error){return {ran:false,reason:error?.code||'chain_unreadable',fast:true};}
  if(!chain)return {ran:true,fast:true,action:'noop',rule:1,reason:'no_chain'};
  // Decision 1: a proven absent schema and an unreadable or malformed one are different typed non-decisions (the hourly path keeps today's rules in both).
  const ledger=ledgerStateOf(chain);
  if(ledger==='old')return {ran:true,fast:true,action:'noop',rule:0,reason:'progress_schema_absent'};
  if(ledger!=='new')return {ran:true,fast:true,action:'noop',rule:0,reason:'progress_schema_invalid'};
  if(Number(chain.input_generation)!==g)return {ran:true,fast:true,action:'noop',rule:1,reason:'other_generation'};
  let dueRun,notBefore=null;
  if(['pending','active','stopped'].includes(chain.owner_state)){
   try{dueRun=await readChainRun(env,chain);}catch{dueRun=undefined;}
   if(dueRun!==undefined){const floor=producerNotBefore(chain,dueRun);if(floor.known)notBefore=floor.notBefore;}
  }
  const decidedAt=tick();
  let repairOpen=0;
  if(chain.owner_state==='complete'){
   try{
    const covered=await epgRunForGeneration(env,{sourceGeneration:snapshotLabel(P,g),coverage:true});
    repairOpen=covered?.repairOpen??0;
   }catch{repairOpen=0;}
  }
  const verdict=fastProducerRule(chain,decidedAt,{notBefore,repairOpen});
  if(verdict.action==='noop')return {ran:true,fast:true,action:'noop',rule:verdict.rule,reason:verdict.reason};
  const tele=(transition,result)=>{try{emitTelemetry(recoveryTransitionEvent({transition,before:chain,after:result?.chain,marginMs:CHAIN_BOUNDARY_MARGIN_MS,notBeforeMs:notBefore}));emitTelemetry(streakNoticeEvent({before:chain,after:result?.chain}));}catch{/* telemetry is never part of the tick */}};
  if(verdict.action==='identity_repair'){
   const casAt=tick();
   const t=await proveAndReopenRepair(env,{chain,P,g,at:iso(casAt),nowMs:casAt});
   if(t.state==='wait'||t.state==='skip')return {ran:true,fast:true,action:'noop',rule:12,reason:t.state==='skip'?'complete':'identity_wait'};
   if(t.state!=='pending')return {ran:true,fast:true,action:'identity_repair',rule:12,result:String(t.state||t.code||'refused')};
   tele('reopen',t);
   const id=t.instanceId||producerInstanceId(P,t.epoch);
   const created=await createInstance(env,id,{programmeRunId:P,epoch:t.epoch},{revalidate:fastSuccessorCheck(env,{P,g,epoch:t.epoch,id,clock:tick}),revalidateFirst:true});
   return {ran:true,fast:true,action:'identity_repair',rule:12,result:'pending',epoch:t.epoch,created:created.reason};
  }
  if(verdict.action==='identity'){
   const casAt=tick();
   const t=await proveAndRecoverIdentity(env,{chain,P,g,at:iso(casAt),nowMs:casAt});
   if(t.state==='wait'||t.state==='skip')return {ran:true,fast:true,action:'noop',rule:2,reason:'identity_wait'};
   if(t.state==='capped'||t.state==='schema_invalid')return {ran:true,fast:true,action:'noop',rule:2,reason:t.state==='schema_invalid'?'progress_schema_invalid':'identity_capped'};
   if(t.state!=='pending')return {ran:true,fast:true,action:'identity',rule:2,result:String(t.state||t.code||'refused')};
   tele('identity_restart',t);
   const id=t.instanceId||producerInstanceId(P,t.epoch);
   const created=await createInstance(env,id,{programmeRunId:P,epoch:t.epoch},{revalidate:fastSuccessorCheck(env,{P,g,epoch:t.epoch,id,clock:tick}),revalidateFirst:true});
   return {ran:true,fast:true,action:'identity',rule:2,result:'pending',epoch:t.epoch,created:created.reason};
  }
  if(verdict.action==='recover'||verdict.action==='takeover'){
   // The CAS time is the real clock AT the CAS (the reads above took time); the due function inside the chain function decides again on it.
   const casAt=tick();
   const t=verdict.action==='recover'?await recoverChain(env,{chain,generation:g,at:iso(casAt),nowMs:casAt,run:dueRun}):await takeoverChain(env,{chain,generation:g,at:iso(casAt),nowMs:casAt,run:dueRun});
   if(t.state!=='pending')return {ran:true,fast:true,action:verdict.action,rule:verdict.rule,result:t.state==='wait'?'wait':String(t.state||t.code||'refused')};
   tele(verdict.action,t);
   const id=t.instanceId||producerInstanceId(P,t.epoch);
   // The committed successor is created with the same revalidated series as a hand-off: after an uncertain answer the retry is for the SAME id and only while the chain is still ours to start; an observed claim is no create.
   const created=await createInstance(env,id,{programmeRunId:P,epoch:t.epoch},{revalidate:fastSuccessorCheck(env,{P,g,epoch:t.epoch,id,clock:tick}),revalidateFirst:true});
   return {ran:true,fast:true,action:verdict.action,rule:verdict.rule,result:'pending',epoch:t.epoch,created:created.reason};
  }
  // ensure-successor (rule 7): the same check with a valid lease, before the first create and after every uncertain answer.
  const epoch=Number(chain.owner_epoch),id=chain.owner_instance;
  if(id!==producerInstanceId(P,epoch)||chain.claim_nonce!=null)return {ran:true,fast:true,action:'noop',rule:7,reason:'not_deterministic_pending'};
  const created=await createInstance(env,id,{programmeRunId:P,epoch},{revalidate:fastSuccessorCheck(env,{P,g,epoch,id,leaseValid:true,clock:tick}),revalidateFirst:true});
  return {ran:true,fast:true,action:'ensure',rule:7,result:created.reason,epoch};
 }catch(error){
  return {ran:false,reason:String(error?.code||'error').slice(0,60),fast:true};
 }
}

const RECEIPT_PAGE=10;
const RECEIPT_PAGES=20;
function receiptsBlockCompletion(summary){
 if(!summary||summary.skipped===true)return true;
 return (summary.failed||[]).length>0||(summary.waiting||[]).length>0||(summary.needsReview||[]).length>0;
}
// The receipt reconcile of ADR 0141 T-10 inside the instance budget (AIR-572): each page is admitted first, at the receipt ceiling per receipt, and is cut to what the budget
// still holds (at least one receipt, at most RECEIPT_PAGE). A page the budget cannot hold ends the drain with {yield:true}: nothing is claimed and the next instance resumes.
// The gate of a receipt page answers TYPED: `ok` / true continues, `budget` is a D5 yield, anything else (`deadline`, false) the deadline yield; the callers keep the two apart (yieldBudget / yieldTime).
async function drainStop(gate){
 const answer=await gate();
 if(answer===true||answer==='ok')return null;
 return answer==='budget'?{yield:true}:{yield:true,deadline:true};
}
export async function drainEpgReceipts(env,plan,fence,admit=()=>true,progress=()=>{},timeOk=()=>true,time=(kind,fn)=>fn()){
 if(!plan?.personPlan||!plan?.filmPlan)throw Object.assign(new Error('receipt_state_conflict'),{code:'receipt_state_conflict'});
 const scoped={...env,producerFence:fence};
 for(let page=0;page<RECEIPT_PAGES;page++){
  let limit=RECEIPT_PAGE;
  // ADR 0238 2.1: the absolute attempt deadline is asked before EVERY receipt page (a page already running is not cancellable).
  {const stop=await drainStop(timeOk);if(stop)return stop;}
  while(limit>0&&!admit('receipt',{count:limit}))limit--;
  if(limit<1)return {yield:true};
  const summary=await time('receipt_page',()=>reconcileEpgRun(scoped,{plan:plan.personPlan,filmPlan:plan.filmPlan,limit,requireExisting:true}));
  if(!summary||summary.skipped===true||receiptsBlockCompletion(summary)){
   const error=Object.assign(new Error('receipt_state_conflict'),{code:'receipt_state_conflict'});
   throw error;
  }
  // Acknowledged progress: the reconcile answered and settled at least one receipt.
  if((summary.considered||0)>0)progress();
  // ADR 0238 2.1: a page that returned after the cutoff admits NO further read (the outstanding-receipt read below) and no completion; the settled prefix is already acknowledged.
  {const stop=await drainStop(timeOk);if(stop)return stop;}
  if((summary.considered||0)<limit){
   let open=[];
   try{
    open=await many(database(scoped),"SELECT request_id FROM canonical_write_receipt WHERE origin='epg' AND state IN ('pending','failed','unknown') LIMIT 1",[]);
   }catch{throw Object.assign(new Error('receipt_state_conflict'),{code:'receipt_state_conflict'});}
   if(open.length)throw Object.assign(new Error('receipt_state_conflict'),{code:'receipt_state_conflict'});
   return summary;
  }
 }
 throw Object.assign(new Error('receipt_state_conflict'),{code:'receipt_state_conflict'});
}

// ADR 0238 decision 2.1 (AIR-772 stage 2, slice 2): ONE absolute attempt deadline on one clock for the Workflow `work` step, shared with the driver (`deadlineAt`). STEP_TIMEOUT_MS is
// the Workflow step timeout (600 s today). A phase (snapshot, plan, receipt page, the pass, completion) starts only while at least PHASE_FLOOR_MS remain; the driver stops before the
// next unit or sweep step at `attemptDeadline - FLUSH_RESERVE_MS`, which keeps time for the flush and the end path. The values are conservative parameters, not measurements.
// A running D1 call, unit, snapshot or plan phase is not cancellable: this is a pre-admission ceiling, not a guarantee.
export const PRODUCER_STEP_TIMEOUT_MS=600000;
export const PRODUCER_ATTEMPT_SAFETY_MS=30000;
export const PRODUCER_ATTEMPT_PHASE_FLOOR_MS=60000;
export const PRODUCER_ATTEMPT_FLUSH_RESERVE_MS=15000;
// ADR 0238 2.6 lease bounds. ASSUMED upper bounds, not production measurements (none exist offline; see docs/reference/data/producer-driver.md for the gap and the observation plan): a phase
// (snapshot, plan, a receipt page, the second plan, the completion) is assumed to take at most the attempt phase floor, and a NEW unit or sweep step is admitted only while an operation allowance
// plus the flush reserve remain before the takeover boundary. The margin `CHAIN_BOUNDARY_MARGIN_MS` is never widened: a phase that does not fit is preceded by a renewal at the boundary.
// A NEW unit, sweep step or completion claim is admitted only with a conservative positive operation allowance PLUS the flush reserve left, never with one millisecond to spare.
export const PRODUCER_ATTEMPT_OP_ALLOWANCE_MS=30000;
export const PRODUCER_LEASE_PHASE_BOUND_MS=PRODUCER_ATTEMPT_PHASE_FLOOR_MS;
export const PRODUCER_LEASE_UNIT_BOUND_MS=PRODUCER_ATTEMPT_FLUSH_RESERVE_MS+PRODUCER_ATTEMPT_OP_ALLOWANCE_MS;
// ADR 0238 2.6 observation: the fixed set of timed operation scopes and the ASSUMED bound each is compared with (`phase` scopes with the phase bound, the others with the operation allowance or the flush reserve).
export const LEASE_SCOPES=Object.freeze({
 entry:{cls:'phase',bound:PRODUCER_LEASE_PHASE_BOUND_MS},chain_read:{cls:'phase',bound:PRODUCER_LEASE_PHASE_BOUND_MS},snapshot:{cls:'phase',bound:PRODUCER_LEASE_PHASE_BOUND_MS},
 pin:{cls:'phase',bound:PRODUCER_LEASE_PHASE_BOUND_MS},plan:{cls:'phase',bound:PRODUCER_LEASE_PHASE_BOUND_MS},receipt_page:{cls:'phase',bound:PRODUCER_LEASE_PHASE_BOUND_MS},
 complete_chain:{cls:'phase',bound:PRODUCER_LEASE_PHASE_BOUND_MS},plan2:{cls:'phase',bound:PRODUCER_LEASE_PHASE_BOUND_MS},fingerprint:{cls:'phase',bound:PRODUCER_LEASE_PHASE_BOUND_MS},
 open:{cls:'phase',bound:PRODUCER_LEASE_PHASE_BOUND_MS},setup:{cls:'phase',bound:PRODUCER_LEASE_PHASE_BOUND_MS},held_read:{cls:'phase',bound:PRODUCER_LEASE_PHASE_BOUND_MS},
 unit:{cls:'unit',bound:PRODUCER_ATTEMPT_OP_ALLOWANCE_MS},sweep:{cls:'unit',bound:PRODUCER_ATTEMPT_OP_ALLOWANCE_MS},coverage:{cls:'unit',bound:PRODUCER_ATTEMPT_OP_ALLOWANCE_MS},
 complete:{cls:'unit',bound:PRODUCER_ATTEMPT_OP_ALLOWANCE_MS},flush:{cls:'unit',bound:PRODUCER_ATTEMPT_FLUSH_RESERVE_MS},
});
// Options for tests only (production passes none): `limitCalls` narrows the instance limit to exercise the budget boundaries (a number, or `op=>number|undefined` that lowers the limit for ONE admission, e.g. exactly at a renewal, with `undefined` meaning the base limit), `observe(op, detail, spent)` sees every admitted operation, `clock` replaces the one attempt clock.
export async function runProducerWorkflow(env,payload,step,{hold=PRODUCER_DELIVERY_HOLD,limitCalls:limitOption,observe,clock=Date.now}={}){
 const limitCalls=typeof limitOption==='function'?limitOption():limitOption;
 const limitFor=op=>{const value=typeof limitOption==='function'?limitOption(op):limitOption;return Number.isFinite(value)?value:limitCalls;};
 // ONE clock: the attempt deadline, the lease anchor (the `at` of every renewing write) and the driver's `now` all read it, so a test clock moves them together; production is `Date.now`.
 const nowIso=()=>new Date(clock()).toISOString();
 if(hold!==false)return {state:HELD_BY_DELIVERY};
 const P=payload?.programmeRunId,epoch=Number(payload?.epoch);
 if(typeof P!=='string'||!P||!Number.isInteger(epoch)||epoch<1)return {state:'invalid'};
 // AIR-572: `step` is a Cloudflare RPC stub. Its methods are callable but expose no `.bind`/`.call`/`.apply`, so the method is
 // invoked directly on the stub (`step.do(...)`), never detached or bound. Without a step (an offline run) the callback runs inline.
 const doStep=(name,fn)=>step&&step.do?step.do(name,fn):fn();
 // AIR-1157 (ADR 0303): a paused catalog processing sleeps before it claims anything.
 if(!await parkWhileHeld(env,'producer',step,{count:0},{instanceId:producerInstanceId(P,epoch)}))return {state:'background_paused'};
 env=ownerRunEnv(env,'PRODUCER_WORKFLOW','producer',{parent:producerInstanceId(P,epoch)});
 // ADR 0141 D5 (AIR-572): ONE meter for the whole instance, from its first read through the claim, every invocation and the end path. Every Producer operation is admitted
 // first at its a-priori ceiling with the end reserve kept (`admitOperation`), so the instance never leaves its headroom and always has room to stop or hand over.
 const instance={calls:0,statements:0,batches:0};
 const ienv=meteredEnv(env,instance);
 // ADR 0238 2.3 (test observation only): the first end-path write of the execution reports the metered spend at its start, so the whole terminal path (route and schema reads,
 // the fenced write, its classification) can be measured on ONE meter with a consistent baseline. `observe` is absent in production.
 let endMarked=false;
 const markEnd=()=>{if(endMarked)return;endMarked=true;if(typeof observe==='function')observe('end_path',null,{calls:instance.calls,statements:instance.statements});};
 const endHand=(...args)=>{markEnd();return handoffChain(...args);};
 // ADR 0238 2.4: a stop is followed by a readback of the chain and takes ONE table, decided by `certify`. A row that shows THIS epoch `stopped` with EXACTLY the requested cause is
// durable (also when the reply of the write was lost). The same epoch stopped with another or an absent cause does not certify the requested stop: it is reported as observed, the
// row is never rewritten and no cause is made up. `active` with this epoch and nonce means the stop did not commit and is retried at the read revision; another epoch, state or
// nonce is not our chain any more and the instance ends quietly (`not_owner`); an unreadable answer is re-read and NEVER written, then the instance ends quietly and the lease falls
// to the takeover (`dormant` / `producer_stop_unverified`). A write the route refuses (authority held or closed) is not retried and not read back.
// Bounds. `STOP_TRIES` fenced stop writes and `READBACK_MAX` EXPLICIT post-write reads per table; the read of the chain that `stopChain` itself performs before and after its commit
// belongs to the stop ceiling (`CHAIN_COST.stop`), not to the readback count, and a verifying read before the first write counts as a readback. An execution that did not write its own
// entry marker (a replay, or a failure before the entry) is bounded by the REDUCED table (`REPLAY_TRIES`, `REPLAY_READS`), the one booked per re-entry in the epoch reserve.
 let entered=false;
 // AIR-772 decision 9: the durable terminal row of this epoch, captured at the confirmed transition sites for the telemetry (the `tele` record is created at the claim, before any of these run).
 let tele=null;
 const noteEnd=end=>{if(tele&&end)tele.end=end;};
 const noteStop=(settled,row,observed)=>{if(settled?.state==='stopped'&&row){noteEnd({result:'stopped',at:row.updated_at,class:row.recovery_class,stoppedBy:row.stopped_by,observed});try{if(chain)emitTelemetry(streakNoticeEvent({before:chain,after:row}));}catch{/* telemetry only */}}};
 const certify=(row,stoppedBy)=>{
  if(!row||row.owner_epoch!==epoch)return {state:'not_owner'};
  if(row.owner_state==='stopped'){
   if(row.stopped_by===stoppedBy)return {state:'stopped',code:stoppedBy};
   return {state:'dormant',code:'producer_stop_unverified',observed:{stoppedBy:typeof row.stopped_by==='string'&&row.stopped_by?row.stopped_by:null}};
  }
  if(row.owner_state==='active'&&row.claim_nonce===nonce)return null;
  return {state:'not_owner'};
 };
 // Retry-After (ADR 0238 decision 5): `stopChain` can persist a genuine typed retry constraint (`retryAfterMs`), but NO typed retry constraint exists in the Producer driver or its error classification today
 // (`classifyProducerError` yields a class and a code, no delay), so none is passed here and none is fabricated: `next_attempt_at` stays NULL under the new schema. A future typed source must be carried
 // through classification, this stop and its readback; the chain-level capability is covered directly by the stage 3 matrix, not claimed as runtime propagation.
 const stopWithReadback=async(scoped,stoppedBy,{verify=false,finalizer=false}={})=>{
  markEnd();
  // The full table only for the callback invocation that wrote its OWN entry marker (`entered` is reset at every callback invocation and set only by a successful marker write). The body
  // finalizer, which may run after a callback that already spent its terminal allowance, always uses the reduced table (one write) with its verifying read and one readback.
  const full=entered&&!finalizer;
  const tries=full?STOP_TRIES:REPLAY_TRIES,maxReads=full?READBACK_MAX:finalizer?FINALIZER_READS:REPLAY_READS;
  let reads=0;
  const read=async()=>{if(reads>=maxReads)return undefined;reads++;try{return await readChain(scoped,P);}catch(error){diagnoseFailure(error,{phase:'stop',recorder:cause});return undefined;}};
  const observeRow=async known=>{let row=known;if(row===undefined)row=await read();while(row===undefined&&reads<maxReads)row=await read();return row;};
  const unverified={state:'dormant',code:'producer_stop_unverified'};
  const refresh=row=>{fence.revision=Number(row.revision);fence.inputGeneration=Number(row.input_generation);};
  if(verify){
   const row=await observeRow();
   if(row===undefined)return unverified;
   if(finalizer&&isPendingSuccessor(row))return ensureSuccessor(row);
   const settled=certify(row,stoppedBy);
   if(settled){noteStop(settled,row,true);return settled;}
   refresh(row);
  }
  for(let attempt=0;attempt<tries;attempt++){
   let wrote=null;
   try{wrote=await stopChain(scoped,{fence,revision:fence.revision,at:new Date().toISOString(),stoppedBy});}
   // A definite pre-write refusal (the route or the authority refused before any batch, or a batch rolled back as classified by `commit`) proves nothing was written and retrying cannot help: no retry, no readback.
   // An uncertain answer (a transport error, which may follow a committed batch) and a lost revision CAS are always read back.
   catch(error){diagnoseFailure(error,{phase:'stop',recorder:cause});if(DEFINITE_REFUSAL.has(error?.code))return unverified;}
   if(wrote?.state==='skipped')return unverified;
   // A write that answered `stopped` already returns the chain read after its commit: that IS the readback. Any other answer (a thrown error with a possibly lost reply) is read back here.
   const row=await observeRow(wrote?.state==='stopped'?(wrote.chain??null):undefined);
   if(row===undefined)return unverified;
   const settled=certify(row,stoppedBy);
   if(settled){noteStop(settled,row,wrote?.state!=='stopped');return settled;}
   refresh(row);
  }
  return unverified;
 };
 const totals={calls:0,statements:0,invocations:0,maxCalls:0,maxStatements:0,admitted:0,progressed:false};
 // ADR 0238 3.4 (stage 3). Under a PROVEN new schema a handoff is admitted only inside the epoch's REFERENCE plan: the baseline pass the chain row was seeded with at the epoch-creating CAS, or, when that baseline is NULL, absent or of another
 // generation (initial launch, a claim or rebase that moved the generation), the plan this execution FIRST opened. A pass of another `pass_no` is a plan discontinuity (a replan inside the same generation). Consumption is the pass counters
 // including `failed` inside the reference plan plus the receipt settlements this execution acknowledged. In-memory only: a re-entry with fresh memory sees none and stops transient (the safe direction).
 // The plan facts come from ACKNOWLEDGED rows only: the open/resume/replay row the driver reports at the point it is obtained (`onOpen`, before any late return), each acknowledged slice commit (`onSlice`: the counter delta inside the
 // plan, `failed` included), the acknowledged durable commits that are not slices (sweep settlements, the completion), and the receipts this execution settled. Before any open (a receipt-only or time yield ahead of the open) one
 // ADMITTED addressed read of the run of (P, g) supplies the actual pass; a missing run is "no plan opened", a failed or unadmitted read is an UNKNOWN plan (transient stop, never a proven infeasible budget or a within-plan handoff).
 const planState={refPass:undefined,opened:false,discontinuity:false,unknown:false,sliceConsumed:0,sliceEvents:0,durable:0,settled:0,receiptAcks:0};
 const newRules=()=>fence.ledger==='new';
 const baselinePass=()=>chain&&chain.progress_generation!=null&&Number(chain.progress_generation)===Number(fence.inputGeneration)&&chain.progress_pass!=null&&Number.isInteger(Number(chain.progress_pass))?Number(chain.progress_pass):null;
 const comparePass=pass=>{
  if(!Number.isInteger(pass)){planState.discontinuity=true;return;}
  if(planState.refPass===undefined)planState.refPass=baselinePass()??pass;
  if(pass!==planState.refPass)planState.discontinuity=true;
 };
 const noteOpen=(run,label)=>{
  planState.opened=true;
  if(typeof run?.source_generation==='string'&&run.source_generation!==label){planState.discontinuity=true;return;}
  comparePass(whole(run?.pass_no));
 };
 const whole=value=>{const n=typeof value==='number'?value:(typeof value==='string'&&/^\d+$/.test(value)?Number(value):NaN);return Number.isInteger(n)&&n>=0?n:null;};
 const countsOf=run=>['n_applied','n_noop','n_kept','n_failed'].reduce((sum,key)=>sum===null?null:(whole(run?.[key])===null?null:sum+whole(run[key])),0);
 const noteSliceDelta=({before,after,uncertain}={})=>{
  if(uncertain===true||!before||!after)return;
  planState.sliceEvents++;
  if(whole(before.pass_no)!==whole(after.pass_no)||before.run_key!==after.run_key){planState.discontinuity=true;return;}
  const was=countsOf(before),now=countsOf(after);
  if(was!==null&&now!==null&&now>was)planState.sliceConsumed+=now-was;
 };
 const notePlan=pass=>{
  // A pass summary that names its pass but whose open row was never reported (an `already_complete` answer): compare it, never trust it over a reported open.
  if(!planState.opened&&Number.isInteger(pass?.passNo)){planState.opened=true;comparePass(pass.passNo);}
 };
 // The run fact of (P, g) is read at most ONCE, only when the epoch has a reference pass to compare against and no open row of this execution was reported, and only under the established single-operation admission: the
 // statement budget (`admit('entry')`), the wall time left for one operation (`PRODUCER_ATTEMPT_OP_ALLOWANCE_MS`) and the lease left for one unit (`PRODUCER_LEASE_UNIT_BOUND_MS`). Otherwise, and for a failed read or a MISSING run
 // while a reference pass existed (whether that pass was lost is not proven), the plan is UNKNOWN: a transient stop, never a proven within-plan handoff. A genuinely late boundary therefore costs a recoverable stop, not an unbounded read.
 const resolvePlan=async()=>{
  if(planState.opened||planState.discontinuity||planState.unknown)return;
  if(planState.receiptAcks===0&&planState.durable===0)return;
  // No reference pass and no opened plan: there is nothing the consumption could be compared against.
  if(baselinePass()===null)return;
  if(timeLeft()<PRODUCER_ATTEMPT_OP_ALLOWANCE_MS||!leaseOk(PRODUCER_LEASE_UNIT_BOUND_MS)||!admit('entry')){planState.unknown=true;return;}
  try{
   const run=await scope('chain_read',()=>readChainRun(ienv,{programme_run_id:P,input_generation:fence.inputGeneration}));
   const pass=run?whole(run.pass_no):null;
   if(pass===null){planState.unknown=true;return;}
   planState.opened=true;
   comparePass(pass);
  }catch{planState.unknown=true;}
 };
 const admission=async idleCode=>{
  await resolvePlan();
  // Consumption: the counter deltas of acknowledged slice commits inside the reference plan (`onSlice`) plus the sweep settlements the driver reported DIRECTLY (`onSettle`); the completion is the end of the pass, never a hand-off, and is not consumption.
  return handoffAdmission({discontinuity:planState.discontinuity,planUnknown:planState.unknown,consumed:planState.sliceConsumed+planState.settled,receiptAcks:planState.receiptAcks,ambiguous:Boolean(tele?.progress&&(tele.progress.uncertainSlices>0||tele.progress.firstUnknown===true)),idleCode});
 };
 const admit=(op,detail)=>{
  const cost=op==='receipt'?operationCost('receipt')*Math.max(1,Number(detail?.count)||1):operationCost(op,detail);
  const ok=admitOperation({spentCalls:instance.calls,spentStatements:instance.statements,cost,...(Number.isFinite(limitFor(op))?{limitCalls:limitFor(op)}:{})});
  if(ok){
   totals.admitted++;
   if(typeof observe==='function')observe(op,detail,{calls:instance.calls,statements:instance.statements});
  }
  return ok;
 };
// ADR 0238 2.5 revalidation of the successor before a create that is not provably fresh. `expectedGeneration` is PINNED by the caller (the generation of the proven hand-off fence, or of the first pending
// successor a replay observed) and is never re-read from the row, so a row and a published generation that advance together are still `input_changed`. The check: the chain is still `pending` at epoch N+1 with exactly that `owner_instance` and no claim (a claimed successor is an
// OBSERVED claim, which needs no create); the published (P, g) of the chain's input is unchanged; the Film/Person marker is d1/open. The delivery hold is the static `hold === false` that
// this execution already required at its entry (the Producer has no other pause control). Every failure to prove any of this is `{ok:false}`: no create is attempted.
 const successorCheck=(successorEpoch,instanceId,expectedGeneration)=>async()=>{
  const row=await readChain(ienv,P);
  if(row&&row.owner_epoch===successorEpoch&&row.owner_instance===instanceId&&row.owner_state==='active'&&row.claim_nonce)return {ok:true,claimed:true};
  if(!row||row.owner_epoch!==successorEpoch||row.owner_instance!==instanceId||row.owner_state!=='pending'||row.claim_nonce!=null)return {ok:false,reason:'successor_moved'};
  const live=await readPublished(ienv);
  if(Number(row.input_generation)!==expectedGeneration||!live?.ready||live.programmeRunId!==P||Number(live.generation)!==expectedGeneration)return {ok:false,reason:'input_changed'};
  const marker=await readAuthority(ienv);
  if(marker.state!=='open'||marker.r2Allowed===true)return {ok:false,reason:'authority'};
  return {ok:true};
 };
 const handoffResult=(created,successorEpoch,reason)=>{
  if(!created.ok){
   producerEventLog({event:'canonical_producer_handoff_unverified',epoch:successorEpoch,reason:created.reason==='workflow_unavailable'?'workflow_unavailable':created.reason==='create_uncertain'?'create_uncertain':'revalidation_failed'});
   return {state:'handoff_unverified',epoch:successorEpoch,...(reason?{reason}:{})};
  }
  return {state:'handoff',epoch:successorEpoch,...(reason?{reason}:{}),...(created.reason==='claimed'?{verified:'claimed'}:{})};
 };
 const isPendingSuccessor=row=>Boolean(row&&row.owner_epoch===epoch+1&&row.owner_state==='pending'&&row.claim_nonce==null&&row.owner_instance===producerInstanceId(P,epoch+1));
 // The read-only ensure branch, shared by every entry point that may find this epoch's hand-off already committed (the instance prelude, every work callback invocation in the same or in fresh
 // memory, and the body finalizer): attach or observe only, never a claim, a marker, a unit or an epoch advance. The generation is pinned at the first observed pending successor.
 const ensureSuccessor=async row=>{
  markEnd();
  const created=await createInstance(env,row.owner_instance,{programmeRunId:P,epoch:epoch+1},{revalidate:successorCheck(epoch+1,row.owner_instance,Number(row.input_generation)),revalidateFirst:true});
  // The pending successor row proves a COMMITTED hand-off (its CAS may be this execution's earlier one): observed, stored `updated_at`.
  if(created.ok||created.reason==='create_uncertain'||created.reason==='workflow_unavailable')noteEnd({result:created.ok?'handoff':'handoff_unverified',at:row.updated_at,observed:true});
  return created.ok||created.reason==='create_uncertain'||created.reason==='workflow_unavailable'?handoffResult(created,epoch+1):{state:'not_owner'};
 };
 const nonce=await doStep('nonce',async()=>crypto.randomUUID());
 let chain=await readChain(ienv,P);
 // ADR 0238 2.5: a predecessor replayed AFTER its hand-off CAS finds the chain `pending` at epoch + 1 with the deterministic owner instance and no claim. That is the ensure-successor branch
 // (attach only: it never claims and never advances the epoch), before `not_owner`. The create is revalidated before its FIRST try, because this execution did not just commit the hand-off.
 if(isPendingSuccessor(chain))return ensureSuccessor(chain);
 if(!chain||chain.owner_epoch!==epoch)return {state:'not_owner'};
 let published=await readPublished(ienv);
 if(!published?.ready||published.programmeRunId!==P)return {state:'producer_generation_superseded'};
 // The claim event is built INSIDE the cached step from the pending row read before the claim and the row the claim returned, so a replay (fresh memory, cached claim) re-emits the byte-identical event
 // with the same durable timestamps instead of one built from a different pre-read row and a fresh clock. A missing proof gives a null field and `claimObserved`, never an invented time.
 const claimed=await doStep('claim',async()=>{const result=await claimChain(ienv,{programmeRunId:P,epoch,instanceId:producerInstanceId(P,epoch),nonce,generation:Number(published.generation),revision:chain.revision,at:new Date().toISOString(),nowMs:Date.now(),ledger:ledgerStateOf(chain)});
  if(result?.state!=='owned')return result;
  let telemetry=null;try{telemetry=claimEvent({pending:chain,claimed:result.chain});}catch{telemetry=null;}
  return {...result,telemetry};});
 if(claimed.state!=='owned')return {state:'not_owner'};
 chain=claimed.chain;
 const claimedChain=claimed.chain;
 // AIR-772 decision 9: ONE observation record per execution, plain and serialisable (it is cached with the `telemetry` step). Only durable timestamps and facts of this execution's own commits are put in it.
 tele={claimedAt:claimed.telemetry?.claimedAt??null,progress:newProgress(),end:null};
 try{emitTelemetry(claimed.telemetry);}catch{/* telemetry is never part of the work */}
 // ADR 0208 (AIR-594): ONE schema probe per invocation, metered like every other read, before any work. `active` makes every terminal batch of this instance append its
 // outcome row; a proven `absent` schema writes none (today's batches). An unreadable probe writes nothing at all and returns: the claimed lease lapses and the hourly
 // reconcile takes the chain over (the fenced recovery of any failed terminal batch). An inconsistent schema stops the chain on the record (fail_closed), without an outcome row.
 // ADR 0238 2.7: ONE first-cause recorder per work execution, shared with the driver (`params.cause`). The first failure of the execution is the first cause; a later failure (stop, readback, completion) is a bounded follow-up that names the original.
 const cause=createCauseRecorder({epoch,instance:producerInstanceId(P,epoch)});
 let outcomes,outcomeProvenance=false;
 try{const detail=await readOutcomeSchemaDetail(ienv);outcomes=detail.verdict;outcomeProvenance=detail.payload===true;}catch(error){outcomes=error?.code||'producer_outcome_schema_unreadable';diagnoseFailure(error,{phase:'schema',reason:outcomes,recorder:cause});}
 let fence={kind:'chain',programmeRunId:P,epoch,nonce,inputGeneration:Number(chain.input_generation),revision:chain.revision,outcomes:outcomes==='active',outcomeProvenance,ledger:ledgerStateOf(chain)};
 if(outcomes==='producer_outcome_schema_unreadable')return {state:'error',code:outcomes};
 if(outcomes!=='active'&&outcomes!=='absent'){
  return stopWithReadback({...ienv,producerFence:fence},'producer_outcome_schema_invalid');
 }
 let rebases=0;
 let attemptDeadline=Infinity;
 // Replay safety (ADR 0141 D5, AIR-572). The meter lives in this execution only, so a `work` step that runs a SECOND time for the same epoch (a step retry, or an instance
 // replayed with the cached nonce and claim and fresh memory) cannot know what the failed attempt spent or which revision it reached. Such a re-entry never runs the expensive
 // work: it re-reads the chain, refreshes the fence ONLY under the exact owner proof (epoch, nonce, active, same programme run) and stops the chain `producer_work_replayed`
 // (transient), so the existing hourly `recoverChain` relaunches it into a NEW epoch with a fresh budget after its backoff. A re-entry is recognised by the entry marker,
 // in fresh or in the same memory: the first write of every work step renews the lease (`markWorkEntered`), so a chain revision past the claim's proves an earlier attempt. Without that write a failed attempt can only have spent the entry reads, which the first entry charges up front (`CHAIN_COST.entry`). Total per instance: the
 // failed attempt stayed inside its admissions (spent + ceiling + `R_end` within the cap), and each re-entry is booked inside `R_end` at its own ceiling (`CHAIN_COST.replay`, up to `REPLAY_MAX` of them; ADR 0238 2.3), because its own meter is lost.
 const claimRevision=Number(chain.revision);
 const replayed=async scoped=>{
  const row=await readChain(scoped,P);
  if(!row||row.owner_epoch!==epoch||row.claim_nonce!==nonce||row.owner_state!=='active')return {state:'not_owner',replayed:true};
  fence.revision=Number(row.revision);fence.inputGeneration=Number(row.input_generation);
  return stopWithReadback(scoped,'producer_work_replayed');
 };
 const enter=async()=>{
  const scoped={...ienv,producerFence:fence};
  const row=await readChain(scoped,P);
  if(isPendingSuccessor(row))return ensureSuccessor(row);
  if(row&&row.owner_epoch!==epoch)return {state:'not_owner'};
  if(row&&row.owner_epoch===epoch&&row.claim_nonce===nonce&&Number(row.revision)!==claimRevision)return replayed(scoped);
  // ADR 0238 2.1: the entry read may have consumed the allowance; the entry write is a new operation (a replay above is an end path and is not gated).
  if(!timeOk())return yieldTime(scoped);
  instance.calls+=operationCost('entry');instance.statements+=operationCost('entry');
  const marked=await scope('entry',()=>markWorkEntered(scoped,{fence,at:nowIso()}));
  // A refused marker (the route is not open) wrote nothing: this is no entry, no work runs and the lease falls to the takeover.
  if(marked?.state!=='entered')return {state:'dormant',code:'producer_stop_unverified'};
  entered=true;
  return null;
 };
 // The budget ran out at a durable boundary. An instance that made NO durable progress (no unit, sweep settle, completion or reconciled receipt) cannot progress in any instance:
 // its fixed part plus one operation and the end reserve exceed the headroom. That is `producer_budget_infeasible` (fail_closed). Otherwise the successor resumes at the cursor.
 // A hand-off the epoch cap refuses writes nothing in `handoffChain`; the chain is then STOPPED on the record (`producer_chain_epoch_cap`, fail_closed, visible to the monitor)
 // instead of answering a hand-off without a successor and leaving an active chain to a lapsing lease.
 const handOver=async(scoped,reason)=>{
  const revisionBefore=Number(fence.revision);
  const hand=await endHand(scoped,{fence,revision:fence.revision,at:new Date().toISOString(),nowMs:Date.now()});
  if(hand.state==='handed_off'){
   // ADR 0238 2.5: `handoff` means a verified create or attach, or an observed claim of the successor; otherwise the honest result is `handoff_unverified` and the chain stays `pending`
   // at the successor epoch for the lease and the hourly takeover. An uncertain create is retried only for the same deterministic id, after each revalidation (`successorCheck`).
   // The first create keeps the fast path only for a provably fresh pending successor: the CAS answered without uncertainty and its read-back shows the exact pending, unclaimed successor at the
   // generation of this hand-off's fence. Anything else (an uncertain CAS, a moved or already claimed row, an unreadable read-back) is revalidated BEFORE the first create, so a known moved
   // row never triggers a create and a claimed successor is success without one. Not atomic with the platform create: a stale create racing a takeover is rejected by `claimChain`.
   const expected=Number(fence.inputGeneration);
   const row=hand.chain;
   const fresh=!hand.uncertain&&Boolean(row&&row.owner_epoch===hand.epoch&&row.owner_instance===hand.instanceId&&row.owner_state==='pending'&&row.claim_nonce==null&&Number(row.input_generation)===expected);
   const created=await createInstance(env,hand.instanceId,{programmeRunId:P,epoch:hand.epoch},{revalidate:successorCheck(hand.epoch,hand.instanceId,expected),revalidateFirst:!fresh});
   // The time is the hand-off's own only when the row PROVES it: pending, unclaimed, this successor instance and exactly one revision past the row the CAS started from. An already claimed successor's `updated_at` is its claim or renewal time, never the hand-off time.
   const proven=Boolean(row&&row.owner_epoch===hand.epoch&&row.owner_state==='pending'&&row.claim_nonce==null&&row.owner_instance===hand.instanceId&&Number(row.revision)===revisionBefore+1);
   noteEnd({result:created.ok?'handoff':'handoff_unverified',at:proven?row.updated_at:null,observed:hand.uncertain===true});
   // ADR 0238 decision 9: the recovery notice of a streak that credit just reset (the row this execution read and the row the hand-off CAS returned, one revision apart; never part of the hand-off).
   try{if(proven&&chain)emitTelemetry(streakNoticeEvent({before:{...chain,revision:revisionBefore},after:row}));}catch{/* telemetry only */}
   return handoffResult(created,hand.epoch,reason);
  }
  if(hand.state==='stopped'){
   return stopWithReadback(scoped,hand.code);
  }
  return {state:'dormant'};
 };
 // ADR 0238 2.1: the time boundary is not the budget boundary. With acknowledged progress the successor resumes at the cursor (`reason: deadline`); without it the stop is the transient
 // `producer_timeout`, never `producer_budget_infeasible` (reserved for a budget that provably cannot fit) and never a receipt conflict. The stop result is inspected: a skipped answer or
 // a chain that does not show this epoch stopped with this code is never reported as a durable stop (honest `dormant`; the lease and the existing fenced takeover apply). Since ADR 0238 2.4 the stop goes through `stopWithReadback` (bounded retry and readback, `certify`).
 const leaseSummary=(result,obs)=>{
  const tailMs=Number.isFinite(fence.leaseRenewedAtMs)?Math.max(0,Math.round(clock()-fence.leaseRenewedAtMs)):null;
  const gapMax=Math.max(Number.isFinite(fence.leaseGapMaxMs)?Math.round(fence.leaseGapMaxMs):0,tailMs??0);
  const over=cls=>Object.entries(scopes).reduce((sum,[kind,entry])=>sum+(LEASE_SCOPES[kind].cls===cls?entry.over:0),0);
  try{emitTelemetry(epochEndEvent({claimed:claimedChain,obs}));}catch{/* telemetry is never part of the end path */}
  producerEventLog({event:'canonical_producer_lease_summary',epoch,result:typeof result?.state==='string'?result.state.slice(0,24):'unknown',renewals:fence.leaseRenewals||0,boundaryRenewals:lease.boundaryRenewals,
   renewalFailed:lease.renewFailed,renewalGapMaxMs:gapMax,renewalLatencyMaxMs:Math.round(lease.renewLatencyMaxMs),tailMs,
   scopes:Object.fromEntries(Object.entries(scopes).map(([kind,entry])=>[kind,{n:entry.n,failed:entry.failed,maxMs:entry.n?Math.round(entry.maxMs):null,over:entry.over}])),
   phaseOverBound:over('phase'),unitOverBound:over('unit'),gapOverBound:gapMax>CHAIN_LEASE_MS-CHAIN_BOUNDARY_MARGIN_MS-PRODUCER_LEASE_UNIT_BOUND_MS?1:0});
 };
 const timeLeft=()=>attemptDeadline-clock();
 const timeOk=()=>timeLeft()>=PRODUCER_ATTEMPT_PHASE_FLOOR_MS;
 // ADR 0238 2.6. The lease is renewed at PHASE BOUNDARIES only (a renewal cannot interrupt an outstanding call): before a phase the lease left (minus the margin) must cover the assumed phase bound, else
 // one fenced renewal is written first (admitted at the entry-write ceiling, since it is the same single fenced write). A call that returns after its lease lapsed finds the fence moved by a takeover
 // and its write is rejected by the fenced batch, so the late instance ends without writing. Anything the boundary cannot prove (no budget for the renewal) is a normal time/budget yield.
 const leaseLeft=()=>leaseRemainingMs(fence.leaseRenewedAtMs,clock());
 const leaseOk=bound=>leaseLeft()>=bound;
 // Per-epoch AGGREGATES only (ADR 0238 2.6 observation path; no identifiers, no per-unit lines). Every ACTUAL awaited operation scope is timed with try/finally (so a late or failing operation is seen too) under a FIXED
 // kind: the Workflow scopes (entry, chain_read, snapshot, pin, plan, receipt_page, complete_chain) and the driver scopes it reports through `onTiming` (plan2, fingerprint, open, setup, held_read, unit, flush, sweep,
 // coverage, complete). A scope is compared with the ASSUMED bound of its class: phase scopes with the phase bound, `unit`, `sweep`, `coverage` and `complete` with the operation allowance, `flush` with the flush
 // reserve. A scope that never ran has `n: 0` and `maxMs: null`, so "not observed" is never read as "fast". The gap is the longest time between acknowledged renewing writes INCLUDING the tail from the last one to
 // the end of this execution (a late epoch without a second acknowledged renewal is therefore seen). Unscoped: the rebase read and write and the end paths (stop, hand-off), which are reserved separately.
 const lease={boundaryRenewals:0,renewFailed:0,renewLatencyMaxMs:0};
 const scopes=Object.fromEntries(Object.keys(LEASE_SCOPES).map(kind=>[kind,{n:0,failed:0,maxMs:0,over:0}]));
 const noteScope=(kind,ms,ok)=>{
  const entry=scopes[kind];
  if(!entry)return;
  entry.n++;if(!ok)entry.failed++;if(ms>entry.maxMs)entry.maxMs=ms;
  if(ms>LEASE_SCOPES[kind].bound)entry.over++;
 };
 const scope=async(kind,fn)=>{
  const start=clock();let ok=false;
  // ADR 0238 2.7: the real thrown failure of a named scope is classified HERE, where its phase is known; the outer catches then find it already logged (no duplicate, no `step` fallback).
  try{const out=await fn();ok=true;return out;}
  catch(error){diagnoseFailure(error,{phase:kind,recorder:cause});throw error;}
  finally{noteScope(kind,Math.max(0,clock()-start),ok);}
 };
 const onTiming=(kind,ms,ok)=>noteScope(kind,ms,ok!==false);
 // One renewal at most per boundary. The answer is TYPED: `ok` (the next phase may start), `budget` (D5 refused the renewal), `deadline` (the absolute attempt deadline no longer leaves the phase floor, also after
 // the renewal's own await) or `lease` (the renewal was acknowledged but, measured from its build time, the lease left still does not cover the phase bound). A fenced rejection or a refused route is NOT mapped to a
 // recovery cause here: it throws with its own code (the existing failure path certifies `not_owner` or the real authority refusal). There is no loop: nothing is retried when the room cannot be established.
 const renewIfShort=async(scoped,bound=PRODUCER_LEASE_PHASE_BOUND_MS)=>{
  if(leaseOk(bound))return 'ok';
  if(!admit('renew'))return 'budget';
  const leftMs=Math.round(leaseLeft());const t0=clock();
  let renewed;
  try{renewed=await renewChainLease(scoped,{fence,at:nowIso()});}
  catch(error){lease.renewFailed++;throw error;}
  finally{lease.renewLatencyMaxMs=Math.max(lease.renewLatencyMaxMs,clock()-t0);}
  if(renewed?.state!=='renewed'){lease.renewFailed++;throw Object.assign(new Error('film_person_not_open'),{code:'film_person_not_open'});}
  lease.boundaryRenewals++;
  producerEventLog({event:'canonical_producer_lease_renewed',epoch,leaseLeftMs:leftMs});
  // The renewal's await consumed attempt time and lease (its timestamp is the BUILD time, conservative): BOTH bounds are asked again before any next operation is admitted.
  if(!timeOk())return 'deadline';
  if(!leaseOk(bound))return 'lease';
  return 'ok';
 };
 const boundary=async(scoped,ended)=>{
  if(!timeOk())return yieldTime(scoped);
  const answer=await renewIfShort(scoped);
  if(answer==='budget')return yieldBudget(scoped);
  if(answer!=='ok')return yieldTime(scoped);
  return null;
 };
 const drainGate=async scoped=>{
  if(!timeOk())return 'deadline';
  const answer=await renewIfShort(scoped);
  return answer==='lease'?'deadline':answer;
 };
 // ADR 0238 2.1: the time boundary is not the budget boundary. With acknowledged progress the successor resumes at the cursor (`reason: deadline`); without it the stop is the transient
 // `producer_timeout`, never `producer_budget_infeasible` (reserved for a budget that provably cannot fit) and never a receipt conflict. The stop result is inspected: a skipped answer or
 // a chain that does not show this epoch stopped with this code is never reported as a durable stop (honest `dormant`; the lease and the existing fenced takeover apply). Since ADR 0238 2.4 the stop goes through `stopWithReadback` (bounded retry and readback, `certify`).
 const yieldTime=async scoped=>{
  if(newRules()){const verdict=await admission('producer_timeout');return verdict.admit?handOver(scoped,'deadline'):stopWithReadback(scoped,verdict.code);}
  if(!totals.progressed){
   return stopWithReadback(scoped,'producer_timeout');
  }
  return handOver(scoped,'deadline');
 };
 const yieldBudget=async scoped=>{
  // A budget answer given after the time boundary is a time stop, never a false `producer_budget_infeasible`.
  if(!timeOk())return yieldTime(scoped);
  if(newRules()){const verdict=await admission('producer_budget_infeasible');return verdict.admit?handOver(scoped,'budget'):stopWithReadback(scoped,verdict.code);}
  if(!totals.progressed){
   return stopWithReadback(scoped,'producer_budget_infeasible');
  }
  return handOver(scoped,'budget');
 };
 const work=async()=>{
  const meter={calls:0,statements:0,batches:0};
  const scoped=meteredEnv({...ienv,producerFence:fence},meter);
  {const gate=await boundary(scoped,'entry');if(gate)return gate;}
  if(!admit('invocation'))return yieldBudget(scoped);
  const stored=await scope('chain_read',()=>readChain(scoped,P));
  {const gate=await boundary(scoped,'chain_read');if(gate)return gate;}
  const pinned=parseReleasePin(stored?.release_pin);
  let snapRaw;
  const snap=await scope('snapshot',()=>acquireSealedSnapshot(scoped,P,{...(stored?.release_pin?{previousIds:pinned}:{}),onError:error=>{snapRaw=error;}}));
  if(!snap.ok){
   if(snap.code==='producer_input_superseded'||snap.code==='producer_generation_superseded'){
    if(rebases>=CHAIN_REBASE_CAP)return stopWithReadback(scoped,'producer_input_unstable');
    published=await readPublished(ienv);
    {const gate=await boundary(scoped,'rebase_read');if(gate)return gate;}
    const rebased=await rebaseChain(ienv,{fence,revision:fence.revision,generation:Number(published.generation),at:nowIso()});
    if(rebased.state==='rebased'){for(const key of ['leaseRenewedAtMs','leaseGapMaxMs','leaseRenewals'])rebased.fence[key]=fence[key];fence=rebased.fence;rebases++;chain=rebased.chain??chain;planState.refPass=undefined;planState.opened=false;planState.unknown=false;planState.sliceConsumed=0;planState.sliceEvents=0;planState.durable=0;planState.settled=0;planState.receiptAcks=0;planState.discontinuity=false;return work();}
    // `rebaseChain` stops the chain itself at the rebase cap (a committed stop with its readback); any other answer wrote nothing and no stop is claimed.
    if(rebased.state==='stopped')return certify(rebased.chain,'producer_input_unstable')||{state:'dormant',code:'producer_stop_unverified'};
    return {state:'dormant',code:'producer_stop_unverified'};
   }
   // A named identity refusal stops the chain on the record (visible to the monitor) instead of leaving a lease to expire.
   // Any other refusal writes nothing (the lease lapses and the takeover applies): the honest result is `dormant`, not a stop.
   // ADR 0238 2.7: a named terminal snapshot refusal is a first cause too (not the expected supersession above); recorded BEFORE the stop so a failing stop only follows it.
   diagnoseFailure(snapRaw??{code:snap.code},{phase:'snapshot',reason:snap.code,recorder:cause});
   const stopped=typeof snap.code==='string'&&snap.code.startsWith('producer_identity_')?await stopWithReadback(scoped,snap.code):{state:'dormant',code:snap.code};
   return stopped.state==='stopped'||stopped.state==='dormant'?{...stopped,...(snap.refused?{refused:snap.refused,refusedCount:snap.refusedCount}:{})}:stopped;
  }
  fence.inputGeneration=snap.generation;
  {const gate=await boundary(scoped,'snapshot');if(gate)return gate;}
  const passedRun=await scope('repair_read',()=>epgRunForGeneration(scoped,{sourceGeneration:snap.label}).catch(()=>null));
  const alreadyPassed=passedRun?.pass_state==='passed'&&passedRun.applied_generation===snap.label;
  let repairMode=false;
  if(alreadyPassed){
   if(fence.outcomes===true){
    const passedId=outcomeId(P,'passed',snap.generation);
    const outcomeRow=passedId?await scope('repair_outcome',()=>one(database(scoped),'SELECT id FROM canonical_producer_outcome WHERE id=?',[passedId]).catch(()=>null)):null;
    repairMode=!!outcomeRow;
   }else repairMode=true;
  }
  if(repairMode){
   {const gate=await boundary(scoped,'pin');if(gate)return gate;}
   const at=nowIso();
   return runIdentityRepair(scoped,{
    snap,fence,at,P,epoch,chain,
    noteEnd,
    stopWithReadback:code=>stopWithReadback(scoped,code),
    completeRepair:()=>scope('complete_chain',()=>completeRepairChain(scoped,{fence,revision:fence.revision,at:nowIso()})),
   });
  }
  if(!stored?.release_pin){
   // `pinChainReleases` advances `fence.revision` IN PLACE. The fence must stay the SAME object that `scoped.producerFence` holds: every slice commit renews the lease through that object
   // and moves its revision, so a copy made here would fall behind and the later stop or hand-off would lose its revision CAS (production 24 Nov 2026, epoch 1: `producer_cas_lost`).
   const pinnedAt=await scope('pin',()=>pinChainReleases(scoped,{fence,revision:fence.revision,departed:snap.departed,at:nowIso()}));
   if(pinnedAt.chain)chain=pinnedAt.chain;
  }
  {const gate=await boundary(scoped,'pin');if(gate)return gate;}
  const at=nowIso();
  const passParams={
   runId:snap.label,sourceGeneration:snap.label,at,films:snap.films,departed:snap.departed,
   persons:snap.persons,credits:snap.credits,personRows:snap.personRows,
   identityRefused:snap.identityRefused||[],identityWitness:watchlistSourceIds(snap.watchlist,snap.members),
   sliceSize:CHAIN_SLICE_SIZE,maxSlicesPerRun:CHAIN_MAX_SLICES,sliceDeadlineMs:CHAIN_SLICE_DEADLINE_MS,clock,cause,deadlineAt:attemptDeadline-PRODUCER_ATTEMPT_FLUSH_RESERVE_MS-PRODUCER_ATTEMPT_OP_ALLOWANCE_MS,phaseDeadlineAt:attemptDeadline-PRODUCER_ATTEMPT_PHASE_FLOOR_MS,now:nowIso,onTiming,leaseGate:()=>leaseOk(PRODUCER_LEASE_UNIT_BOUND_MS),leasePhaseGate:()=>leaseOk(PRODUCER_LEASE_PHASE_BOUND_MS),
   prerequisites:async({code,id}={})=>LOCAL_IDENTITY.has(code)?identityPrereqSnapshot(scoped,id):{},generationOrder,inputProvenance:{complete:true,committed:true,sealed:true,publishedGeneration:snap.label},
  };
  {const gate=await boundary(scoped,'plan_params');if(gate)return gate;}
  const plan=await scope('plan',()=>buildEpgPlan(scoped,passParams));
  {const gate=await boundary(scoped,'plan');if(gate)return gate;}
  let drained;
  const reconciled=()=>{totals.progressed=true;if(tele)tele.progress.durableAcks=Math.min(tele.progress.durableAcks+1,100000);};
  const receiptAck=()=>{planState.receiptAcks++;reconciled();};
  // A durable commit of the driver (a slice, a sweep settlement, the completion): progress of the pass, counted apart from the receipts so that slice and settlement are told from a receipt settlement.
  const durableAck=()=>{planState.durable++;reconciled();};
  try{drained=await drainEpgReceipts(scoped,plan,fence,admit,receiptAck,()=>drainGate(scoped),scope);}
  catch(error){
   diagnoseFailure(error,{phase:'receipt',recorder:cause});
   const code=error?.code||'receipt_state_conflict';
   return stopWithReadback(scoped,code);
  }
  if(drained?.yield===true){totals.invocations++;return drained.deadline===true?yieldTime(scoped):yieldBudget(scoped);}
  {const gate=await boundary(scoped,'receipts');if(gate)return gate;}
  const owed=composeOwedPass(scoped,{
   listed:watchlistSourceIds(snap.watchlist,snap.members),
   now:nowIso,order:generationOrder,admit,clock,deadlineAt:passParams.deadlineAt,leaseGate:passParams.leaseGate,
   plan,fence,drainAdmit:admit,receiptAck,drainGate:()=>drainGate(scoped),drainTime:scope,
  });
  const pass=await runEpgProducerPass(scoped,{
   ...passParams,
   admit,
   applyOptions:{requireExisting:true},
   retainOwn:owed.retainOwn,
   // Durable progress is ACKNOWLEDGED progress: a committed slice, a committed settle, a committed completion (the driver calls this after each commit succeeded).
   onDurable:durableAck,
   onSettle:()=>{planState.settled++;},
   onOpen:({run})=>noteOpen(run,snap.label),
   onSlice:slice=>{if(tele)noteSlice(tele.progress,slice);noteSliceDelta(slice);},
   onComplete:({run})=>{
    if(tele&&typeof run?.completed_at==='string')noteEnd({result:'complete',at:run.completed_at,observed:false});
    // The acknowledged completion (the run and the chain complete in ONE atomic commit): the streak this epoch CLAIMED is the one that completed, so its recovery observation is built from the claimed row alone. No readback; a lost observation is not recoverable from the log.
    try{if(chain&&Number(chain.owner_epoch)===epoch&&typeof run?.completed_at==='string')emitTelemetry(streakNoticeEvent({before:chain,after:{...chain,owner_state:'complete'}}));}catch{/* telemetry only */}
   },
   beforePassComplete:owed.beforePassComplete,
  });
  totals.invocations++;totals.calls+=meter.calls;totals.statements+=meter.statements;
  notePlan(pass);
  totals.maxCalls=Math.max(totals.maxCalls,meter.calls);totals.maxStatements=Math.max(totals.maxStatements,meter.statements);
  if(pass.state==='already_complete'){
   {const gate=await boundary(scoped,'pass');if(gate)return gate;}
   const row=await scope('chain_read',()=>readChain(scoped,P));
   if(row?.owner_state==='complete'){if(row.owner_epoch===epoch)noteEnd({result:'complete',at:row.updated_at,observed:true});return {state:'complete',pass};}
   {const gate=await boundary(scoped,'complete_read');if(gate)return gate;}
   try{const done=await scope('complete_chain',()=>completeChain(scoped,{fence,revision:fence.revision,at:nowIso()}));if(done?.chain?.owner_state==='complete'&&done.chain.owner_epoch===epoch){noteEnd({result:'complete',at:done.chain.updated_at,observed:false});try{if(chain)emitTelemetry(streakNoticeEvent({before:chain,after:done.chain}));}catch{/* telemetry only */}}}
   catch(error){
    diagnoseFailure(error,{phase:'complete',recorder:cause});
    const code=error?.code||'producer_not_owner';
    return {...(await stopWithReadback(scoped,code)),pass};
   }
   return {state:'complete',pass};
  }
  if(pass.state==='complete')return {state:'complete',pass};
  if(pass.state==='skipped')return {state:'dormant',pass};
  if(pass.state==='stopped'||pass.state==='error'){
   return {...(await stopWithReadback(scoped,pass.code||'unclassified')),pass};
  }
  // Any resumable partial answer given after the time boundary (a deadline, a sweep that timed out, a budget refusal that raced it) is a time stop, checked BEFORE the budget fallback.
  if(pass.state==='partial'&&!timeOk())return yieldTime(scoped);
  if(pass.state==='partial'&&(pass.reason==='budget'||pass.detail==='budget'))return yieldBudget(scoped);
  const decision=successorDecision({spentCalls:instance.calls,spentStatements:instance.statements,estimateCalls:totals.maxCalls||CHAIN_FLOOR_D1_CALLS,estimateStatements:totals.maxStatements||CHAIN_FLOOR_D1_STATEMENTS,...(Number.isFinite(limitCalls)?{limitCalls}:{})});
  if(decision.reason==='producer_budget_infeasible'){
   // Genuinely infeasible only without consumption, ambiguity or an unknown plan (ADR 0238 3.4): otherwise the same admission contract as every other budget exit.
   if(newRules()){const verdict=await admission('producer_budget_infeasible');return verdict.admit?handOver(scoped,'budget'):stopWithReadback(scoped,verdict.code);}
   return stopWithReadback(scoped,'producer_budget_infeasible');
  }
  if(!decision.continue){
   if(newRules()){const verdict=await admission('producer_no_progress');return verdict.admit?handOver(scoped):stopWithReadback(scoped,verdict.code);}
   return handOver(scoped);
  }
  return work();
 };
 // The attempt clock starts at the entry of the platform callback, before the entry read, not after it.
 // ADR 0238 2.4: an error thrown inside the work callback returns a typed, serialisable failure (so the platform does not retry a step that already knows its cause) and the stop runs HERE,
// in the instance body, outside the timed step. A rejection of the awaited step itself (a platform timeout, exhausted retries, any failure outside the callback) takes the same path.
// The failure path first reads the chain (`verify`): it refreshes the revision after durable progress and writes nothing when this epoch, nonce or authority is gone.
// The recorded cause is the classified code of the error, whatever its recovery class (fail_closed, terminal, authority and transient codes keep their own class); only a genuinely
// unclassified error takes the existing `film_person_unavailable` fallback (a transient stop).
 const failureCause=error=>{
  const code=classifyProducerError(error).code;
  return code!=='unclassified'?code:'film_person_unavailable';
 };
 const endFailure=async stoppedBy=>stopWithReadback({...ienv,producerFence:fence},stoppedBy,{verify:true,finalizer:true});
 let outcome;
 // The observation record travels WITH the existing work step result (no extra platform step or state): `telemetryObs` is a small plain object, stripped before the result is used. A cached work result keeps the
 // observation of the execution that produced it; a result without it (an older cached step, a platform rejection) falls back to the memory of this execution, whose absent facts are null.
 const carry=value=>value&&typeof value==='object'&&!Array.isArray(value)?{...value,telemetryObs:{...tele,progress:{...tele.progress},end:tele.end?{...tele.end}:null}}:value;
 try{
  outcome=await doStep('work',async()=>{entered=false;attemptDeadline=clock()+PRODUCER_STEP_TIMEOUT_MS-PRODUCER_ATTEMPT_SAFETY_MS;if(tele.progress.attemptStartedAt===null)tele.progress.attemptStartedAt=nowIso();try{const gate=await enter();if(gate)return carry(gate);tele.progress.workObserved=true;return carry(await work());}catch(error){diagnoseFailure(error,{phase:'step',recorder:cause});return carry({producerStepFailed:true,stoppedBy:failureCause(error)});}});
 }catch(error){diagnoseFailure(error,{phase:'step',recorder:cause});outcome={producerStepFailed:true,stoppedBy:failureCause(error)};}
 let workObs=null;
 if(outcome&&typeof outcome==='object'&&'telemetryObs' in outcome){const {telemetryObs,...rest}=outcome;workObs=telemetryObs&&typeof telemetryObs==='object'&&telemetryObs.progress&&typeof telemetryObs.progress==='object'?telemetryObs:null;outcome=rest;}
 const result=outcome?.producerStepFailed===true?await endFailure(outcome.stoppedBy):outcome;
 // The end observed in THIS memory (a stop or a hand-off made by the body) wins; otherwise the end cached with the work result (a replay of a cached work step).
 const obs=workObs?{...workObs,end:tele.end??workObs.end??null}:tele;
 leaseSummary(result,obs);
 if(typeof observe==='function')observe('end',null,{calls:instance.calls,statements:instance.statements});
 // A stop or a completion just committed its outcome row: publish it now. Outside the instance meter; the hourly drains retry.
 if(fence.outcomes===true&&(result?.state==='stopped'||result?.state==='complete'))await publishOutcomes(env,{nowMs:clock(),fresh:true});
 return result;
}

export async function retryEpgProducerResultsFenced(env,params){
 const published=await readPublished(env);
 if(!published?.ready)return {state:'error',code:'producer_generation_superseded'};
 const fence={kind:'retry',programmeRunId:published.programmeRunId,inputGeneration:Number(published.generation)};
 requireFence(fence,['retry']);
 const scoped={...env,producerFence:fence};
 let listed=[];
 try{listed=watchlistSourceIds(await readDocument(env,published.programmeRunId,'watchlist'),await readMembers(env,published.programmeRunId,'watchlist'));}
 catch(error){return {state:'error',code:error?.code||'published_epg_unavailable'};}
 const bindings=owedRetryBindings(scoped,{
  listed,now:typeof params?.now==='function'?params.now:()=>new Date().toISOString(),order:generationOrder,
  ...(typeof params?.admit==='function'?{admit:params.admit}:{}),
  ...(typeof params?.clock==='function'?{clock:params.clock}:{}),
  ...(Number.isFinite(params?.deadlineAt)?{deadlineAt:params.deadlineAt}:{}),
  ...(typeof params?.leaseGate==='function'?{leaseGate:params.leaseGate}:{}),
 });
 return retryEpgProducerResults(scoped,{
  ...params,sourceGeneration:snapshotLabel(published.programmeRunId,published.generation),...bindings,
  beforeDue:bindings.beforeDue,retainOwn:bindings.retainOwn,
  applyOptions:{...(params?.applyOptions&&typeof params.applyOptions==='object'&&!Array.isArray(params.applyOptions)?params.applyOptions:{}),requireExisting:true},
 });
}

export {readCanonicalFreshness,CHAIN_LEASE_MS,CHAIN_BOUNDARY_MARGIN_MS};
