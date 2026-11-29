// AIR-621 / ADR 0215 (Accepted), card E3a: family (a), the 714 legacy rated admissions, mapped to identity evidence rows for the manifest-bound import path (src/identity-evidence-import.js, ER).
// DORMANT: nothing in the Worker imports this module, it is not bundled, and no route, Workflow, cron or producer calls it. It READS nothing but what a caller hands it or what `readFamilyASources`
// selects through a database handle; it writes nothing and moves no Film revision. A dry run on production needs its own owner read approval, the import its own owner decision naming the manifest
// digest and an L3 GO (ADR 0215 decision 7). Nothing here authorizes either.
//
// The rules are those of ADR 0213 decision 6 (unchanged by ADR 0215, only the import path moved): a row is reconstructed only from a durable source record that states its proposition, polarity and
// method; an unknown stays explicit (route `unknown`, a null time, a null root); polarity is copied, never upgraded; a row without a supported mapping is no row and is counted with its reason.
//
// THE SOURCE. The frozen R2 object `letterboxd/admissions/verified-films.json` (after the ADR 0207 A2 flip, `letterboxd_admission_authority` = `d1`, its guard refuses every later write): one LOGICAL
// record per entry (`tmdb_<n>`), all inside ONE physical object whose ETag the manifest pins. Each entry is classified by what the writer that created it stored on it, never by a guess:
//   a1  `identity: 'inferred'`  (the baseline import, AIR-388, ADR 0104)  -> `restricts same_work` (lid, movie), route `letterboxd_export_import`, method `title_year_search`, root = the entry's
//        `archiveSha256` (the import archive, exactly the root of the live writer, so a live row of the same fact shares the key), time = the entry's `verifiedAt`. Never `asserts`.
//   a2  `identity: 'diary_page'` (the Diary and Watchlist page check, ADR 0166)  -> `asserts same_work` (lid, movie), route `unknown` (the receipt keeps no caller), method `page_check`, root =
//        the entry's `archiveSha256` (it IS the page-check digest of that writer), time null (ADR 0213 scenario 14: no time is inferred for the legacy page check). No reader counts it as proof.
//   a3  no `identity` and a `filmPath` (the rated-archive page check, ADR 0170)  -> `asserts same_work` (short code, movie), route `letterboxd_rated_archive`, method `page_check`, scope = the entry's
//        `archiveSha256` (the archive; the live writer requires a scope on this route), root null (the entry does not keep the page digest, and a missing root is never invented), time = `verifiedAt`.
//   other  any other shape: no row, reported, and it keeps the dry run incomplete (never silently dropped).
//
// THE COHORT (ADR 0215 decision 7, step 1). The frozen list is the exact entry list of the object at the pinned ETag. The D1 side (`film_rated_admission`, read through `readFamilyASources` under the
// admission authority marker read before and after) is a PARITY check, not a second source: every entry must agree with its admission row on movie id, short code, archive digest and verification time,
// and no HISTORICAL admission row may lack an entry. Rows are partitioned by their durable receipt provenance, never by time: `receipt_key` = the frozen object's key is the historical cohort, `d1`
// (D1_RECEIPT_KEY, a NEW admission after the A2 flip, ADR 0207, whose evidence the admission batch itself writes) is a D1-native arrival, counted apart and NEVER in the manifest, and any other value is
// an unknown receipt origin (a failure). Per entry, a parity check (it is not consumed into a row, except `film_id`): the receipt key, the logical record key (`receipt_film_key` = the entry key), movie id,
// short code, archive digest and verification time agree, the Film exists, is not redirected, and owns the movie id as the unique trusted non-conflicting TMDB id (the invariants of
// the pre-cutover freeze audit operator, not its whole-table equality). A D1-native row occupying a frozen entry is a failure. Consumed binding: `film_rated_admission.film_id` only.
// A changed ETag between the listing and the read is a moved source (the import re-reads the ETag before every chunk).
//
// THE LEDGER (ADR 0213 decision 6, scenario 15). After the plan, a bounded SELECT-only comparison of the manifest keys with `film_identity_evidence` classifies each row with the import's own semantic
// identity (`classifyLedger`): missing, live_covered (the only coverage), already_imported / reconstructed_equivalent (never independent proof), or existing_conflict (blocks the candidate), and an
// unreadable comparison blocks it too. An observation is not a reservation: the transactional checks of the import stay the final authority.
import {normalizeEvidence} from './identity-evidence.js';

