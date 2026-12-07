// AIR-844 (ADR 0246 node I7, additive ADR 0186 amendment 7.1). The Watchlist listing-evidence tooling and reader: activation of the
// capture capability, the one-time set-based seed, catch-up over the contiguous prefix, the seal, the keyed parity and the
// fail-closed reader the Finds exclusion (node I2) will consume. OFFLINE and INERT: nothing in the Worker imports this module
// (build.mjs never names it), the schema it needs lives in migrations/staged/watchlist-listing-evidence.sql (unnumbered, not applied
// by anything) and every function here needs a separate owner G1-G3 operation before it may run against production. The live
// publisher capture already landed in src/watchlist-d1.js (publishSnapshot), proven by its objects exactly like the discovery wake:
// with the staged objects absent every path here answers unavailable/schema_absent and the publisher keeps the legacy batch.
//
// Evidence is set-once per raw source key, written INSERT OR IGNORE in witness order (legacy facts, retained members, retained
// changes, pointer members, ledger last), so the first recorded witness wins: a real witnessed_at is kept whenever a timed witness
// exists, and a ledger-only id keeps an explicit unknown time (NULL) with its provenance. Times are never invented and never taken
// from the ledger's mutable fields. Retention (ADR 0173) is neither consumed nor changed; the admission ledger is read only by this
// seed/catch-up tooling, never at runtime. Contract: docs/reference/data/d1-schema.md (Watchlist listing evidence) and
// docs/runbooks/watchlist-authority-d1.md.
import {database} from './film-person-authority.js';
import {readListingCapability, guardOf, LISTING_CATALOGUE_SQL, listingObjectsExact} from './watchlist-d1.js';

export const EVER_LISTED_MAX_KEYS=20;
const iso=ms=>new Date(ms).toISOString();
const LIMITS={legacyChunkRows:25,legacyBatchRows:200};

async function one(db,sql,params=[]){return (await db.prepare(sql).bind(...params).first())??null;}
async function many(db,sql,params=[]){return (await db.prepare(sql).bind(...params).all()).results||[];}
async function batch(db,statements){
 if(typeof db.batch!=='function')return 'unavailable';
 if(statements.some(([,params])=>params.length>100))return 'unavailable';
 try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));return 'ok';}
 catch(error){
  const message=String(error?.message||error);
  return /CHECK constraint failed|UNIQUE constraint failed|FOREIGN KEY|watchlist_current_regress|watchlist_listing_sealed_uncovered|watchlist_listing_capability_regress|PRIMARY KEY/i.test(message)?'conflict':'unavailable';
 }
}
const capGuard=cap=>[guardOf('(SELECT COUNT(*) FROM watchlist_listing_capability WHERE id=1 AND mode=? AND generation=?)=1'),[cap.mode,cap.generation]];
const pointerGuardSql='(SELECT COUNT(*) FROM watchlist_current WHERE id=1 AND version=?)';
async function readPointer(db){
 try{
  const row=await one(db,'SELECT version, snapshot_id FROM watchlist_current WHERE id=1');
  if(!row||!Number.isInteger(Number(row.version))||Number(row.version)<0)return null;
  return {version:Number(row.version),snapshotId:row.snapshot_id??null};
 }catch{return null;}
}
const isStamp=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0;

