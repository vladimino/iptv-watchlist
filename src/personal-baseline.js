// AIR-838 (ADR 0246 node I3). The manifest-bound baseline DRY RUN: a pure, read-only planner over a FROZEN export of the
// legacy Personal documents and the Film-domain claims. OFFLINE and INERT: no I/O, no database handle, no clock, no
// network, no environment; nothing in the Worker imports this module and nothing writes through it. The only entry
// points are this planner and the offline CLI in scripts/personal-baseline-dry-run.mjs, which reads one local JSON
// file and prints the plan. A production execution (exporting the frozen bundle, G2 import, G3 catch-up and flip) is
// owner-gated work this module does not perform and does not authorize.
//
// Input contract (one bundle object; every section is pinned by SHA-256 in the manifest, computed over canonical JSON):
//   manifest:  {id, complete:true, frozenAt, documents:[{key, sha256}]}  -- every provided section MUST be pinned,
//              every pin MUST name a provided section, and `complete` must be true; anything else refuses whole.
//   documents.links:        the legacy alias index {alias: factKey} (or null for an empty index)
//   documents.records:      [{factKey, record}] -- the frozen fact documents, record shaped as the legacy store writes
//   documents.claims:       [{filmId, scheme, value, trusted, conflicting}] -- frozen Film-domain external-id rows
//   documents.filmsListScan:{scanId, observedAt, total?, films:{lid: rating|null}} or null -- the films-list summary
//   documents.diaryHistory:{entries:{key: entry}} or null -- the frozen Diary history document
//   documents.conflicts:    the legacy conflicts document or null -- inventoried only, never identity proof
// Every section key must be declared (null only where known-absent is meaningful); required sections may not be null.
//   documents.watchlist:    {pointer:{snapshotId,version,memberLids?}|null, snapshots:[{snapshotId,version,observedAt}],
//                            members:[{snapshotId,lid}], changes:[{snapshotId,kind,lid}],
//                            ledger:[{lid,state}]} -- the frozen Watchlist witnesses of ADR 0246 decision 7.1
//   documents.reassignments:{ledger:[], items:[], displaced:[], currentFacts:[{filmId,table:'fact'|'floor',kind,sourceKey,observationId,rev}]} or null
//              of an already-converted target, classified read-only (the I1 reassignment writer executes; this plans).
//
// Identity is consumed, never resolved: a record is attributed only through trusted, non-conflicting Film claims on its
// own ids (ADR 0241 proof, including S9/S10 outcomes when present as claim rows). Titles, slugs and every other field
// are ignored. No claim means pending; competing or conflicting claims mean conflict; nothing is guessed or minted.
// A legacy inferred pair (`identity` on the record or an `inferredPairs` entry naming it, unreadable provenance
// included) never bridges attribution from one id to the other, and neither does an id supplied only by the alias
// index rather than stated on the record; attribution by a claim on the observation's own source scheme stands.
//
// Accounting (each identity is exact and self-checked before the plan returns):
//   personal observations: input = attributed + duplicate + pending + conflict + excluded(with reason), where an input
//     occurrence is one rating/watched observation of a record or one floor observation derived from the films-list
//     scan exactly as the legacy summary derivation derives it. Watchlist-kind observations are Watchlist inputs.
//   watchlist seed:        occurrences = seeded + duplicate + excluded over the known durable source keys, in the
//     ADR 0246 seed order (legacy facts, retained members, usable retained changes, current pointer members, ledger).
//     Unobserved prehistory is reported separately and is never counted as an input.
// Ordering is the retained comparator of the legacy store, imported unchanged through the I1 module; this file adds no
// ordering of its own. Bounds: one in-memory pass over the frozen bundle (records and scan/Dairy entries are refused
// above 250_000, observation occurrences above 2_000_000) so a mistyped export fails loudly instead of exhausting
// memory; the measured offline sizes are recorded in the AIR-838 evidence, not promised here.
import {compareObservations,observe,validValue,SOURCE_RANK} from './personal-facts.js';
import {normalizeLegacyFact,canonicalLegacyInventory,legacyInventoryIdentity} from './watchlist-listing-evidence.js';

export const BASELINE_VERSION=1;
export class PersonalBaselineError extends Error{
 constructor(code,detail){super(detail?code+': '+detail:code);this.name='PersonalBaselineError';this.code=code;if(detail!==undefined)this.detail=detail;}
}
const refuse=(code,detail)=>new PersonalBaselineError(code,detail);
const text=(a,b)=>(a<b?-1:a>b?1:0);
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const byKeys=list=>list.sort((x,y)=>text(x.key,y.key));
// The planner's row orders, exported so that the import package and the baseline recovery (readback rows -> package commitment) order rows identically.
export const FACT_ORDER=(a,b)=>text(a.filmId,b.filmId)||text(a.kind,b.kind);
export const HISTORY_ORDER=(a,b)=>text(a.filmId,b.filmId)||text(a.recordedAt,b.recordedAt)||text(a.eventId,b.eventId);
export const LINEAGE_ORDER=(a,b)=>text(a.legacyKey,b.legacyKey);