export const FAMILY='a';
export const ADMISSIONS_KEY='letterboxd/admissions/verified-films.json';
export const R2_SOURCE='verified_films_after_a2';
export const D1_NATIVE_RECEIPT='d1';
const ENTRY_KEY=/^tmdb_([1-9]\d{0,11})$/;
const SHORT=/^[A-Za-z0-9_-]{1,40}$/;
const HEX64=/^[0-9a-f]{64}$/;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const plain=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const compare=(a,b)=>a<b?-1:a>b?1:0;
const bump=(map,key,by=1)=>map.set(key,(map.get(key)||0)+by);
const obj=map=>Object.fromEntries([...map].sort(([a],[b])=>compare(a,b)));
const sum=map=>[...map.values()].reduce((total,value)=>total+value,0);
const instantOf=value=>{if(typeof value!=='string'||!ISO.test(value))return null;const ms=Date.parse(value);return Number.isFinite(ms)?new Date(ms).toISOString():null;};

function acceptable(input){
 try{normalizeEvidence({...input,origin:'reconstruction',reconstructionRun:'probe',reconstructedFrom:'probe'});return null;}
 catch(error){if(error?.code==='identity_evidence_invalid')return error.reason||'invalid';throw error;}
}

// Every row is bound to the Film of its admission row (`film_rated_admission.film_id`): the ledger refuses an unbound Letterboxd row, and the bind moves no Film revision. A Film that is gone or
// redirected (merged) is reported, never chased to its survivor.
// Pure. One entry of the frozen object: {class, input} (a raw evidence input as `planManifest` takes it) or {none:<reason>}.
export function mapAdmission(key,entry){
 const match=ENTRY_KEY.exec(String(key??''));
 if(!match)return {none:'invalid_key'};
 if(!plain(entry))return {none:'entry_unreadable'};
 if(Object.prototype.hasOwnProperty.call(entry,'watchlist'))return {none:'watchlist_field'};
 if(String(entry.tmdb)!==match[1])return {none:'tmdb_mismatch'};
 if(typeof entry.sourceCode!=='string'||!SHORT.test(entry.sourceCode))return {none:'source_code_invalid'};
 if(typeof entry.archiveSha256!=='string'||!HEX64.test(entry.archiveSha256))return {none:'archive_digest_invalid'};
 const verifiedAt=instantOf(entry.verifiedAt);
 if(!verifiedAt)return {none:'verified_at_invalid'};
 const movie={kind:'tmdb_movie',value:match[1]};
 let kind,input;
 if(entry.identity==='inferred'){
  kind='a1';
  input={subject:{kind:'letterboxd_lid',value:entry.sourceCode},relation:'same_work',object:movie,polarity:'restricts',route:'letterboxd_export_import',method:'title_year_search',
   sourceRoot:entry.archiveSha256,sourceRef:null,sourceScope:null,observedAt:verifiedAt};
 }else if(entry.identity==='diary_page'){
  kind='a2';
  input={subject:{kind:'letterboxd_lid',value:entry.sourceCode},relation:'same_work',object:movie,polarity:'asserts',route:'unknown',method:'page_check',
   sourceRoot:entry.archiveSha256,sourceRef:null,sourceScope:null,observedAt:null};
 }else if(entry.identity===undefined&&typeof entry.filmPath==='string'&&entry.filmPath){
  kind='a3';
  input={subject:{kind:'letterboxd_short_code',value:entry.sourceCode},relation:'same_work',object:movie,polarity:'asserts',route:'letterboxd_rated_archive',method:'page_check',
   sourceRoot:null,sourceRef:null,sourceScope:entry.archiveSha256,observedAt:verifiedAt};
 }else return {none:entry.identity===undefined?'no_identity_and_no_film_path':'unknown_identity_kind'};
 const reason=acceptable(input);
 if(reason)return {none:'unrecordable',reason};
 return {class:kind,input};
}