// ---- legacy fact keys -------------------------------------------------------
// A legacy watchlist fact of the frozen G2 inventory, keyed by its raw source key. 'lb-<lid>' and 'tmdb-<n>' are the document-store
// forms; 'letterboxd:<lid>' / 'tmdb:<n>' pass through. Anything else is excluded with its reason, never guessed into a key.
export function normalizeLegacyFact(entry){
 const raw=entry&&typeof entry==='object'?entry.sourceKey:null;
 if(typeof raw!=='string'||!raw)return {ok:false,key:raw??null,reason:'unresolvable_key'};
 let key=null;
 if(raw.startsWith('letterboxd:')&&raw.length>11&&raw.length<=111)key=raw;
 else if(raw.startsWith('lb-')&&raw.length>3&&raw.length<=103)key='letterboxd:'+raw.slice(3);
 else if(raw.startsWith('tmdb:')&&/^\d+$/.test(raw.slice(5))&&raw.length<=110)key=raw;
 else if(raw.startsWith('tmdb-')&&/^\d+$/.test(raw.slice(5))&&raw.length<=105)key='tmdb:'+raw.slice(5);
 if(!key)return {ok:false,key:raw,reason:'unresolvable_key'};
 let witnessedAt=null;
 if(entry.witnessedAt!==null&&entry.witnessedAt!==undefined){
  if(typeof entry.witnessedAt!=='string'||entry.witnessedAt.length>200||!Number.isFinite(Date.parse(entry.witnessedAt)))return {ok:false,key:raw,reason:'bad_witness_time'};
  witnessedAt=entry.witnessedAt;
 }
 const sourceRef=typeof entry.sourceRef==='string'&&entry.sourceRef.length>=1&&entry.sourceRef.length<=200?entry.sourceRef:'legacy_fact:'+raw;
 return {ok:true,row:{key,witnessedAt,sourceRef}};
}

// Which of the given evidence keys already have a row (chunked indexed primary-key lookups, at most 90 keys per statement).
async function existingKeys(db,keys){
 const found=new Set();
 for(let at=0;at<keys.length;at+=90){
  const chunk=keys.slice(at,at+90);
  for(const row of await many(db,'SELECT source_key FROM watchlist_listing_evidence WHERE source_key IN ('+chunk.map(()=>'?').join(',')+')',chunk))found.add(row.source_key);
 }
 return found;
}

// ---- keyed parity -----------------------------------------------------------
// Every durable witness class counted by DISTINCT key against the evidence table, with no join through film_external_id (so an
// unresolved current member counts). retainedMembers joins watchlist_snapshot, so staged-but-unpromoted attempt rows never count as
// listed. legacy is over the caller's normalized frozen-inventory keys. -> {ok:true,counts,missing} | {ok:false,reason}
export async function listingParity(source,{legacyFacts=[]}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 const cap=await readListingCapability(db);
 if(!cap.ok)return {ok:false,reason:'unavailable'};
 if(!cap.present)return {ok:false,reason:'schema_absent'};
 if(!Array.isArray(legacyFacts))return {ok:false,reason:'shape'};
 const missingEvidence=lid=>'NOT EXISTS (SELECT 1 FROM watchlist_listing_evidence e WHERE e.source_key=\'letterboxd:\'||'+lid+')';
 try{
  const counts={
   ledger:Number((await one(db,'SELECT COUNT(DISTINCT p.lid) AS n FROM watchlist_admission_pending p WHERE '+missingEvidence('p.lid')))?.n),
   retainedMembers:Number((await one(db,'SELECT COUNT(DISTINCT m.lid) AS n FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id WHERE '+missingEvidence('m.lid')))?.n),
   retainedChanges:Number((await one(db,'SELECT COUNT(DISTINCT c.lid) AS n FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id WHERE '+missingEvidence('c.lid')))?.n),
   pointerMembers:Number((await one(db,'SELECT COUNT(DISTINCT m.lid) AS n FROM watchlist_member m JOIN watchlist_current cur ON cur.id=1 AND cur.snapshot_id=m.snapshot_id WHERE '+missingEvidence('m.lid')))?.n),
  };
  const legacyKeys=[...new Set(legacyFacts.map(entry=>normalizeLegacyFact(entry)).filter(item=>item.ok).map(item=>item.row.key))];
  const present=legacyKeys.length?await existingKeys(db,legacyKeys):new Set();
  counts.legacy=legacyKeys.length-present.size;
  if(Object.values(counts).some(value=>!Number.isInteger(value)||value<0))return {ok:false,reason:'unavailable'};
  return {ok:true,counts,missing:Object.values(counts).reduce((sum,value)=>sum+value,0)};
 }catch{return {ok:false,reason:'unavailable'};}
}