// Canonical JSON: object keys sorted at every depth, arrays in order. The digest of a frozen section and the plan
// digest are both taken over this form, so input ordering inside maps never changes a digest (replay property).
export function canonicalJson(value){
 if(value===null||value===undefined)return 'null';
 if(Array.isArray(value))return '['+value.map(canonicalJson).join(',')+']';
 if(typeof value==='object')return '{'+Object.keys(value).sort(text).map(key=>JSON.stringify(key)+':'+canonicalJson(value[key])).join(',')+'}';
 return JSON.stringify(value);
}
export async function sectionDigest(value){
 const bytes=new TextEncoder().encode(canonicalJson(value??null));
 return [...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
}

const HEX64=/^[0-9a-f]{64}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const TMDB=/^[1-9]\d{0,11}$/;
const FILM_ID=/^film:[^\s]{1,190}$/;
const LEGACY_KEY=/^(?:tmdb-[1-9]\d{0,11}|lb-[A-Za-z0-9_-]{1,80})$/;
const DAY=/^\d{4}-\d{2}-\d{2}$/;
const SECTIONS=['links','records','claims','filmsListScan','diaryHistory','conflicts','watchlist','reassignments'];
const REQUIRED_SECTIONS=['links','records','claims','watchlist'];
const KINDS=['rating','watched'];
const MAX_RECORDS=250000,MAX_OCCURRENCES=2000000;

const validObservation=(kind,o)=>{
 if(!isObject(o))return false;
 if(!validValue(kind,o.value))return false;
 if(typeof o.observedAt!=='string'||!ISO.test(o.observedAt)||Number.isNaN(Date.parse(o.observedAt)))return false;
 if(typeof o.source!=='string'||!Object.hasOwn(SOURCE_RANK,o.source))return false;
 if(typeof o.observationId!=='string'||!HEX64.test(o.observationId))return false;
 if(o.sourceRef!=null&&(typeof o.sourceRef!=='string'||!o.sourceRef.length||o.sourceRef.length>200))return false;
 if(o.ingestedAt!=null&&(o.source!=='letterboxd_diary'||typeof o.ingestedAt!=='string'||!ISO.test(o.ingestedAt)||Number.isNaN(Date.parse(o.ingestedAt))))return false;
 if(o.effectiveOn!=null&&(typeof o.effectiveOn!=='string'||!o.effectiveOn.length||o.effectiveOn.length>40))return false;
 return true;
};
const obsView=o=>({value:o.value,observedAt:o.observedAt,source:o.source,sourceRef:o.sourceRef??null,observationId:o.observationId,effectiveOn:o.effectiveOn??null,...(o.ingestedAt?{ingestedAt:o.ingestedAt}:{})});
const cloneJson=value=>{try{return value===undefined?null:JSON.parse(JSON.stringify(value));}catch{return null;}};
// Same derivation as the legacy films-list summary: the floor observation of one lid, hashed over its fact key.
const floorObservation=async(factKey,fact,value,scan)=>({...await observe({factKey,fact,value,observedAt:scan.observedAt,source:'letterboxd_films_list',sourceRef:scan.scanId}),sourceRef:scan.scanId});

// The shared manifest digest: the canonical-JSON SHA-256 over the WHOLE manifest (id, completeness flag, freeze instant, every section pin and the freeze provenance). It is the
// definition of `manifestDigest(bundle)` in src/personal-baseline-freeze.js (AIR-902, `sectionDigest(bundle.manifest)`), asserted equal by tests/watchlist-listing-operator.mjs; it lives
// here because that module imports this one.
export const manifestDigest=manifest=>sectionDigest(manifest);
async function checkManifest(bundle){
 if(!isObject(bundle))throw refuse('invalid_bundle','bundle');
 const {manifest,documents}=bundle;
 if(!isObject(manifest)||typeof manifest.id!=='string'||!manifest.id.length||manifest.id.length>200)throw refuse('manifest_incomplete','manifest id');
 if(manifest.complete!==true)throw refuse('manifest_incomplete','complete is not true');
 if(typeof manifest.frozenAt!=='string'||!ISO.test(manifest.frozenAt))throw refuse('manifest_incomplete','frozenAt');
 if(!Array.isArray(manifest.documents))throw refuse('manifest_incomplete','documents pins');
 if(!isObject(documents))throw refuse('manifest_incomplete','documents');
 for(const key of REQUIRED_SECTIONS)if(!(key in documents)||documents[key]===undefined)throw refuse('manifest_incomplete','section '+key);
 for(const key of REQUIRED_SECTIONS)if(documents[key]===null)throw refuse('manifest_incomplete','section '+key+' is null');
 for(const key of SECTIONS)if(!(key in documents)||documents[key]===undefined)throw refuse('manifest_incomplete','section '+key+' absent (declare it explicitly, null when known-absent)');
 const pins=new Map();
 for(const pin of manifest.documents){
  if(!isObject(pin)||!SECTIONS.includes(pin.key)||typeof pin.sha256!=='string'||!HEX64.test(pin.sha256))throw refuse('manifest_inconsistent','pin shape');
  if(pins.has(pin.key))throw refuse('manifest_inconsistent','duplicate pin '+pin.key);
  pins.set(pin.key,pin.sha256);
 }
 for(const key of SECTIONS){
  const provided=key in documents&&documents[key]!==undefined;
  if(provided&&!pins.has(key))throw refuse('manifest_unpinned',key);
  if(!provided&&pins.has(key))throw refuse('manifest_incomplete','pinned section absent '+key);
 }
 for(const [key,sha] of pins){
  const digest=await sectionDigest(documents[key]??null);
  if(digest!==sha)throw refuse('manifest_digest_mismatch',key);
 }
 return {manifest,documents};
}

function checkClaims(claims){
 if(!Array.isArray(claims))throw refuse('manifest_inconsistent','claims is not a list');
 const byId=new Map(),rows=new Set(),trustedTmdbByFilm=new Map();
 for(const row of claims){
  if(!isObject(row)||typeof row.filmId!=='string'||!FILM_ID.test(row.filmId)||!['letterboxd','tmdb'].includes(row.scheme)||typeof row.value!=='string'||!row.value.length||row.value.length>100)throw refuse('manifest_inconsistent','claim row');
  if(![0,1].includes(Number(row.trusted))||![0,1].includes(Number(row.conflicting))||typeof row.trusted==='boolean'||typeof row.conflicting==='boolean')throw refuse('manifest_inconsistent','claim flags');
  const id=row.scheme+':'+row.value,rowKey=row.filmId+'|'+id;
  if(rows.has(rowKey))throw refuse('manifest_inconsistent','duplicate claim '+rowKey);
  rows.add(rowKey);
  if(!byId.has(id))byId.set(id,{trusted:new Set(),conflicting:new Set()});
  const entry=byId.get(id);
  if(Number(row.trusted)===1&&Number(row.conflicting)===0){
   entry.trusted.add(row.filmId);
   if(row.scheme==='tmdb'){if(!trustedTmdbByFilm.has(row.filmId))trustedTmdbByFilm.set(row.filmId,new Set());trustedTmdbByFilm.get(row.filmId).add(row.value);}
  }
  if(Number(row.conflicting)===1)entry.conflicting.add(row.filmId);
 }
 // Attribution from claimed ids alone: trusted gives the candidate Films, any conflicting row poisons the id.
 const attribute=({lid=null,tmdb=null})=>{
  const films=new Set();
  for(const [scheme,value] of [['letterboxd',lid],['tmdb',tmdb]]){
   if(value==null)continue;
   const entry=byId.get(scheme+':'+value);
   if(!entry)continue;
   if(entry.conflicting.size)return {status:'conflict',reason:'conflicting_claim'};
   for(const film of entry.trusted)films.add(film);
  }
  if(films.size>1)return {status:'conflict',reason:'competing_claims'};
  if(films.size===1)return {status:'attributed',filmId:[...films][0]};
  return {status:'pending',reason:'unattributed'};
 };
 const trustedFilmsOf=(scheme,value)=>{const e=byId.get(scheme+':'+value);return e?[...e.trusted].sort(text):[];};
 const trustedTmdbOf=filmId=>[...(trustedTmdbByFilm.get(filmId)??[])].sort(text);
 return {attribute,trustedFilmsOf,trustedTmdbOf};
}

const sourceKeyOfLegacy=key=>key.startsWith('lb-')?'letterboxd:'+key.slice(3):key.startsWith('tmdb-')?'tmdb:'+key.slice(5):null;
const idsOfFactKey=key=>key.startsWith('lb-')?{lid:key.slice(3),tmdb:null}:key.startsWith('tmdb-')?{lid:null,tmdb:key.slice(5)}:{lid:null,tmdb:null};

// `legacyInventory:true` (AIR-901) additionally returns the frozen legacy Watchlist facts the G2 seed consumes, with their pinned identity digest
// (src/watchlist-listing-evidence.js), as a property OUTSIDE the plan digest: the plan, its digest and its accounting are unchanged. It is the one
// definition of the legacy inventory; the listing-evidence operator never re-derives it.
export async function planPersonalBaseline(bundle,{legacyInventory=false}={}){
 const {manifest,documents}=await checkManifest(bundle);
 const claims=checkClaims(documents.claims??null);
 const excluded=[];
 const exclude=(area,reason,subject)=>{excluded.push({area,reason,subject});};

 // ---- links index: aliases are identity evidence only when they agree with the record they name ----
 const links=documents.links??{};
 if(!isObject(links))throw refuse('manifest_inconsistent','links is not an object');
 for(const [alias,target] of Object.entries(links))if(typeof target!=='string'||!target.length)throw refuse('manifest_inconsistent','links target');
 const aliasIdsByRecord=new Map(),aliasStats={total:0,ok:0,excluded:0},aliasVerdict=new Set();
 const aliasExclude=(alias,reason)=>{aliasStats.excluded++;aliasVerdict.add(alias);exclude('alias',reason,alias);};

 // ---- records ----
 const recordEntries=documents.records??[];
 if(!Array.isArray(recordEntries))throw refuse('manifest_inconsistent','records is not a list');
 if(recordEntries.length>MAX_RECORDS)throw refuse('input_too_large','records');
 const records=new Map();
 for(const entry of recordEntries){
  if(!isObject(entry)||typeof entry.factKey!=='string'||!entry.factKey.length||entry.factKey.length>100)throw refuse('manifest_inconsistent','record entry');
  if(records.has(entry.factKey))throw refuse('manifest_inconsistent','duplicate factKey '+entry.factKey);
  if(!isObject(entry.record))throw refuse('manifest_inconsistent','record payload for '+entry.factKey);
  records.set(entry.factKey,entry.record);
 }
 for(const [alias,target] of Object.entries(links).sort(([a],[b])=>text(a,b))){
  aliasStats.total++;
  const match=/^(letterboxd|tmdb):(.+)$/.exec(alias);
  if(!match||(match[1]==='letterboxd'&&!LID.test(match[2]))||(match[1]==='tmdb'&&!TMDB.test(match[2]))){aliasExclude(alias,'invalid_alias');continue;}
  if(!records.has(target)){aliasExclude(alias,'alias_without_record');continue;}
  if(!aliasIdsByRecord.has(target))aliasIdsByRecord.set(target,{lid:null,tmdb:null,conflict:false});
  const acc=aliasIdsByRecord.get(target),scheme=match[1]==='letterboxd'?'lid':'tmdb';
  if(acc[scheme]&&acc[scheme]!==match[2])acc.conflict=true;else acc[scheme]=match[2];
 }
 const recordInfo=new Map();
 for(const factKey of [...records.keys()].sort(text)){
  const record=records.get(factKey);
  if(record.links!==undefined&&!isObject(record.links))throw refuse('manifest_inconsistent','record links for '+factKey);
  if(record.ratingHistory!==undefined&&!Array.isArray(record.ratingHistory))throw refuse('manifest_inconsistent','record ratingHistory for '+factKey);
  const linksOf=record.links??{};
  const fromKey=idsOfFactKey(factKey),aliasIds=aliasIdsByRecord.get(factKey);
  const lidRaw=linksOf.letterboxd??aliasIds?.lid??fromKey.lid??null;
  const tmdbRaw=linksOf.tmdb!=null?String(linksOf.tmdb):aliasIds?.tmdb??fromKey.tmdb??null;
  let problem=null;
  if(!LEGACY_KEY.test(factKey))problem='invalid_fact_key';
  else if(lidRaw!=null&&!LID.test(String(lidRaw)))problem='invalid_letterboxd_id';
  else if(tmdbRaw!=null&&!TMDB.test(String(tmdbRaw)))problem='invalid_tmdb_id';
  else if(aliasIds?.conflict)problem='alias_id_conflict';
  else if(aliasIds&&lidRaw!=null&&aliasIds.lid&&String(lidRaw)!==aliasIds.lid)problem='alias_record_mismatch';
  else if(aliasIds&&tmdbRaw!=null&&aliasIds.tmdb&&String(tmdbRaw)!==aliasIds.tmdb)problem='alias_record_mismatch';
  const lid=lidRaw!=null&&LID.test(String(lidRaw))?String(lidRaw):null;
  const tmdb=tmdbRaw!=null&&TMDB.test(String(tmdbRaw))?String(tmdbRaw):null;
  // Inferred-pair provenance, exactly as the legacy claim planner reads it: `identity` on the record, or an
  // `inferredPairs` entry naming this exact pair, is a title/year linkage, never proof (ADR 0104/0184/0241);
  // an unreadable list or entry fails closed. Such a pair may not bridge attribution from one id to the other.
  let pairProblem=null;
  if(record.identity!=null)pairProblem='inferred_pair_unverified';
  else if(record.inferredPairs!==undefined){
   if(!Array.isArray(record.inferredPairs))pairProblem='unreadable_inferred_provenance';
   else for(const entry of record.inferredPairs){
    const readable=isObject(entry)&&typeof entry.letterboxd==='string'&&entry.tmdb!=null;
    if(!readable){pairProblem='unreadable_inferred_provenance';break;}
    if(lid&&tmdb&&entry.letterboxd===lid&&String(entry.tmdb)===tmdb)pairProblem='inferred_pair_unverified';
   }
  }
  const statedOnRecord={lid:lid!=null&&linksOf.letterboxd!=null&&String(linksOf.letterboxd)===lid,tmdb:tmdb!=null&&linksOf.tmdb!=null&&String(linksOf.tmdb)===tmdb};
  let attribution=problem?{status:'excluded',reason:problem}:claims.attribute({lid,tmdb});
  if(!problem&&attribution.status==='attributed'){
   // Attribution must be by a claim on the observation's own source scheme, stated on the record itself or in
   // its document key (never derived solely from an alias-index value), or across a verified bridge: the record
   // states both ids, both alias-index entries name this record, and no inferred mark touches the pair.
   const sourceScheme=lid?'letterboxd':'tmdb';
   const directStated=lid?statedOnRecord.lid||fromKey.lid===lid:statedOnRecord.tmdb||fromKey.tmdb===tmdb;
   const direct=directStated&&claims.trustedFilmsOf(sourceScheme,sourceScheme==='letterboxd'?lid:tmdb).includes(attribution.filmId);
   if(!direct){
    if(pairProblem)attribution={status:'pending',reason:pairProblem};
    else if(lid&&tmdb&&!(statedOnRecord.lid&&statedOnRecord.tmdb))attribution={status:'pending',reason:'alias_only_bridge_unverified'};
    else if(lid&&tmdb&&!(links['letterboxd:'+lid]===factKey&&links['tmdb:'+tmdb]===factKey))attribution={status:'pending',reason:'bridge_index_disagreement'};
    else if(!lid&&!directStated)attribution={status:'pending',reason:'alias_only_source_identity'};
   }
  }
  recordInfo.set(factKey,{factKey,record,lid,tmdb,attribution,pairProblem,statedOnRecord,sourceKey:lid?'letterboxd:'+lid:tmdb?'tmdb:'+tmdb:sourceKeyOfLegacy(factKey)});
 }
 // An alias is usable only when its record is usable; count the mismatch outcomes against the alias accounting too.
 for(const alias of Object.keys(links)){
  if(aliasVerdict.has(alias))continue;
  const target=links[alias],info=recordInfo.get(target);
  if(!info){aliasVerdict.add(alias);continue;} // already excluded as without record (or invalid alias)
  aliasVerdict.add(alias);
  if(info.attribution.status==='excluded'){aliasExclude(alias,info.attribution.reason);}
  else aliasStats.ok++;
 }

 // ---- observation candidates (records first, then floors; duplicates keep the record occurrence) ----
 const candidates=[],invalidOccurrences=[];
 const pushCandidate=c=>{candidates.push(c);if(candidates.length>MAX_OCCURRENCES)throw refuse('input_too_large','observation occurrences');};
 for(const factKey of [...recordInfo.keys()].sort(text)){
  const info=recordInfo.get(factKey);
  for(const kind of KINDS){
   const raw=info.record[kind];
   if(raw===undefined||raw===null)continue;
   if(info.attribution.status==='excluded'){invalidOccurrences.push({kind,factKey,reason:info.attribution.reason,origin:'record',sourceKey:info.sourceKey,observationId:typeof raw?.observationId==='string'?raw.observationId:null,payload:cloneJson(raw)});continue;}
   if(!validObservation(kind,raw)){invalidOccurrences.push({kind,factKey,reason:'invalid_observation',origin:'record',sourceKey:info.sourceKey,observationId:typeof raw?.observationId==='string'?raw.observationId:null,payload:cloneJson(raw)});continue;}
   pushCandidate({kind,obs:obsView(raw),sourceKey:info.sourceKey,factKey,origin:'record',attribution:info.attribution});
  }
 }
 const scan=documents.filmsListScan??null;
 let scanInfo=null;
 const floorOccurrences=[];
 if(scan!==null){
  if(!isObject(scan)||typeof scan.scanId!=='string'||!scan.scanId.length||typeof scan.observedAt!=='string'||!ISO.test(scan.observedAt)||!isObject(scan.films))throw refuse('manifest_inconsistent','filmsListScan shape');
  const lids=Object.keys(scan.films);
  if(scan.total!==undefined&&scan.total!==null&&(typeof scan.total!=='number'||scan.total!==lids.length))throw refuse('manifest_inconsistent','filmsListScan total');
  if(lids.length>MAX_RECORDS)throw refuse('input_too_large','filmsListScan');
  scanInfo=scan;
  for(const lid of lids.sort(text)){
   if(!LID.test(lid)){invalidOccurrences.push({kind:'watched',factKey:'lb-'+lid,reason:'invalid_lid',origin:'floor',sourceKey:'letterboxd:'+lid,observationId:null,payload:{value:true,observedAt:scan.observedAt,source:'letterboxd_films_list',sourceRef:scan.scanId}});invalidOccurrences.push({kind:'rating',factKey:'lb-'+lid,reason:'invalid_lid',origin:'floor',sourceKey:'letterboxd:'+lid,observationId:null,payload:{value:scan.films[lid],observedAt:scan.observedAt,source:'letterboxd_films_list',sourceRef:scan.scanId}});continue;}
   const linkedFactKey=links['letterboxd:'+lid]&&records.has(links['letterboxd:'+lid])?links['letterboxd:'+lid]:null;
   const linkedInfo=linkedFactKey?recordInfo.get(linkedFactKey):null;
   const attribution=linkedInfo?linkedInfo.attribution:claims.attribute({lid});
   let factKey=linkedFactKey;
   if(!factKey){
    if(attribution.status==='attributed'){const tm=claims.trustedTmdbOf(attribution.filmId);factKey=tm.length===1?'tmdb-'+tm[0]:'lb-'+lid;}
    else factKey='lb-'+lid;
   }
   const ratingValue=scan.films[lid];
   const watchedObs=await floorObservation(factKey,'watched',true,scan);
   const floorWatched={kind:'watched',obs:watchedObs,sourceKey:'letterboxd:'+lid,factKey,origin:'floor',attribution,lid};
   pushCandidate(floorWatched);floorOccurrences.push(floorWatched);
   if(!validValue('rating',ratingValue)){invalidOccurrences.push({kind:'rating',factKey,reason:'invalid_scan_rating',origin:'floor',sourceKey:'letterboxd:'+lid,observationId:null,payload:{value:ratingValue,observedAt:scan.observedAt,source:'letterboxd_films_list',sourceRef:scan.scanId}});continue;}
   const ratingObs=await floorObservation(factKey,'rating',ratingValue,scan);
   const floorRating={kind:'rating',obs:ratingObs,sourceKey:'letterboxd:'+lid,factKey,origin:'floor',attribution,lid};
   pushCandidate(floorRating);floorOccurrences.push(floorRating);
  }
 }
 for(const bad of invalidOccurrences)exclude('observation',bad.reason,bad.factKey+':'+bad.kind);

 // Duplicate collapse by the storage identity (source_key, kind, observation_id): distinct sources that merely
 // share a Film stay distinct rows; only an exact source-tuple repeat is a duplicate of its canonical occurrence.
 const deduped=[],duplicateKeys=new Map(),canonicalOf=new Map();
 for(const c of candidates){
  const key=c.sourceKey+'|'+c.kind+'|'+c.obs.observationId;
  if(canonicalOf.has(key)){
   duplicateKeys.set(key,(duplicateKeys.get(key)||0)+1);
   c.canonical=canonicalOf.get(key);
   continue;
  }
  canonicalOf.set(key,c);c.canonical=c;deduped.push(c);
 }
 const duplicateOccurrences=[...duplicateKeys.values()].reduce((sum,n)=>sum+n,0);

 // Contradiction rule by group (ADR 0246 decision 11): one immutable source record is
 // (attribution, kind, source, sourceRef, observedAt); distinct values there conflict unless a Diary read
 // time distinguishes every contradictory pair. Same-value groups are ordered observations, never conflicts.
 const groups=new Map();
 for(const c of deduped){
  const head=c.attribution.status==='attributed'?'f:'+c.attribution.filmId:'s:'+c.sourceKey;
  const key=[head,c.kind,c.obs.source,c.obs.sourceRef??'',c.obs.observedAt].join('|');
  if(!groups.has(key))groups.set(key,[]);
  groups.get(key).push(c);
 }
 const orderedPair=(a,b)=>a.obs.source==='letterboxd_diary'&&(a.obs.ingestedAt??null)!==(b.obs.ingestedAt??null);
 for(const members of groups.values()){
  if(members.length<2)continue;
  const values=new Set(members.map(m=>JSON.stringify(m.obs.value)));
  if(values.size<2)continue;
  let contradictory=false;
  for(let i=0;i<members.length;i++)for(let j=i+1;j<members.length;j++)
   if(JSON.stringify(members[i].obs.value)!==JSON.stringify(members[j].obs.value)&&!orderedPair(members[i],members[j]))contradictory=true;
  if(contradictory)for(const m of members)m.groupConflict=true;
 }
 let attributed=0,pending=0,conflict=0;
 for(const c of deduped){
  if(c.groupConflict||c.attribution.status==='conflict')c.final='conflict';
  else if(c.attribution.status==='attributed')c.final='attributed';
  else c.final='pending';
  if(c.final==='attributed')attributed++;else if(c.final==='pending')pending++;else conflict++;
 }
 const personalInput=candidates.length+invalidOccurrences.length;
 const personal={input:personalInput,attributed,duplicate:duplicateOccurrences,pending,conflict,excluded:invalidOccurrences.length};
 if(personalInput!==attributed+duplicateOccurrences+pending+conflict+invalidOccurrences.length)throw refuse('accounting_mismatch','personal');

 const conflictReason=c=>c.groupConflict?'contradictory_source_record':c.attribution.reason??'conflict';
 const plannedFactsByKey=new Map();
 for(const c of deduped){
  if(c.final!=='attributed')continue;
  const key=c.attribution.filmId+'|'+c.kind,current=plannedFactsByKey.get(key);
  if(!current||compareObservations(c.obs,current.obs)>0)plannedFactsByKey.set(key,c);
 }
 const plannedFacts=[...plannedFactsByKey.values()].sort((a,b)=>FACT_ORDER({filmId:a.attribution.filmId,kind:a.kind},{filmId:b.attribution.filmId,kind:b.kind})).map(c=>({
  filmId:c.attribution.filmId,kind:c.kind,value:c.obs.value,observedAt:c.obs.observedAt,source:c.obs.source,sourceRef:c.obs.sourceRef??null,
  sourceKey:c.sourceKey,ingestedAt:c.obs.ingestedAt??null,observationId:c.obs.observationId,effectiveOn:c.obs.effectiveOn??null,origin:c.origin}));
 const plannedFactObs=new Map([...plannedFactsByKey.entries()].map(([k,c])=>[k,c.obs]));
 // Per-occurrence dispositions: every input occurrence (valid, duplicate or excluded) keeps its full payload and a
 // reproducible disposition under its source tuple, so the I1 source-observation/lineage rows can be rebuilt from
 // the plan alone. The effective winner per (film, kind) is marked; older attributed observations stay attributed.
 const effectiveWinners=new Set(plannedFactsByKey.values());
 const dispositions=[];
 for(const c of candidates){
  const row={sourceKey:c.sourceKey,kind:c.kind,observationId:c.obs.observationId,origin:c.origin,factKey:c.factKey,payload:{...c.obs}};
  if(c.canonical&&c.canonical!==c){
   dispositions.push({...row,disposition:'duplicate',canonical:{sourceKey:c.canonical.sourceKey,kind:c.canonical.kind,observationId:c.canonical.obs.observationId}});
  }else if(c.final==='attributed'){
   dispositions.push({...row,disposition:'attributed',filmId:c.attribution.filmId,effective:effectiveWinners.has(c)});
  }else{
   dispositions.push({...row,disposition:c.final,reason:c.final==='conflict'?conflictReason(c):(c.attribution.reason??'unattributed')});
  }
 }
 for(const bad of invalidOccurrences)dispositions.push({sourceKey:bad.sourceKey??null,kind:bad.kind,observationId:bad.observationId??null,origin:bad.origin,factKey:bad.factKey,disposition:'excluded',reason:bad.reason,payload:bad.payload??null});
 if(dispositions.length!==personalInput)throw refuse('accounting_mismatch','observation dispositions');

 // Floors: planned from every attributed, non-conflict floor occurrence (a duplicate of a record observation
 // still materializes its floor row); parity is recomputed over the planned rows, never assumed.
 const plannedFloorsByKey=new Map();
 for(const f of floorOccurrences){
  const status=f.canonical?(f.canonical.groupConflict||f.canonical.attribution.status==='conflict'?'conflict':f.canonical.attribution.status):f.attribution.status;
  if(status!=='attributed')continue;
  const film=f.canonical.attribution.filmId??f.attribution.filmId;
  if(!film)continue;
  plannedFloorsByKey.set(film+'|'+f.kind,{row:{filmId:film,kind:f.kind,value:f.obs.value,observedAt:f.obs.observedAt,source:f.obs.source,sourceRef:f.obs.sourceRef??null,sourceKey:f.sourceKey,observationId:f.obs.observationId},obs:f.obs});
 }
 let floorMissing=0,floorOlder=0,floorOnly=0;
 const recordKindsByFilm=new Set(deduped.filter(c=>c.origin==='record'&&c.final==='attributed').map(c=>c.attribution.filmId+'|'+c.kind));
 for(const [key,{obs:floorObs}] of [...plannedFloorsByKey.entries()].sort(([a],[b])=>text(a,b))){
  const factObs=plannedFactObs.get(key);
  if(!factObs){floorMissing++;continue;}
  if(compareObservations(factObs,floorObs)<0)floorOlder++;
  if(!recordKindsByFilm.has(key))floorOnly++;
 }
 const floorStats={occurrences:floorOccurrences.length,planned:plannedFloorsByKey.size,materialized:plannedFloorsByKey.size-floorMissing-floorOlder,missingFact:floorMissing,olderThanFloor:floorOlder,floorOnlyFilmsKinds:floorOnly,
  pending:floorOccurrences.filter(f=>f.attribution.status==='pending').length,conflict:floorOccurrences.filter(f=>(f.canonical?.final??f.attribution.status)==='conflict').length};

 // ---- rating history: occurrence identity per Film, rolled_back kept verbatim, no synthesized entries ----
 const historyExcluded=[];
 const filmRecords=new Map();
 for(const info of recordInfo.values()){
  if(info.attribution.status!=='attributed')continue;
  if(!filmRecords.has(info.attribution.filmId))filmRecords.set(info.attribution.filmId,[]);
  filmRecords.get(info.attribution.filmId).push(info);
 }
 const validHistoryEntry=e=>{
  if(!isObject(e)||!['first_observed','changed','rolled_back'].includes(e.kind))return false;
  if(typeof e.observationId!=='string'||!HEX64.test(e.observationId))return false;
  if(typeof e.observedAt!=='string'||!ISO.test(e.observedAt)||typeof e.recordedAt!=='string'||!ISO.test(e.recordedAt))return false;
  if(!Object.hasOwn(SOURCE_RANK,e.source)||!validValue('rating',e.value))return false;
  const prev=e.previous??null;
  if(e.kind==='first_observed'&&prev)return false;
  if(e.kind!=='first_observed'&&!prev)return false;
  if(prev&&(!validValue('rating',prev.value)||!ISO.test(prev.observedAt||'')||!Object.hasOwn(SOURCE_RANK,prev.source)||!HEX64.test(prev.observationId||'')))return false;
  return true;
 };
 const plannedHistory=[];
 let historyDuplicate=0,historyConflict=0,historyPending=0;
 const historyConflictHeld=[];
 for(const filmId of [...filmRecords.keys()].sort(text)){
  const seen=new Map(),nextOccurrence=new Map();
  for(const info of filmRecords.get(filmId).sort((a,b)=>text(a.factKey,b.factKey))){
   const entries=Array.isArray(info.record.ratingHistory)?info.record.ratingHistory:[];
   const ownSeen=new Map();
   entries.forEach((entry,index)=>{
    if(!validHistoryEntry(entry)){historyExcluded.push({factKey:info.factKey,index,reason:'invalid_history_entry'});return;}
    const family=entry.kind==='rolled_back'?'r':'a',ownKey=family+'|'+entry.observationId,ownOccurrence=ownSeen.get(ownKey)||0;
    ownSeen.set(ownKey,ownOccurrence+1);
    const identityKey=family+'|'+entry.observationId+'|'+ownOccurrence;
    const fingerprint=canonicalJson(entry);
    if(seen.has(identityKey)){
     if(seen.get(identityKey)===fingerprint){historyDuplicate++;return;}
     historyConflict++;historyConflictHeld.push({filmId,factKey:info.factKey,identity:identityKey,reason:'history_entry_conflict',entry:cloneJson(entry)});return;
    }
    seen.set(identityKey,fingerprint);
    const occKey=family+'|'+entry.observationId,occurrence=nextOccurrence.get(occKey)||0;
    nextOccurrence.set(occKey,occurrence+1);
    plannedHistory.push({eventId:filmId+'|'+ownKey+'|'+occurrence,originFilmId:filmId,filmId,kind:entry.kind,occurrence,recordedAt:entry.recordedAt,value:entry.value,observedAt:entry.observedAt,source:entry.source,sourceRef:entry.sourceRef??null,observationId:entry.observationId,
     previous:entry.previous?{value:entry.previous.value,observedAt:entry.previous.observedAt,source:entry.previous.source,observationId:entry.previous.observationId}:null});
   });
  }
 }
 for(const info of recordInfo.values()){
  if(info.attribution.status==='attributed')continue;
  if(Array.isArray(info.record.ratingHistory))historyPending+=info.record.ratingHistory.length;
 }
 plannedHistory.sort(HISTORY_ORDER);
 const historyStats={planned:plannedHistory.length,duplicate:historyDuplicate,conflict:historyConflict,pending:historyPending,excluded:historyExcluded.length};
 for(const bad of historyExcluded)exclude('history',bad.reason,bad.factKey);
 for(const held of historyConflictHeld)exclude('history',held.reason,held.factKey+':'+held.identity);

 // ---- lineage and planned source observations ----
 const lineage=[],lineagePending=[];
 for(const info of [...recordInfo.values()].sort((a,b)=>text(a.factKey,b.factKey))){
  if(info.attribution.status==='excluded'){exclude('lineage',info.attribution.reason,info.factKey);continue;}
  if(info.attribution.status==='attributed'){
   if(LEGACY_KEY.test(info.factKey))lineage.push({legacyKey:info.factKey,filmId:info.attribution.filmId,manifestId:manifest.id});
   else exclude('lineage','invalid_legacy_key',info.factKey);
  }else lineagePending.push({legacyKey:info.factKey,status:info.attribution.status,reason:info.attribution.reason??null});
 }
 const sourceObservations=deduped.filter(c=>c.final!=='attributed').sort((a,b)=>text(a.sourceKey,b.sourceKey)||text(a.kind,b.kind)||text(a.obs.observationId,b.obs.observationId)).map(c=>{
  const [scheme,value]=[c.sourceKey.slice(0,c.sourceKey.indexOf(':')),c.sourceKey.slice(c.sourceKey.indexOf(':')+1)];
  return {sourceKey:c.sourceKey,kind:c.kind,observationId:c.obs.observationId,status:c.final,reason:c.final==='conflict'?conflictReason(c):(c.attribution.reason??'unattributed'),
   claimedScheme:scheme.includes('letterboxd')?'letterboxd':'tmdb',claimedValue:value,value:c.obs.value,observedAt:c.obs.observedAt,source:c.obs.source,sourceRef:c.obs.sourceRef??null,ingestedAt:c.obs.ingestedAt??null,origin:c.origin};
 });

 // ---- Diary viewings inventory (Stage B owns the writer; this only plans and accounts) ----
 const diary=documents.diaryHistory??null;
 let viewings={present:false,planned:[],pending:[],conflict:[],excluded:[],stats:{entries:0,attributed:0,pending:0,conflict:0,excluded:0}};
 if(diary!==null){
  if(!isObject(diary)||!isObject(diary.entries))throw refuse('manifest_inconsistent','diaryHistory shape');
  if(Object.keys(diary.entries).length>MAX_RECORDS)throw refuse('input_too_large','diaryHistory entries');
  const planned=[],pendingList=[],conflictList=[],excludedList=[];
  for(const key of Object.keys(diary.entries).sort(text)){
   const entry=diary.entries[key];
   if(!isObject(entry)){excludedList.push({key,reason:'invalid_entry'});continue;}
   if(typeof entry.watchedDate!=='string'||!DAY.test(entry.watchedDate)||Number.isNaN(Date.parse(entry.watchedDate+'T00:00:00Z'))){excludedList.push({key,reason:'missing_watched_date'});continue;}
   const viewingKey=typeof entry.key==='string'&&entry.key.length?entry.key:key;
   if(entry.identity&&entry.identity.type==='letterboxd_lid'&&typeof entry.identity.value==='string'){
    const attribution=claims.attribute({lid:entry.identity.value});
    const row={filmId:attribution.filmId??null,viewingKey,watchedDate:entry.watchedDate,ratingAtEntry:entry.ratingAtEntry??null,rewatch:entry.rewatch??'unknown',viewings:entry.viewings??1,viewingsCertain:entry.viewingsCertain??null,lid:entry.identity.value,entry:cloneJson(entry)};
    if(attribution.status==='attributed')planned.push(row);
    else if(attribution.status==='conflict')conflictList.push({...row,reason:attribution.reason});
    else pendingList.push({...row,reason:'unattributed'});
   }else pendingList.push({viewingKey,watchedDate:entry.watchedDate,reason:'no_lid_identity',entry:cloneJson(entry)});
  }
  planned.sort((a,b)=>text(a.filmId,b.filmId)||text(a.watchedDate,b.watchedDate)||text(a.viewingKey,b.viewingKey));
  viewings={present:true,planned,pending:pendingList,conflict:conflictList,excluded:excludedList,
   stats:{entries:planned.length+pendingList.length+conflictList.length+excludedList.length,attributed:planned.length,pending:pendingList.length,conflict:conflictList.length,excluded:excludedList.length}};
 }

 // ---- Watchlist listing-evidence seed inventory (ADR 0246 decision 7.1, keyed by raw source key) ----
 const wl=documents.watchlist;
 if(!isObject(wl))throw refuse('manifest_inconsistent','watchlist shape');
 for(const field of ['snapshots','members','changes','ledger'])if(!(field in wl)||wl[field]===undefined||!Array.isArray(wl[field]))throw refuse('manifest_incomplete','watchlist.'+field+' absent');
 if(!('pointer' in wl)||wl.pointer===undefined)throw refuse('manifest_incomplete','watchlist.pointer absent');
 if(wl.pointer!==null&&!isObject(wl.pointer))throw refuse('manifest_inconsistent','watchlist pointer');
 const snapshots=new Map();
 for(const snap of wl.snapshots??[]){
  if(!isObject(snap)||typeof snap.snapshotId!=='string'||!snap.snapshotId.length||!Number.isInteger(snap.version))throw refuse('manifest_inconsistent','watchlist snapshot row');
  if(snapshots.has(snap.snapshotId))throw refuse('manifest_inconsistent','duplicate snapshot '+snap.snapshotId);
  snapshots.set(snap.snapshotId,snap);
 }
 const snapshotVersions=new Set();
 for(const snap of snapshots.values()){if(snapshotVersions.has(snap.version))throw refuse('manifest_inconsistent','duplicate snapshot version');snapshotVersions.add(snap.version);}
 for(const field of ['members','changes','ledger'])for(const row of wl[field]??[])if(!isObject(row))throw refuse('manifest_inconsistent','watchlist.'+field+' row');
 // The seed is bounded by the pinned pointer: the pointer must name a retained snapshot at its own version,
 // an explicit member list must agree with that snapshot, and newer snapshots are out of bound for this freeze.
 const pointer=isObject(wl.pointer)?wl.pointer:null;
 if(pointer&&typeof pointer.snapshotId!=='string')throw refuse('manifest_inconsistent','watchlist pointer');
 const pinnedPointerVersion=pointer?pointer.version:0;
 if(!Number.isInteger(pinnedPointerVersion)||pinnedPointerVersion<0)throw refuse('manifest_inconsistent','watchlist pointer version');
 const outOfBound=snap=>snap.version>pinnedPointerVersion;
 if(pointer){
  const pointerSnap=snapshots.get(pointer.snapshotId);
  if(!pointerSnap)throw refuse('manifest_inconsistent','watchlist pointer snapshot not retained');
  if(pointerSnap.version!==pointer.version)throw refuse('manifest_inconsistent','watchlist pointer version mismatch');
  if(Array.isArray(pointer.memberLids)){
   const retained=new Set((wl.members??[]).filter(m=>m.snapshotId===pointer.snapshotId).map(m=>String(m.lid)));
   const listed=new Set(pointer.memberLids.map(String));
   if(retained.size!==listed.size||[...listed].some(x=>!retained.has(x)))throw refuse('manifest_inconsistent','watchlist pointer memberLids disagree with retained snapshot');
  }
 }
 // Seed semantics mirror the delivered I7 seeder exactly (same inventory, not a second definition): legacy
 // entries are normalized by the I7 normalizer (a malformed witnessedAt keeps its key with an unknown time),
 // a snapshot time is usable exactly when its length is 1..200, retained changes witness as 'retained_member',
 // the ledger is bounded by first_seen_version and refs 'watchlist_admission_pending', and selection runs
 // timed witnesses first in class order (legacy, retained members, retained changes, pointer), then untimed
 // (legacy, members, changes, pointer), then the ledger. First recorded witness per phase order wins.
 const seedOccurrences=[];
 const seedExclude=(key,reason,source)=>seedOccurrences.push({key:typeof key==='string'?key:null,excluded:reason,source});
 const usableSnapshotTime=snap=>typeof snap.observedAt==='string'&&snap.observedAt.length>=1&&snap.observedAt.length<=200?snap.observedAt:null;
 const legacyWatchlistKey=info=>info.lid?'letterboxd:'+info.lid:info.tmdb?'tmdb:'+info.tmdb:sourceKeyOfLegacy(info.factKey);
 const legacyEntries=[];
 for(const info of [...recordInfo.values()].sort((a,b)=>text(a.factKey,b.factKey))){
  const raw=info.record.watchlist;
  if(raw===undefined||raw===null)continue;
  const rawKey=legacyWatchlistKey(info);
  if(!rawKey){seedExclude(null,'legacy_key_unresolvable','legacy_fact:'+info.factKey);continue;}
  legacyEntries.push({sourceKey:rawKey,witnessedAt:isObject(raw)?raw.observedAt??null:null,sourceRef:info.factKey});
 }
 const legacyCanonical=canonicalLegacyInventory(legacyEntries);
 for(const entry of legacyEntries){
  const item=normalizeLegacyFact(entry);
  if(!item.ok){seedExclude(item.key,item.reason==='unresolvable_key'?'legacy_key_unresolvable':item.reason,'legacy_fact');continue;}
  seedOccurrences.push({key:item.row.key,witnessKind:'legacy_fact',witnessedAt:item.row.witnessedAt,sourceRef:item.row.sourceRef,source:'legacy_fact',phase:item.row.witnessedAt!==null?0:4});
 }
 const memberRows=wl.members??[];
 for(const snap of [...snapshots.values()].sort((a,b)=>a.version-b.version||text(a.snapshotId,b.snapshotId))){
  for(const member of memberRows.filter(m=>isObject(m)&&m.snapshotId===snap.snapshotId).sort((a,b)=>text(String(a.lid),String(b.lid)))){
   if(typeof member.lid!=='string'||!LID.test(member.lid)){seedExclude(`letterboxd:${member.lid}`,'invalid_lid','retained_member:'+snap.snapshotId);continue;}
   if(outOfBound(snap)){seedExclude('letterboxd:'+member.lid,'snapshot_out_of_bound','retained_member:'+snap.snapshotId);continue;}
   const at=usableSnapshotTime(snap);
   seedOccurrences.push({key:'letterboxd:'+member.lid,witnessKind:'retained_member',witnessedAt:at,sourceRef:snap.snapshotId,source:'retained_member',phase:at!==null?1:5});
  }
 }
 for(const member of memberRows)if(isObject(member)&&typeof member.snapshotId==='string'&&!snapshots.has(member.snapshotId))seedExclude(typeof member.lid==='string'?'letterboxd:'+member.lid:null,'snapshot_absent','retained_member:'+member.snapshotId);
 const changeRows=(wl.changes??[]).filter(isObject).sort((a,b)=>{
  const sa=snapshots.get(a.snapshotId),sb=snapshots.get(b.snapshotId);
  return ((sa?.version??0)-(sb?.version??0))||text(String(a.snapshotId),String(b.snapshotId))||text(String(a.kind),String(b.kind))||text(String(a.lid),String(b.lid));});
 for(const change of changeRows){
  const snap=snapshots.get(change.snapshotId);
  if(typeof change.lid!=='string'||!LID.test(change.lid)){seedExclude(`letterboxd:${change.lid}`,'invalid_lid','retained_change');continue;}
  if(!snap){seedExclude('letterboxd:'+change.lid,'snapshot_absent','retained_change:'+change.snapshotId);continue;}
  if(outOfBound(snap)){seedExclude('letterboxd:'+change.lid,'snapshot_out_of_bound','retained_change:'+change.snapshotId);continue;}
  if(change.kind!=='added'&&change.kind!=='removed'){seedExclude('letterboxd:'+change.lid,'invalid_change_kind','retained_change');continue;}
  const at=usableSnapshotTime(snap);
  seedOccurrences.push({key:'letterboxd:'+change.lid,witnessKind:'retained_member',witnessedAt:at,sourceRef:snap.snapshotId,source:'retained_change',phase:at!==null?2:6});
 }
 if(pointer){
  const snap=snapshots.get(pointer.snapshotId);
  const lids=Array.isArray(pointer.memberLids)?pointer.memberLids:memberRows.filter(m=>isObject(m)&&m.snapshotId===pointer.snapshotId).map(m=>m.lid);
  const at=usableSnapshotTime(snap);
  for(const lid of [...new Set(lids.map(String))].sort(text)){
   if(!LID.test(lid)){seedExclude('letterboxd:'+lid,'invalid_lid','pointer_member');continue;}
   seedOccurrences.push({key:'letterboxd:'+lid,witnessKind:'retained_member',witnessedAt:at,sourceRef:pointer.snapshotId,source:'pointer_member',phase:at!==null?3:7});
  }
 }
 for(const row of (wl.ledger??[]).filter(isObject).sort((a,b)=>text(String(a.lid),String(b.lid)))){
  if(typeof row.lid!=='string'||!LID.test(row.lid)){seedExclude(`letterboxd:${row.lid}`,'invalid_lid','ledger');continue;}
  if(!['pending','resolved','superseded','terminal'].includes(row.state)){seedExclude('letterboxd:'+row.lid,'invalid_ledger_state','ledger');continue;}
  if(!Number.isInteger(row.firstSeenVersion))throw refuse('manifest_inconsistent','watchlist ledger firstSeenVersion for '+row.lid);
  if(row.firstSeenVersion>pinnedPointerVersion){seedExclude('letterboxd:'+row.lid,'ledger_after_pointer','ledger');continue;}
  seedOccurrences.push({key:'letterboxd:'+row.lid,witnessKind:'ledger',witnessedAt:null,sourceRef:'watchlist_admission_pending',source:'ledger',phase:8});
 }
 const seededByKey=new Map();let seedDuplicate=0;const seedExcludedList=[];
 const orderedOccurrences=seedOccurrences.map((occ,index)=>({occ,index})).sort((a,b)=>((a.occ.phase??9)-(b.occ.phase??9))||(a.index-b.index)).map(x=>x.occ);
 for(const occ of orderedOccurrences){
  if(occ.excluded){seedExcludedList.push({key:occ.key,reason:occ.excluded,source:occ.source});continue;}
  if(seededByKey.has(occ.key)){seedDuplicate++;continue;}
  seededByKey.set(occ.key,{key:occ.key,witnessKind:occ.witnessKind,witnessedAt:occ.witnessedAt,sourceRef:occ.sourceRef});
 }
 const watchlistSeed=[...seededByKey.values()].sort((a,b)=>text(a.key,b.key));
 // Independent keyed parity: recompute the known durable key inventory from the frozen witnesses themselves
 // (no Film join) and require every known key to be seeded or excluded with a reason. A key known only through
 // excluded occurrences is reported unseeded with its reasons; a key in neither set is an internal mismatch.
 const knownKeys=new Set();
 for(const row of legacyCanonical.chosen)knownKeys.add(row.key);
 for(const m of wl.members)if(LID.test(String(m.lid)))knownKeys.add('letterboxd:'+m.lid);
 for(const c of wl.changes)if(LID.test(String(c.lid)))knownKeys.add('letterboxd:'+c.lid);
 if(pointer){const lids=Array.isArray(pointer.memberLids)?pointer.memberLids:wl.members.filter(m=>m.snapshotId===pointer.snapshotId).map(m=>m.lid);for(const lid of lids)if(LID.test(String(lid)))knownKeys.add('letterboxd:'+lid);}
 for(const r of wl.ledger)if(LID.test(String(r.lid))&&['pending','resolved','superseded','terminal'].includes(r.state))knownKeys.add('letterboxd:'+r.lid);
 const excludedKeySet=new Set(seedExcludedList.map(x=>x.key).filter(Boolean));
 const missingKeys=[...knownKeys].filter(k=>!seededByKey.has(k)&&!excludedKeySet.has(k)).sort(text);
 if(missingKeys.length)throw refuse('accounting_mismatch','watchlist keyed parity missing '+missingKeys[0]);
 const unseededKnownKeys=[...knownKeys].filter(k=>!seededByKey.has(k)).sort(text).map(k=>({key:k,reasons:[...new Set(seedExcludedList.filter(x=>x.key===k).map(x=>x.reason))].sort(text)}));
 const watchlistParity={pinnedPointerVersion,knownKeys:knownKeys.size,missingKeys,unseededKnownKeys};
 const unresolvedSeedKeys=watchlistSeed.filter(row=>{
  const sep=row.key.indexOf(':');
  return claims.trustedFilmsOf(row.key.slice(0,sep),row.key.slice(sep+1)).length===0;
 }).map(r=>r.key);
 const watchlistStats={occurrences:seedOccurrences.length,seeded:seededByKey.size,duplicate:seedDuplicate,excluded:seedExcludedList.length,
  distinctSeededKeys:seededByKey.size,unresolvedKeys:unresolvedSeedKeys.length,unknownTimeKeys:watchlistSeed.filter(r=>r.witnessedAt===null).length,pinnedPointerVersion,knownKeys:knownKeys.size};
 if(watchlistStats.occurrences!==watchlistStats.seeded+watchlistStats.duplicate+watchlistStats.excluded)throw refuse('accounting_mismatch','watchlist seed');

 // ---- audited reassignment classification (read-only; the I1 writer executes merge and split) ----
 const reassignInput=documents.reassignments??null;
 let reassignments={present:false,ledger:{merges:0,splits:0,applied:0,reversed:0},proposed:{items:{total:0,wouldRestore:0,keptSurvivorWrite:0,needsOwner:0,excluded:0},needsOwner:[],entries:[],excluded:[]},executedSplits:[],displaced:{total:0,accounted:0,orphan:0}};
 if(reassignInput!==null){
  if(!isObject(reassignInput))throw refuse('manifest_inconsistent','reassignments shape');
  for(const field of ['ledger','items','displaced','currentFacts'])if(!(field in reassignInput)||!Array.isArray(reassignInput[field]))throw refuse('manifest_incomplete','reassignments.'+field+' absent');
  const ledger=new Map();
  for(const row of reassignInput.ledger??[]){
   if(!isObject(row)||typeof row.reassignmentId!=='string'||!row.reassignmentId.length||!['merge','split'].includes(row.kind)||!FILM_ID.test(String(row.fromFilmId))||!FILM_ID.test(String(row.toFilmId))||!['applied','reversed'].includes(row.state))throw refuse('manifest_inconsistent','reassignment ledger row');
   if(ledger.has(row.reassignmentId))throw refuse('manifest_inconsistent','duplicate reassignment '+row.reassignmentId);
   ledger.set(row.reassignmentId,row);
  }
  const items=reassignInput.items??[],displaced=reassignInput.displaced??[],currentFacts=reassignInput.currentFacts??[];
  const counts={total:0,wouldRestore:0,keptSurvivorWrite:0,needsOwner:0,excluded:0};
  const proposedEntries=[],proposedExcluded=[],needsOwner=[];
  const currentOf=(filmId,table,kind)=>currentFacts.find(r=>isObject(r)&&r.filmId===filmId&&r.table===table&&r.kind===kind)??null;
  const snapshotOf=item=>{if(item.snapshotJson==null)return {snapshot:null};try{return {snapshot:JSON.parse(item.snapshotJson)};}catch{return {error:true};}};
  // The moved Film's identity evidence: its lineage keys, the source keys of its moved fact/floor snapshots and of
  // its moved source observations (item key head or snapshot row) -- the same evidence the I1 split writer checks.
  const identityKeysOf=mergeId=>{
   const keys=new Set();
   for(const other of items){
    if(!isObject(other)||other.reassignmentId!==mergeId)continue;
    if(other.itemKind==='lineage'){const k=sourceKeyOfLegacy(other.itemKey);if(k)keys.add(k);}
    if(other.itemKind==='source_observation'){
     const head=String(other.itemKey||'').split('|')[0];if(head)keys.add(head);
     const {snapshot}=snapshotOf(other);if(snapshot?.row?.source_key)keys.add(snapshot.row.source_key);
    }
    if(other.itemKind==='fact'||other.itemKind==='floor'){const {snapshot}=snapshotOf(other);if(snapshot?.row?.source_key)keys.add(snapshot.row.source_key);}
   }
   return keys;
  };
  // Proposed split classification mirroring the I1 split writer: all current fact/floor kinds of the survivor
  // are checked, an occupied restore slot refuses, and a post-merge write whose source identity belongs to
  // the moved Film is needs_owner even for a kind the merge never moved.
  // Proposed split classification only for merges that are still applied and not already reversed by a split:
  // the I1 writer refuses a reversed merge outright, and an applied merge with a committed reversing split is an
  // inconsistent ledger state reported by the audit below, never a second actionable proposal.
  const splitByReverse=new Map([...ledger.values()].filter(r=>r.kind==='split'&&r.reverses).map(r=>[r.reverses,r]));
  for(const merge of [...ledger.values()].filter(r=>r.kind==='merge'&&r.state==='applied'&&!splitByReverse.has(r.reassignmentId)).sort((a,b)=>text(a.reassignmentId,b.reassignmentId))){
   const identityKeys=identityKeysOf(merge.reassignmentId);
   const seen=new Set(),byTableKind=new Map();
   for(const item of items){
    if(!isObject(item)||item.reassignmentId!==merge.reassignmentId)continue;
    counts.total++;
    const seenKey=`${item.reassignmentId}|${item.itemKind}|${item.itemKey}`;
    if(seen.has(seenKey)){counts.excluded++;proposedExcluded.push({item:seenKey,reason:'duplicate_item'});continue;}
    seen.add(seenKey);
    const {snapshot,error}=snapshotOf(item);
    if(error){counts.excluded++;proposedExcluded.push({item:seenKey,reason:'invalid_snapshot'});continue;}
    if(item.itemKind==='fact'||item.itemKind==='floor'){
     byTableKind.set(item.itemKind+'|'+item.itemKey,item);
     const table=item.itemKind,kind=item.itemKey,entry={item:seenKey,table,kind};
     const fromCurrent=currentOf(merge.fromFilmId,table,kind);
     const current=currentOf(merge.toFilmId,table,kind);
     const unchanged=Boolean(current&&snapshot?.after&&((table==='fact'&&Number(current.rev)===Number(item.movedRev)&&current.observationId===snapshot.after)||(table==='floor'&&current.observationId===snapshot.after)));
     if(fromCurrent){counts.needsOwner++;needsOwner.push({...entry,filmId:merge.toFilmId,reason:'occupied_restore_slot'});proposedEntries.push({...entry,classification:'needs_owner',reason:'occupied_restore_slot'});continue;}
     if(unchanged||!current){counts.wouldRestore++;proposedEntries.push({...entry,classification:'would_restore'});continue;}
     if(identityKeys.has(current.sourceKey)){counts.needsOwner++;needsOwner.push({...entry,filmId:merge.toFilmId,reason:'moved_source_identity'});proposedEntries.push({...entry,classification:'needs_owner',reason:'moved_source_identity'});continue;}
     counts.keptSurvivorWrite++;proposedEntries.push({...entry,classification:'kept_survivor_write'});continue;
    }
    counts.wouldRestore++;proposedEntries.push({item:seenKey,table:item.itemKind,kind:item.itemKey,classification:'would_restore'});
   }
   for(const table of ['fact','floor'])for(const kind of ['rating','watched']){
    if(byTableKind.has(table+'|'+kind))continue;
    const current=currentOf(merge.toFilmId,table,kind);
    if(!current)continue;
    counts.total++;
    const entry={item:`current:${merge.reassignmentId}:${table}:${kind}`,table,kind};
    if(identityKeys.has(current.sourceKey)){counts.needsOwner++;needsOwner.push({...entry,filmId:merge.toFilmId,reason:'moved_source_identity'});proposedEntries.push({...entry,classification:'needs_owner',reason:'moved_source_identity'});}
    else{counts.keptSurvivorWrite++;proposedEntries.push({...entry,classification:'kept_survivor_write',reason:'survivor_owned_new_kind'});}
   }
  }
  for(const item of items){
   if(isObject(item)&&ledger.has(item.reassignmentId))continue;
   counts.total++;counts.excluded++;proposedExcluded.push({item:isObject(item)?`${item.reassignmentId}|${item.itemKind}|${item.itemKey}`:'?',reason:'orphan_item'});
  }
  // Executed-split audit, kept separate from the proposed classification: a split's items must mirror its merge.
  const executedSplits=[];
  for(const split of [...ledger.values()].filter(r=>r.kind==='split').sort((a,b)=>text(a.reassignmentId,b.reassignmentId))){
   const keyOf=i=>`${i.itemKind}|${i.itemKey}`;
   const mergeKeys=new Set(items.filter(i=>isObject(i)&&i.reassignmentId===split.reverses).map(keyOf));
   const splitItems=items.filter(i=>isObject(i)&&i.reassignmentId===split.reassignmentId);
   const splitKeys=new Set(splitItems.map(keyOf));
   const extra=splitItems.filter(i=>!mergeKeys.has(keyOf(i))).map(keyOf);
   const missing=[...mergeKeys].filter(k=>!splitKeys.has(k)).sort(text);
   const mergeState=ledger.get(split.reverses)?.state??null;
   const inconsistentReason=mergeState==='applied'?'merge_applied_with_committed_split':mergeState!=='reversed'?'merge_not_reversed':null;
   executedSplits.push({reassignmentId:split.reassignmentId,reverses:split.reverses??null,mergeState,mirroredItems:splitItems.length-extra.length,missingItems:missing,extraItems:extra.sort(text),consistent:missing.length===0&&extra.length===0&&mergeState==='reversed',...(inconsistentReason?{inconsistentReason}:{})});
  }
  let displacedOrphan=0;
  for(const row of displaced){
   const matched=isObject(row)&&ledger.has(row.reassignmentId)&&items.some(i=>isObject(i)&&i.reassignmentId===row.reassignmentId&&i.itemKind===row.itemKind&&i.itemKey===row.itemKey);
   if(!matched)displacedOrphan++;
  }
  reassignments={present:true,
   ledger:{merges:[...ledger.values()].filter(r=>r.kind==='merge').length,splits:[...ledger.values()].filter(r=>r.kind==='split').length,
    applied:[...ledger.values()].filter(r=>r.state==='applied').length,reversed:[...ledger.values()].filter(r=>r.state==='reversed').length},
   proposed:{items:counts,needsOwner,entries:proposedEntries,excluded:proposedExcluded},executedSplits,
   displaced:{total:displaced.length,accounted:displaced.length-displacedOrphan,orphan:displacedOrphan}};
 }

 // ---- legacy conflicts document: inventory only ----
 const conflictsDoc=documents.conflicts??null;
 if(conflictsDoc!==null&&!isObject(conflictsDoc))throw refuse('manifest_inconsistent','conflicts shape');
 const conflictsInventory={present:conflictsDoc!==null,entries:conflictsDoc?Object.keys(conflictsDoc).length:0,keys:conflictsDoc?Object.keys(conflictsDoc).sort(text):[]};

 // ---- per-Film planned coverage ----
 const filmIds=new Set([...plannedFacts].map(f=>f.filmId));
 for(const c of deduped)if(c.attribution.status==='attributed')filmIds.add(c.attribution.filmId);
 for(const row of lineage)filmIds.add(row.filmId);
 if(viewings.present)for(const v of viewings.planned)filmIds.add(v.filmId);
 // Planned coverage is recomputed from the planned OPEN evidence through the same verified-claim lookup the I1
 // reader uses (trusted, non-conflicting external-id claims): a pending row naming a Film's id makes it partial,
 // a conflict row makes it conflict, whatever the candidate's own attribution path was. Films named only by such
 // a row (competing claims, no fact of their own) are included. Viewings never enter fact coverage (I1 keeps
 // history separate); historyState only records whether a Diary inventory was frozen.
 const openLevelByFilm=new Map(),openCountsByFilm=new Map();
 for(const row of sourceObservations){
  for(const filmId of claims.trustedFilmsOf(row.claimedScheme,row.claimedValue)){
   filmIds.add(filmId);
   openLevelByFilm.set(filmId,Math.max(openLevelByFilm.get(filmId)||0,row.status==='conflict'?2:1));
   if(!openCountsByFilm.has(filmId))openCountsByFilm.set(filmId,{pending:0,conflict:0});
   openCountsByFilm.get(filmId)[row.status]++;
  }
 }
 const countByFilm=list=>{const m=new Map();for(const row of list)m.set(row.filmId,(m.get(row.filmId)||0)+1);return m;};
 const factCountByFilm=countByFilm(plannedFacts),historyCountByFilm=countByFilm(plannedHistory),viewingCountByFilm=countByFilm(viewings.planned);
 const films=[];
 for(const filmId of [...filmIds].sort(text)){
  const level=openLevelByFilm.get(filmId)||0;
  const counts=openCountsByFilm.get(filmId)||{pending:0,conflict:0};
  const coverage=level>=2?{state:'conflict',reason:'source_conflict'}:level===1?{state:'partial',reason:'open_source_observation'}:{state:'complete'};
  const watchedRow=plannedFactsByKey.get(filmId+'|watched'),ratingRow=plannedFactsByKey.get(filmId+'|rating');
  const consumed=Boolean(watchedRow&&watchedRow.obs.value===true||ratingRow&&ratingRow.obs.value!==null);
  films.push({filmId,coverage,historyState:viewings.present?'inventoried':'migration_pending',consumed,firstWatchCandidate:coverage.state==='complete'&&!consumed,
   plannedFacts:factCountByFilm.get(filmId)||0,pendingObservations:counts.pending,conflictObservations:counts.conflict,
   plannedHistory:historyCountByFilm.get(filmId)||0,plannedViewings:viewingCountByFilm.get(filmId)||0});
 }

 const plan={
  tool:'personal-baseline',version:BASELINE_VERSION,readOnly:true,liveExecution:false,
  manifestId:manifest.id,frozenAt:manifest.frozenAt,
  accounting:{
   personal,aliases:aliasStats,
   floors:floorStats,
   history:historyStats,
   lineage:{planned:lineage.length,pending:lineagePending.length},
   watchlist:watchlistStats,
   viewings:viewings.stats,
   reassignments:{present:reassignments.present,ledger:reassignments.ledger,items:reassignments.proposed.items,displaced:reassignments.displaced},
   conflictsDocument:conflictsInventory,
  },
  films,plannedFacts,plannedFloors:[...plannedFloorsByKey.values()].map(v=>v.row).sort((a,b)=>text(a.filmId,b.filmId)||text(a.kind,b.kind)),
  floorParity:{planned:plannedFloorsByKey.size,missingFact:floorMissing,olderThanFloor:floorOlder,floorOnlyKinds:floorOnly},
  plannedHistory,historyConflictHeld,lineage,lineagePending,sourceObservations,dispositions,
  aliases:{total:aliasStats.total,ok:aliasStats.ok,excluded:aliasStats.excluded},
  excluded,
  watchlist:{seed:watchlistSeed,excluded:seedExcludedList,unresolvedKeys:unresolvedSeedKeys,parity:watchlistParity,prehistory:{knownDurableKeys:seededByKey.size,unknownTimeKeys:watchlistStats.unknownTimeKeys,unobservedPrehistory:'not_counted'}},
  viewings:{present:viewings.present,planned:viewings.planned,pending:viewings.pending,conflict:viewings.conflict,excluded:viewings.excluded},
  reassignments,
  scan:scanInfo?{scanId:scanInfo.scanId,observedAt:scanInfo.observedAt,films:Object.keys(scanInfo.films).length}:null,
 };
 plan.digest=await sectionDigest(plan);
 if(legacyInventory){
  const identity=await legacyInventoryIdentity(legacyEntries);
  // The frozen NON-legacy witnesses of the same freeze (the plan's own `watchlistSeed` selection, no second definition): retention may prune them between the freeze and the seed.
  const frozenWitnesses=watchlistSeed.filter(row=>row.witnessKind!=='legacy_fact');
  const frozenExcluded=seedExcludedList.filter(item=>!String(item.source).startsWith('legacy_fact'));
  plan.legacyInventory={manifestDigest:await manifestDigest(manifest),facts:legacyEntries,digest:identity.digest,chosen:identity.chosen.length,degradedTime:identity.degradedKeys,excluded:identity.excluded,duplicateWithinInput:identity.duplicateWithinInput,
   frozen:{witnesses:frozenWitnesses,excluded:frozenExcluded,pinnedPointerVersion,knownKeys:knownKeys.size,seededKeys:seededByKey.size}};
 }
 return plan;
}