// ---- the reconstruction ----
// Pure (no I/O). `sources`: {object:{key,etag,record}|null, listing:{complete,listedAt,objects:[{key,etag}]}|undefined, admissions:[rows of film_rated_admission], acquisition:{coherent,reason,acquiredAt,...}}.
// Returns {records, coverage}. `records` is in a fixed manifest order (entry key, bytewise) and goes to `planManifest` as is. Every entry lands in exactly one disposition and the dispositions reconcile
// to the entry count (`coverage.reconciled`), which is NOT a proof of complete reconstruction: `coverage.complete` is true only when every entry is mapped, the D1 parity is exact and both
// acquisitions are established.
export function reconstructFamilyA({cohortAt,sources={},acceptR2Residual=false}={}){
 const cohortMs=cohortAt===undefined?null:Date.parse(cohortAt);
 const acquisition=sources.acquisition===undefined?{established:false,reason:'not_provided'}:{...sources.acquisition,established:sources.acquisition.coherent===true};
 const listing=sources.listing;
 const listingProblem=!plain(listing)?'not_provided':listing.complete!==true?'listing_incomplete':!Number.isFinite(Date.parse(listing.listedAt))?'listed_at_invalid':!Array.isArray(listing.objects)?'objects_invalid'
  :listing.objects.some(item=>!plain(item)||typeof item.key!=='string'||!item.key||typeof item.etag!=='string'||!item.etag)?'objects_malformed'
  :new Set(listing.objects.map(item=>item.key)).size!==listing.objects.length?'objects_duplicate':cohortMs===null?'cohort_missing':Date.parse(listing.listedAt)>cohortMs?'listed_after_cohort':null;
 const object=sources.object;
 const pinned=listingProblem===null?listing.objects.find(item=>item.key===ADMISSIONS_KEY):null;
 const objectProblem=listingProblem!==null?listingProblem:!pinned?'object_not_in_listing':listing.objects.length!==1?'listing_has_other_objects'
  :!plain(object)||object.key!==ADMISSIONS_KEY?'object_not_read':object.etag!==pinned.etag?'etag_differs_from_listing':!plain(object.record)||!plain(object.record.films)?'object_shape_unknown':null;
 const r2Acquisition=objectProblem?{established:false,reason:objectProblem}:{established:true,reason:null,listedAt:listing.listedAt,objects:1};

 const entries=objectProblem?[]:Object.entries(object.record.films).sort(([a],[b])=>Buffer.compare(Buffer.from(a,'utf8'),Buffer.from(b,'utf8')));
const admissions=new Map();
 const duplicateAdmissions=new Set();
 for(const row of sources.admissions||[]){
  const id=String(row?.tmdb);
  if(admissions.has(id))duplicateAdmissions.add(id);
  admissions.set(id,row);
 }
 const receiptOf=row=>row.receipt_key===ADMISSIONS_KEY?'historical':row.receipt_key===D1_NATIVE_RECEIPT?'native':'unknown';
 const records=[],disp=new Map(),parity=new Map(),noRow=new Map(),unrecordable=new Map();
 const unresolvedRecords=new Set();
 let issueCount=0;
 const counts={a1:{rows:0},a2:{rows:0},a3:{rows:0},timeUnknown:0,rootUnknown:0,routeUnknown:0};
 const seenAdmissions=new Set();
 for(const [key,entry] of entries){
  const mapped=mapAdmission(key,entry);
  const tmdb=ENTRY_KEY.exec(key)?.[1];
  const row=tmdb===undefined?undefined:admissions.get(tmdb);
  if(row)seenAdmissions.add(tmdb);
  let state='agree';
  if(tmdb===undefined||!row)state='d1_missing';
  else if(duplicateAdmissions.has(tmdb))state='d1_duplicate';
  else if(receiptOf(row)==='native')state='d1_native_occupies_entry';
  else if(receiptOf(row)==='unknown')state='receipt_origin_unknown';
  else if(String(row.receipt_film_key)!==key)state='receipt_key_mismatch';
  else if(Number(row.film_exists)!==1)state='film_missing';
  else if(Number(row.redirected)!==0)state='film_redirected';
  else if(Number(row.tmdb_rows)!==1||Number(row.own_trusted)!==1)state='film_binding_inconsistent';
  else if(String(row.source_code)!==entry?.sourceCode||String(row.archive_sha256)!==entry?.archiveSha256||instantOf(row.verified_at)!==instantOf(entry?.verifiedAt))state='d1_mismatch';
  bump(parity,state);
  if(state!=='agree'){issueCount++;unresolvedRecords.add('entry:'+key);}
  if(!mapped.input){
   issueCount++;unresolvedRecords.add('entry:'+key);
   bump(noRow,mapped.none);
   if(mapped.none==='unrecordable'){bump(unrecordable,mapped.reason);bump(disp,'unrecordable');}
   else bump(disp,'no_row:'+mapped.none);
   continue;
  }
  if(state!=='agree'){bump(disp,'parity_failed');continue;}
  counts[mapped.class].rows++;
  if(mapped.input.observedAt===null)counts.timeUnknown++;
  if(mapped.input.sourceRoot===null)counts.rootUnknown++;
  if(mapped.input.route==='unknown')counts.routeUnknown++;
  records.push({source:{kind:'r2_object',key:ADMISSIONS_KEY,record:key,etag:object.etag,r2:R2_SOURCE,residualAccepted:acceptR2Residual===true},rows:[{evidence:mapped.input,filmId:String(row.film_id)}]});
  bump(disp,'mapped:'+mapped.class);
 }
 let nativeArrivals=0,historicalOnly=0,unknownReceipt=0;
 if(!objectProblem)for(const [id,row] of admissions){
  if(seenAdmissions.has(id))continue;
  const kind=receiptOf(row);
  if(kind==='native')nativeArrivals++;
  else if(kind==='historical'){historicalOnly++;issueCount++;unresolvedRecords.add('admission:'+id);}
  else{unknownReceipt++;issueCount++;unresolvedRecords.add('admission:'+id);}
 }
 const unresolved={unrecordable:obj(unrecordable),noRowEntries:sum(noRow),parityFailed:sum(parity)-(parity.get('agree')||0),historicalOnlyAdmissions:historicalOnly,unknownReceiptAdmissions:unknownReceipt,issueCount};
 const unresolvedCount=unresolvedRecords.size;
 const reconciled={entries:sum(disp)===entries.length,parity:sum(parity)===entries.length};
 const complete=acquisition.established&&r2Acquisition.established&&unresolvedCount===0&&Object.values(reconciled).every(Boolean)&&entries.length>0;
 const coverage={family:FAMILY,cohortAt:cohortAt??null,complete,unresolvedCount,acquisition:{d1:acquisition,r2:r2Acquisition},reconciled,
  sizes:{entries:entries.length,admissionRows:admissions.size},
  d1Native:{arrivals:nativeArrivals,note:'new admissions after the A2 flip (receipt d1): outside the frozen cohort, never in the manifest'},
  dispositions:{entries:obj(disp),d1_parity:obj(parity)},
  counts:{rowsMapped:counts.a1.rows+counts.a2.rows+counts.a3.rows,timeUnknown:counts.timeUnknown,rootUnknown:counts.rootUnknown,routeUnknown:counts.routeUnknown,a1:counts.a1,a2:counts.a2,a3:counts.a3},
  excluded:{noRow:obj(noRow)},unresolved,
  lateArrivals:{r2:0,note:'the object is frozen after the A2 flip; a changed ETag is a moved source, not a late record'}};
 return {records,coverage};
}