// ---- activation (step 2 of ADR 0246 7.1) ------------------------------------
// Inserts the capability row in mode 'capture' at the pinned pointer version. One fenced batch: the pointer must still be the pinned
// version. Refuses when the objects or the row already exist (the row is inserted exactly once).
export async function activateListingCapture(source,{expectedPointerVersion,now}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Number.isInteger(expectedPointerVersion)||expectedPointerVersion<0||!isStamp(now))return {ok:false,reason:'shape'};
 const cap=await readListingCapability(db);
 if(!cap.ok){
  // A missing marker row on an exact catalogue is precisely the pre-activation state this function exists for; anything else
  // (absent objects, a partial catalogue, an unreadable read) is unavailable.
  let rows;
  try{rows=(await db.prepare(LISTING_CATALOGUE_SQL).all())?.results;}catch{return {ok:false,reason:'unavailable'};}
  if(!Array.isArray(rows)||!listingObjectsExact(rows))return {ok:false,reason:'unavailable'};
  try{if(Number((await one(db,'SELECT COUNT(*) AS n FROM watchlist_listing_capability'))?.n)!==0)return {ok:false,reason:'unavailable'};}catch{return {ok:false,reason:'unavailable'};}
 }else if(cap.present)return {ok:false,reason:'capability_present'};
 const outcome=await batch(db,[
  [guardOf(pointerGuardSql),[expectedPointerVersion]],
  ['INSERT INTO watchlist_listing_capability (id, mode, generation, captured_through, updated_at) VALUES (1,\'capture\',0,?,?)',[expectedPointerVersion,iso(now)]],
 ]);
 return outcome==='ok'?{ok:true,mode:'capture',generation:0,capturedThrough:expectedPointerVersion}:{ok:false,reason:outcome};
}