// ---- reading the D1 side (SELECT only) ----
// `db` is a D1-like handle (`prepare().bind().all()`). Keyset pages over `film_rated_admission` (every row validated: key type, strictly increasing, a page never over its limit), the admission
// authority marker (`letterboxd_admission_authority`) read before and after: the acquisition is coherent only at mode `d1` with an unmoved generation.
export async function readFamilyASources(db,{pageSize=500,maxPages=1000}={}){
 const all=async(sql,params=[])=>{const answer=await db.prepare(sql).bind(...params).all();if(!Array.isArray(answer?.results))throw new Error('identity_evidence_family_a_read_malformed');return answer.results;};
 const marker=async()=>{const rows=await all('SELECT mode,generation FROM letterboxd_admission_authority WHERE id=1');const row=rows.length===1?rows[0]:null;return row&&typeof row.mode==='string'&&Number.isSafeInteger(row.generation)&&row.generation>=0?{mode:row.mode,generation:row.generation}:null;};
 const acquiredAt=new Date().toISOString();
 const before=await marker();
 const admissions=[];
 let cursor=null,done=false;
 for(let i=0;i<maxPages&&!done;i++){
  const batch=await all('SELECT a.film_id,a.tmdb,a.source_code,a.archive_sha256,a.verified_at,a.receipt_key,a.receipt_film_key,(SELECT COUNT(*) FROM film f WHERE f.id=a.film_id) AS film_exists,(SELECT COUNT(*) FROM film_redirect r WHERE r.from_id=a.film_id) AS redirected,(SELECT COUNT(*) FROM film_external_id e WHERE e.scheme=\'tmdb\' AND e.value=a.tmdb) AS tmdb_rows,(SELECT COUNT(*) FROM film_external_id e WHERE e.scheme=\'tmdb\' AND e.value=a.tmdb AND e.film_id=a.film_id AND e.trusted=1 AND e.conflicting=0) AS own_trusted FROM film_rated_admission a WHERE '+(cursor===null?'1=1':'a.film_id > ?')+' ORDER BY a.film_id LIMIT ?',[...(cursor===null?[]:[cursor]),pageSize]);
  if(batch.length>pageSize)throw new Error('identity_evidence_family_a_page_over_limit');
  let previous=cursor;
  for(const row of batch){
   if(typeof row.film_id!=='string'||!row.film_id)throw new Error('identity_evidence_family_a_page_key_invalid');
   if(previous!==null&&Buffer.compare(Buffer.from(row.film_id,'utf8'),Buffer.from(previous,'utf8'))<=0)throw new Error('identity_evidence_family_a_page_not_ordered');
   previous=row.film_id;
  }
  admissions.push(...batch);
  if(batch.length<pageSize)done=true;else cursor=previous;
 }
 if(!done)throw new Error('identity_evidence_family_a_page_limit');
 const end=await marker();
 let reason=null;
 if(!before||!end)reason='authority_unreadable';
 else if(before.mode!=='d1'||end.mode!=='d1')reason='authority_not_d1';
 else if(before.generation!==end.generation)reason='generation_moved';
 const acquisition={coherent:reason===null,reason,acquiredAt,generationBefore:before?.generation??null,generationAfter:end?.generation??null,mode:end?.mode??null};
 return {admissions,acquisition};
}