// ---- seed (one time, create-only, set-based, bounded by the pinned pointer) --
// Witness order per ADR 0246 7.1: legacy facts (the fact's own observed time), members of every still-retained promoted snapshot,
// usable retained added/removed change rows (each with its snapshot's observed_at; both kinds prove the id was listed; witness kind
// retained_member), the current pointer's members, and finally every admission-ledger row of any state (unknown time). Restartable:
// every statement is INSERT OR IGNORE and batches re-guard the capability generation, so a seal landing mid-seed stops it whole.
export async function seedListingEvidence(source,{legacyFacts=[],expectedPointerVersion,now}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Array.isArray(legacyFacts)||!Number.isInteger(expectedPointerVersion)||expectedPointerVersion<0||!isStamp(now))return {ok:false,reason:'shape'};
 const cap=await readListingCapability(db);
 if(!cap.ok||!cap.present)return {ok:false,reason:'unavailable'};
 if(cap.mode!=='capture')return {ok:false,reason:'sealed'};
 const pointer=await readPointer(db);
 if(!pointer)return {ok:false,reason:'unavailable'};
 if(pointer.version!==expectedPointerVersion)return {ok:false,reason:'pointer_moved'};
 const excluded=[],valid=[],seen=new Set();
 let duplicateWithinInput=0;
 for(const entry of legacyFacts){
  const item=normalizeLegacyFact(entry);
  if(!item.ok){excluded.push({key:item.key,reason:item.reason});continue;}
  if(seen.has(item.row.key)){duplicateWithinInput++;continue;}
  seen.add(item.row.key);valid.push(item.row);
 }
 let presentBefore;
 try{presentBefore=valid.length?await existingKeys(db,valid.map(row=>row.key)):new Set();}catch{return {ok:false,reason:'unavailable'};}
 const stamp=iso(now);
 const fresh=valid.filter(row=>!presentBefore.has(row.key));
 for(let at=0;at<fresh.length;at+=LIMITS.legacyBatchRows){
  const slice=fresh.slice(at,at+LIMITS.legacyBatchRows),statements=[capGuard(cap)];
  for(let from=0;from<slice.length;from+=LIMITS.legacyChunkRows){
   const chunk=slice.slice(from,from+LIMITS.legacyChunkRows);
   statements.push(['INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) VALUES '+chunk.map(()=>'(?,?,?,?)').join(',')+' ON CONFLICT(source_key) DO NOTHING',chunk.flatMap(row=>[row.key,'legacy_fact',row.witnessedAt,row.sourceRef])]);
  }
  const outcome=await batch(db,statements);
  if(outcome!=='ok')return {ok:false,reason:outcome,seededLegacy:fresh.slice(0,at).length};
 }
 const outcome=await batch(db,[
  capGuard(cap),
  [guardOf(pointerGuardSql),[expectedPointerVersion]],
  ['INSERT OR IGNORE INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT \'letterboxd:\'||m.lid,\'retained_member\',s.observed_at,s.snapshot_id FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id WHERE s.version<=? ORDER BY s.version, m.lid',[expectedPointerVersion]],
  ['INSERT OR IGNORE INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT \'letterboxd:\'||c.lid,\'retained_member\',s.observed_at,s.snapshot_id FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id WHERE s.version<=? ORDER BY s.version, c.lid',[expectedPointerVersion]],
  ['INSERT OR IGNORE INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT \'letterboxd:\'||m.lid,\'retained_member\',s.observed_at,s.snapshot_id FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id JOIN watchlist_current cur ON cur.id=1 WHERE cur.version=? AND cur.snapshot_id=m.snapshot_id',[expectedPointerVersion]],
  ['INSERT OR IGNORE INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT \'letterboxd:\'||p.lid,\'ledger\',NULL,\'watchlist_admission_pending\' FROM watchlist_admission_pending p WHERE p.first_seen_version<=?',[expectedPointerVersion]],
 ]);
 if(outcome!=='ok')return {ok:false,reason:outcome};
 const parity=await listingParity(db,{legacyFacts});
 return {ok:true,legacy:{input:legacyFacts.length,seeded:fresh.length,alreadyPresent:presentBefore.size,duplicateWithinInput,excluded},parity};
}