// The dry run (ADR 0215 decision 7, step 1) over already-read sources: the reconstruction, then the PURE `planManifest` of the import path. Writes nothing. It REFUSES to certify a manifest when the
// D1 acquisition is not proven coherent, unless the caller states `unfenced: true` (offline mapping tests only). The manifest's own conflicts and exclusions (an R2 record whose residual window the
// owner has not accepted, a conflict) are eligible propositions that did not reach the manifest: they keep `complete` false. A redundant exclusion (every row covered by a retained record's key of the
// same identity) is allowed, exactly as in family (b), and re-checked per row against the keys of the manifest actually produced.
export async function dryRunFamilyA({runId,cohortAt,sources,acceptR2Residual=false,planManifest,readLedger,unfenced=false}={}){
 if(typeof planManifest!=='function')throw new Error('identity_evidence_family_a_plan_manifest_required');
 const {records,coverage}=reconstructFamilyA({cohortAt,sources,acceptR2Residual});
 if(unfenced!==true&&coverage.acquisition.d1.established!==true){
   return {manifest:null,digest:null,report:{disposition:'acquisition_not_coherent',reason:coverage.acquisition.d1.reason||'not_established'},coverage};
 }
 const plan=await planManifest({runId,family:FAMILY,cohortAt,records});
 const retained=new Set((plan.manifest?.chunks||[]).flatMap(chunk=>chunk.rows.map(row=>row.key)));
 const redundantExcluded=item=>item.reason==='no_rows_after_keys'&&item.redundant===true&&Array.isArray(item.coveredKeys)&&item.coveredKeys.length>0&&item.coveredKeys.length===item.rows&&item.coveredKeys.every(key=>retained.has(key));
 const redundant=plan.report.excluded.filter(redundantExcluded).length;
 const manifest={conflicts:plan.report.conflicts.length,excluded:plan.report.excluded.length,redundantExcluded:redundant,blockingExcluded:plan.report.excluded.length-redundant,duplicates:plan.report.duplicates.length};
 let ledger={compared:false,reason:plan.manifest?'not_provided':'no_manifest',keys:[],rows:[],counts:null};
 if(plan.manifest){
  const keys=[...retained].sort(compare);
  if(typeof readLedger==='function'){
   try{
    const rows=await readLedger(keys);
    validateLedgerRows(rows,keys);
    ledger={compared:true,reason:null,keys,rows,counts:classifyLedger({manifest:plan.manifest,existing:rows})};
   }catch(error){ledger={compared:false,reason:String(error?.message||'').startsWith('ledger_')?String(error.message):'ledger_unreadable',keys,rows:[],counts:null};}
  }
 }
 const ledgerClear=plan.manifest===null||(ledger.compared===true&&ledger.counts.existing_conflict===0);
 return {...plan,ledger,coverage:{...coverage,manifest,ledger:{compared:ledger.compared,reason:ledger.reason,counts:ledger.counts},complete:coverage.complete&&manifest.conflicts===0&&manifest.blockingExcluded===0&&ledgerClear}};
}