// ---- catch-up ----------------------------------------------------------------
// Re-seeds the retained witnesses above captured_through and advances the prefix to the pinned pointer version, in one fenced batch
// guarded by the capability generation, the expected prefix and the pinned pointer. Ledger rows are scoped by first_seen_version in
// (captured_through, pinned]; anything still missing afterwards is the seal's parity refusal, never a silent advance.
export async function catchUpListingEvidence(source,{expectedCapturedThrough,expectedPointerVersion,expectedGeneration,legacyFacts=[],now}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(![expectedCapturedThrough,expectedPointerVersion,expectedGeneration].every(value=>Number.isInteger(value)&&value>=0)||expectedPointerVersion<expectedCapturedThrough||!isStamp(now))return {ok:false,reason:'shape'};
 const cap=await readListingCapability(db);
 if(!cap.ok||!cap.present)return {ok:false,reason:'unavailable'};
 if(cap.mode!=='capture')return {ok:false,reason:'sealed'};
 if(cap.generation!==expectedGeneration)return {ok:false,reason:'generation_moved'};
 if(cap.capturedThrough!==expectedCapturedThrough)return {ok:false,reason:'captured_moved'};
 const pointer=await readPointer(db);
 if(!pointer)return {ok:false,reason:'unavailable'};
 if(pointer.version!==expectedPointerVersion)return {ok:false,reason:'pointer_moved'};
 const outcome=await batch(db,[
  [guardOf('(SELECT COUNT(*) FROM watchlist_listing_capability WHERE id=1 AND mode=\'capture\' AND generation=? AND captured_through=?)=1'),[expectedGeneration,expectedCapturedThrough]],
  [guardOf(pointerGuardSql),[expectedPointerVersion]],
  ['INSERT OR IGNORE INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT \'letterboxd:\'||m.lid,\'retained_member\',s.observed_at,s.snapshot_id FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id WHERE s.version<=? ORDER BY s.version, m.lid',[expectedPointerVersion]],
  ['INSERT OR IGNORE INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT \'letterboxd:\'||c.lid,\'retained_member\',s.observed_at,s.snapshot_id FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id WHERE s.version<=? ORDER BY s.version, c.lid',[expectedPointerVersion]],
  ['INSERT OR IGNORE INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT \'letterboxd:\'||m.lid,\'retained_member\',s.observed_at,s.snapshot_id FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id JOIN watchlist_current cur ON cur.id=1 WHERE cur.version=? AND cur.snapshot_id=m.snapshot_id',[expectedPointerVersion]],
  ['INSERT OR IGNORE INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT \'letterboxd:\'||p.lid,\'ledger\',NULL,\'watchlist_admission_pending\' FROM watchlist_admission_pending p WHERE p.first_seen_version>? AND p.first_seen_version<=?',[expectedCapturedThrough,expectedPointerVersion]],
  ['UPDATE watchlist_listing_capability SET captured_through=?, updated_at=? WHERE id=1 AND mode=\'capture\' AND generation=? AND captured_through=?',[expectedPointerVersion,iso(now),expectedGeneration,expectedCapturedThrough]],
 ]);
 if(outcome!=='ok')return {ok:false,reason:outcome};
 return {ok:true,capturedThrough:expectedPointerVersion,parity:await listingParity(db,{legacyFacts})};
}

// ---- seal --------------------------------------------------------------------
// One fenced batch: the keyed parity of every D1-resident witness class is re-asserted inside the batch (the legacy class is part of
// the read-only parity before it, over the caller's frozen inventory), captured_through must equal the pinned pointer version, and
// the flip bumps the generation by exactly one, arming the migration-owned seal fence. Refusal writes nothing.
export async function sealListingEvidence(source,{expectedGeneration,expectedPointerVersion,legacyFacts=[],now}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Number.isInteger(expectedGeneration)||expectedGeneration<0||!Number.isInteger(expectedPointerVersion)||expectedPointerVersion<0||!isStamp(now))return {ok:false,reason:'shape'};
 const cap=await readListingCapability(db);
 if(!cap.ok||!cap.present)return {ok:false,reason:'unavailable'};
 if(cap.mode!=='capture')return {ok:false,reason:'sealed'};
 if(cap.generation!==expectedGeneration)return {ok:false,reason:'generation_moved'};
 if(cap.capturedThrough!==expectedPointerVersion)return {ok:false,reason:'lagged',capturedThrough:cap.capturedThrough};
 const pointer=await readPointer(db);
 if(!pointer)return {ok:false,reason:'unavailable'};
 if(pointer.version!==expectedPointerVersion)return {ok:false,reason:'pointer_moved'};
 const parity=await listingParity(db,{legacyFacts});
 if(!parity.ok)return parity;
 if(parity.missing>0)return {ok:false,reason:'parity',counts:parity.counts};
 const missingGuard=(from,alias)=>'CASE WHEN NOT EXISTS (SELECT 1 FROM '+from+' WHERE NOT EXISTS (SELECT 1 FROM watchlist_listing_evidence e WHERE e.source_key=\'letterboxd:\'||'+alias+'.lid)) THEN 1 ELSE 0 END';
 const outcome=await batch(db,[
  [guardOf('(SELECT COUNT(*) FROM watchlist_listing_capability WHERE id=1 AND mode=\'capture\' AND generation=? AND captured_through=?)=1'),[expectedGeneration,expectedPointerVersion]],
  [guardOf(pointerGuardSql),[expectedPointerVersion]],
  [guardOf(missingGuard('watchlist_admission_pending p','p')),[]],
  [guardOf(missingGuard('watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id','m')),[]],
  [guardOf(missingGuard('watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id','c')),[]],
  ['UPDATE watchlist_listing_capability SET mode=\'sealed\', generation=generation+1, updated_at=? WHERE id=1 AND mode=\'capture\' AND generation=? AND captured_through=?',[iso(now),expectedGeneration,expectedPointerVersion]],
 ]);
 return outcome==='ok'?{ok:true,mode:'sealed',generation:expectedGeneration+1}:{ok:false,reason:outcome};
}

// ---- reader ------------------------------------------------------------------
// One bounded marker+pointer read. Available only when the capability is sealed, captured_through equals the pointer version and
// (when the caller pins the Stage A flip generation) the generation matches. Anything else is typed unavailable, never an empty
// evidence set. -> {state:'sealed',generation,capturedThrough,pointerVersion} | {state:'unavailable',reason,...}
export async function readListingEvidenceState(source,{expectedGeneration=null}={}){
 const db=database(source);
 if(!db)return {state:'unavailable',reason:'unavailable'};
 if(expectedGeneration!==null&&(!Number.isInteger(expectedGeneration)||expectedGeneration<0))return {state:'unavailable',reason:'shape'};
 const cap=await readListingCapability(db);
 if(!cap.ok)return {state:'unavailable',reason:'malformed_capability'};
 if(!cap.present)return {state:'unavailable',reason:'schema_absent'};
 let row;
 try{row=await one(db,'SELECT c.mode AS mode, c.generation AS generation, c.captured_through AS captured_through, cur.version AS pointer_version FROM watchlist_listing_capability c, watchlist_current cur WHERE c.id=1 AND cur.id=1');}catch{return {state:'unavailable',reason:'unavailable'};}
 if(!row||![row.generation,row.captured_through,row.pointer_version].every(value=>Number.isInteger(Number(value))))return {state:'unavailable',reason:'malformed_capability'};
 const generation=Number(row.generation),capturedThrough=Number(row.captured_through),pointerVersion=Number(row.pointer_version);
 if(row.mode!=='sealed')return {state:'unavailable',reason:'not_sealed',generation,capturedThrough,pointerVersion};
 if(capturedThrough!==pointerVersion)return {state:'unavailable',reason:'lagged',generation,capturedThrough,pointerVersion};
 if(expectedGeneration!==null&&expectedGeneration!==generation)return {state:'unavailable',reason:'generation_mismatch',generation,capturedThrough,pointerVersion};
 return {state:'sealed',generation,capturedThrough,pointerVersion};
}

// The Finds predicate core: is any of these verified source keys ever-listed evidence? One indexed primary-key lookup per key chunk
// (at most EVER_LISTED_MAX_KEYS keys), only after the sealed state above. A Film admitted later with the verified claim is covered
// with no further write; nothing here creates a Film or a Personal row.
// -> {state:'available',generation,listed:[keys]} | {state:'unavailable',reason,...}
export async function everListed(source,keys,{expectedGeneration=null}={}){
 const db=database(source);
 if(!db)return {state:'unavailable',reason:'unavailable'};
 if(!Array.isArray(keys)||keys.length<1||keys.length>EVER_LISTED_MAX_KEYS||keys.some(key=>typeof key!=='string'||key.length<6||key.length>111||!(key.startsWith('letterboxd:')||key.startsWith('tmdb:'))))return {state:'unavailable',reason:'shape'};
 const state=await readListingEvidenceState(db,{expectedGeneration});
 if(state.state!=='sealed')return state;
 try{
  const found=await existingKeys(db,[...new Set(keys)]);
  return {state:'available',generation:state.generation,listed:keys.filter(key=>found.has(key))};
 }catch{return {state:'unavailable',reason:'unavailable'};}
}