// ---- the existing ledger (SELECT only, bounded) ----
const LEDGER_COLUMNS='evidence_key,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,source_scope,scope_evidence_key,supersedes_key,source_order,origin,reconstruction_run,reconstructed_from';
// Rows of `film_identity_evidence` for the given keys, in batches of `batch` keys (a key is unique, so a batch never returns more rows than keys). Fails on a malformed answer, a row of another key or a key twice.
export async function readExistingLedger(db,keys,{batch=50}={}){
 const rows=[],asked=new Set(keys),seen=new Set();
 for(let i=0;i<keys.length;i+=batch){
  const part=keys.slice(i,i+batch);
  const answer=await db.prepare('SELECT '+LEDGER_COLUMNS+' FROM film_identity_evidence WHERE evidence_key IN ('+part.map(()=>'?').join(',')+')').bind(...part).all();
  if(!Array.isArray(answer?.results)||answer.results.length>part.length)throw new Error('ledger_malformed');
  for(const row of answer.results){
   if(typeof row?.evidence_key!=='string'||!part.includes(row.evidence_key)||seen.has(row.evidence_key))throw new Error('ledger_malformed');
   seen.add(row.evidence_key);rows.push(row);
  }
 }
 validateLedgerRows(rows,keys);
 return rows;
}
// ONE validation for the online and the offline (replay) path: an array of plain rows, every required column present (an absent column is not a recorded NULL), each key requested and at most once.
export function validateLedgerRows(rows,keys){
 if(!Array.isArray(rows)||!Array.isArray(keys))throw new Error('ledger_malformed');
 const asked=new Set(keys),seen=new Set();
 for(const row of rows){
  if(!plain(row)||LEDGER_COLUMNS.split(',').some(column=>!Object.prototype.hasOwnProperty.call(row,column)))throw new Error('ledger_malformed');
  if(typeof row.evidence_key!=='string'||!asked.has(row.evidence_key)||seen.has(row.evidence_key))throw new Error('ledger_malformed');
  seen.add(row.evidence_key);
 }
 return rows;
}

// The semantic identity of the import (identity-evidence-import.js SAME_IDENTITY) between a manifest row `s` and a ledger row `l` of its key: proposition, polarity, route, method, root (or, for a null
// root, `reconstructed_from`), scope, scoped and superseded rows, and `source_order`. An unknown route is never equal to a known one; nothing is guessed.
const nul=value=>value===undefined?null:value;
const eq=(a,b)=>nul(a)===nul(b);
function identityDiff(s,l){
 const proposition=eq(l.subject_kind,s.subjectKind)&&eq(l.subject_value,s.subjectValue)&&eq(l.relation,s.relation)&&eq(l.object_kind,s.objectKind)&&eq(l.object_value,s.objectValue)&&eq(l.polarity,s.polarity);
 if(!proposition)return 'proposition';
 if(!eq(l.route,s.route)||!eq(l.method,s.method))return 'route_method';
 const root=s.sourceRoot!==null&&s.sourceRoot!==undefined?eq(l.source_root,s.sourceRoot):(nul(l.source_root)===null&&eq(l.reconstructed_from,s.reconstructedFrom));
 if(!root)return 'root';
 if(!eq(l.source_scope,s.sourceScope)||!eq(l.scope_evidence_key,s.scopeEvidenceKey)||!eq(l.supersedes_key,s.supersedesKey))return 'scope';
 if(!eq(l.source_order,s.sourceOrder))return 'source_order';
 return null;
}
// Pure. -> closed counts over the manifest rows: missing (would insert), live_covered (the ONLY coverage), already_imported (a reconstruction row of the same source) and reconstructed_equivalent
// (a reconstruction row of another source: neither is independent proof), existing_conflict (the key exists with another identity or origin: blocks the candidate). `conflictReasons` names the first
// differing group; `rootUnknown` repeats the split for rows whose root is unknown, which are never equated with a known-root row.
export function classifyLedger({manifest,existing}){
 const byKey=new Map(existing.map(row=>[row.evidence_key,row]));
 const empty=()=>({missing:0,live_covered:0,already_imported:0,reconstructed_equivalent:0,existing_conflict:0});
 const total=empty(),unknown=empty(),reasons=new Map();
 let rows=0;
 for(const chunk of manifest.chunks)for(const s of chunk.rows){
  rows++;
  const l=byKey.get(s.key);
  let label;
  if(!l)label='missing';
  else{
   const diff=identityDiff(s,l);
   if(diff){label='existing_conflict';bump(reasons,diff);}
   else if(l.origin==='live')label='live_covered';
   else if(l.origin==='reconstruction')label=l.reconstructed_from===s.reconstructedFrom?'already_imported':'reconstructed_equivalent';
   else{label='existing_conflict';bump(reasons,'origin');}
  }
  total[label]++;
  if(s.sourceRoot===null||s.sourceRoot===undefined)unknown[label]++;
 }
 return {rows,...total,conflictReasons:obj(reasons),rootUnknown:unknown};
}
