// AIR-844 (ADR 0246 node I7, additive ADR 0186 amendment 7.1). The Watchlist listing-evidence tooling and reader: activation of the
// capture capability, the one-time set-based seed, catch-up over the contiguous prefix, the seal, the keyed parity and the
// fail-closed reader the Finds exclusion consumes. The Worker bundles the reader. Seed, catch-up and seal stay owner-gated
// operations. The live publisher capture already landed in src/watchlist-d1.js (publishSnapshot), proven by its objects exactly
// like the discovery wake: with the listing objects absent every path here answers unavailable/schema_absent and the publisher
// keeps the legacy batch.
//
// Evidence is set-once per raw source key, written with conflict-targeted inserts (... ON CONFLICT(source_key) DO NOTHING) so a
// duplicate keeps the first recorded witness while any other constraint failure aborts the batch instead of being silently skipped.
// The seed writes timed witnesses first (legacy timed facts, retained members/changes, pointer members — class order kept among
// timed witnesses), then untimed witnesses (legacy facts with unknown or malformed time, then the ledger): a usable real time is
// therefore kept whenever one exists, never rewritten afterwards. A malformed legacy timestamp never makes its key unresolvable:
// the key is preserved with an explicit unknown time and reported as degraded. Times are never invented and never taken from the
// ledger's mutable fields. The frozen legacy inventory is pinned by digest (legacyInventoryIdentity): seed returns the digest and
// catch-up/seal require the same explicit inventory and digest, so an omitted or different inventory cannot certify a seal. No
// inventory is ever silently treated as empty when the argument is omitted. Retention (ADR 0173) is neither consumed nor changed;
// the admission ledger is read only by this seed/catch-up tooling, never at runtime. Contract: docs/reference/data/d1-schema.md
// (Watchlist listing evidence) and docs/runbooks/watchlist-authority-d1.md.
import {database} from './film-person-authority.js';
import {readListingCapability, guardOf, LISTING_CATALOGUE_SQL, listingObjectsExact} from './watchlist-d1.js';

export const EVER_LISTED_MAX_KEYS=20;
const iso=ms=>new Date(ms).toISOString();
const LIMITS={legacyChunkRows:25,legacyBatchRows:200};

async function one(db,sql,params=[]){return (await db.prepare(sql).bind(...params).first())??null;}
async function many(db,sql,params=[]){return (await db.prepare(sql).bind(...params).all()).results||[];}
const CONFLICT_RE=/CHECK constraint failed|UNIQUE constraint failed|FOREIGN KEY|watchlist_current_regress|watchlist_listing_sealed_uncovered|watchlist_listing_capability_regress|PRIMARY KEY/i;
async function batch(db,statements){
 if(typeof db.batch!=='function')return 'unavailable';
 if(statements.some(([,params])=>params.length>100))return 'unavailable';
 try{await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));return 'ok';}
 catch(error){return CONFLICT_RE.test(String(error?.message||error))?'conflict':'unavailable';}
}
// Like batch, but keeps the per-statement results (for SELECT changes() accounting after each insert). `proven` is true only when EVERY
// `SELECT changes()` statement of the batch answered a count: a binding whose write batch carries no per-statement rows (for example a
// REST transport that discards them) commits the batch but cannot prove the per-class counts, and the callers then report the
// accounting as unproven (null counts) instead of fabricating zeros.
// The count of a statement is read from ITS OWN position (the answer of statement i is the i-th element) and must be an integer in range: a result row found anywhere else, a
// short answer, a fractional or negative number or an insert that claims more rows than it was given is `proven:false`, and a position that is not proven reads null (never 0).
// `caps` maps the position of a `SELECT changes()` statement to the most rows the insert before it could have written.
const MAX_CHANGED=10000000;
async function batchResults(db,statements,caps=null){
 if(typeof db.batch!=='function')return {outcome:'unavailable'};
 if(statements.some(([,params])=>params.length>100))return {outcome:'unavailable'};
 try{
  const results=await db.batch(statements.map(([sql,params])=>db.prepare(sql).bind(...params)));
  const positions=statements.map(([sql],index)=>sql===CHANGED[0]?index:-1).filter(index=>index>=0);
  const complete=Array.isArray(results)&&results.length===statements.length;
  const changed=positions.map(index=>{
   const value=complete?results[index]?.results?.[0]?.changed:undefined;
   const limit=caps&&caps.has(index)?caps.get(index):MAX_CHANGED;
   return Number.isInteger(value)&&value>=0&&value<=limit?value:null;
  });
  return {outcome:'ok',changed,proven:complete&&changed.every(value=>value!==null)};
 }catch(error){return {outcome:CONFLICT_RE.test(String(error?.message||error))?'conflict':'unavailable'};}
}
const pointerGuardSql='(SELECT COUNT(*) FROM watchlist_current WHERE id=1 AND version=?)';
const AUTHORITY_GUARD_SQL="(SELECT COUNT(*) FROM watchlist_authority WHERE id=1 AND mode='d1' AND writes='open' AND generation=?)";
// The approved envelope as guards: EVERY write batch of the operation asserts the same capability row (mode, generation and, when pinned, the prefix), the pinned pointer version and,
// when the caller pins one, the authority generation (d1, writes open). A pin is never freshly adopted: a batch that finds any of them moved aborts whole. `envelope` is
// {pointerVersion, authorityGeneration?, capturedThrough?}.
const guardsFor=(cap,envelope={})=>{
 const list=[[guardOf('(SELECT COUNT(*) FROM watchlist_listing_capability WHERE id=1 AND mode=? AND generation=?'+(Number.isInteger(envelope.capturedThrough)?' AND captured_through=?':'')+')=1'),[cap.mode,cap.generation,...(Number.isInteger(envelope.capturedThrough)?[envelope.capturedThrough]:[])]]];
 if(Number.isInteger(envelope.pointerVersion))list.push([guardOf(pointerGuardSql),[envelope.pointerVersion]]);
 if(Number.isInteger(envelope.authorityGeneration))list.push([guardOf(AUTHORITY_GUARD_SQL),[envelope.authorityGeneration]]);
 return list;
};
const sha256Hex=async text=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
async function readPointer(db){
 try{
  const row=await one(db,'SELECT version, snapshot_id FROM watchlist_current WHERE id=1');
  if(!row||!Number.isInteger(Number(row.version))||Number(row.version)<0)return null;
  return {version:Number(row.version),snapshotId:row.snapshot_id??null};
 }catch{return null;}
}
const isStamp=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0;
// A retained snapshot time outside the evidence shape is recorded as unknown (key and provenance kept), never truncated or invented.
// Timed-first across retained witnesses is structural: every class has a timed statement (usable snapshot time) and an untimed one
// (out-of-shape snapshot time recorded as NULL), and seed/catch-up run ALL timed statements (in class order) before any untimed
// one, so an untimed retained witness can never shadow a timed retained witness of another class or a later snapshot.
const TIMED_AT='length(s.observed_at) BETWEEN 1 AND 200';
const INSERT_MEMBERS_T="INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT 'letterboxd:'||m.lid,'retained_member',s.observed_at,s.snapshot_id FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id WHERE s.version<=? AND "+TIMED_AT+" ORDER BY s.version, m.lid ON CONFLICT(source_key) DO NOTHING";
const INSERT_MEMBERS_U="INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT 'letterboxd:'||m.lid,'retained_member',NULL,s.snapshot_id FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id WHERE s.version<=? AND NOT ("+TIMED_AT+") ORDER BY s.version, m.lid ON CONFLICT(source_key) DO NOTHING";
const INSERT_CHANGES_T="INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT 'letterboxd:'||c.lid,'retained_member',s.observed_at,s.snapshot_id FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id WHERE s.version<=? AND "+TIMED_AT+" ORDER BY s.version, c.lid ON CONFLICT(source_key) DO NOTHING";
const INSERT_CHANGES_U="INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT 'letterboxd:'||c.lid,'retained_member',NULL,s.snapshot_id FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id WHERE s.version<=? AND NOT ("+TIMED_AT+") ORDER BY s.version, c.lid ON CONFLICT(source_key) DO NOTHING";
const INSERT_POINTER_T="INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT 'letterboxd:'||m.lid,'retained_member',s.observed_at,s.snapshot_id FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id JOIN watchlist_current cur ON cur.id=1 WHERE cur.version=? AND cur.snapshot_id=m.snapshot_id AND "+TIMED_AT+" ON CONFLICT(source_key) DO NOTHING";
const INSERT_POINTER_U="INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT 'letterboxd:'||m.lid,'retained_member',NULL,s.snapshot_id FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id JOIN watchlist_current cur ON cur.id=1 WHERE cur.version=? AND cur.snapshot_id=m.snapshot_id AND NOT ("+TIMED_AT+") ON CONFLICT(source_key) DO NOTHING";
const INSERT_LEDGER="INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT 'letterboxd:'||p.lid,'ledger',NULL,'watchlist_admission_pending' FROM watchlist_admission_pending p WHERE p.first_seen_version<=? ON CONFLICT(source_key) DO NOTHING";
const INSERT_LEDGER_CATCHUP="INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) SELECT 'letterboxd:'||p.lid,'ledger',NULL,'watchlist_admission_pending' FROM watchlist_admission_pending p WHERE p.first_seen_version>? AND p.first_seen_version<=? ON CONFLICT(source_key) DO NOTHING";
const CHANGED=['SELECT changes() AS changed',[]];

// ---- legacy fact keys -------------------------------------------------------
// A legacy watchlist fact of the frozen G2 inventory, keyed by its raw source key. 'lb-<lid>' and 'tmdb-<n>' are the document-store
// forms; 'letterboxd:<lid>' / 'tmdb:<n>' pass through. Anything else is excluded with its reason, never guessed into a key. A
// malformed witnessedAt does not make the key unresolvable: the entry is preserved with an unknown time and degraded:true.
export function normalizeLegacyFact(entry){
 const raw=entry&&typeof entry==='object'?entry.sourceKey:null;
 if(typeof raw!=='string'||!raw)return {ok:false,key:raw??null,reason:'unresolvable_key'};
 let key=null;
 if(raw.startsWith('letterboxd:')&&raw.length>11&&raw.length<=111)key=raw;
 else if(raw.startsWith('lb-')&&raw.length>3&&raw.length<=103)key='letterboxd:'+raw.slice(3);
 else if(raw.startsWith('tmdb:')&&/^\d+$/.test(raw.slice(5))&&raw.length<=110)key=raw;
 else if(raw.startsWith('tmdb-')&&/^\d+$/.test(raw.slice(5))&&raw.length<=105)key='tmdb:'+raw.slice(5);
 if(!key)return {ok:false,key:raw,reason:'unresolvable_key'};
 let witnessedAt=null,degraded=false;
 if(entry.witnessedAt!==null&&entry.witnessedAt!==undefined){
  if(typeof entry.witnessedAt==='string'&&entry.witnessedAt.length>=1&&entry.witnessedAt.length<=200&&Number.isFinite(Date.parse(entry.witnessedAt)))witnessedAt=entry.witnessedAt;
  else degraded=true;
 }
 const sourceRef=typeof entry.sourceRef==='string'&&entry.sourceRef.length>=1&&entry.sourceRef.length<=200?entry.sourceRef:'legacy_fact:'+raw;
 return {ok:true,row:{key,witnessedAt,sourceRef},degraded};
}

// Canonical form of a frozen legacy inventory: one chosen witness per key (the first timed occurrence when one exists, else the
// first occurrence), the degraded-time keys among the chosen, every excluded entry with its reason, and the valid-entry count.
export function canonicalLegacyInventory(legacyFacts){
 const excluded=[],byKey=new Map();
 let validEntries=0;
 for(const entry of legacyFacts){
  const item=normalizeLegacyFact(entry);
  if(!item.ok){excluded.push({key:item.key,reason:item.reason});continue;}
  validEntries++;
  const list=byKey.get(item.row.key)??[];
  list.push(item);byKey.set(item.row.key,list);
 }
 const chosen=[],degradedKeys=[];
 for(const [key,list] of byKey){
  const pick=list.find(item=>item.row.witnessedAt!==null)??list[0];
  chosen.push(pick.row);
  if(pick.degraded)degradedKeys.push(key);
 }
 chosen.sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0);
 degradedKeys.sort();
 excluded.sort((a,b)=>String(a.key)<String(b.key)?-1:String(a.key)>String(b.key)?1:0);
 return {chosen,degradedKeys,excluded,validEntries,duplicateWithinInput:validEntries-chosen.length};
}

// The pinned identity of a frozen legacy inventory: SHA-256 over its canonical form (chosen witnesses plus exclusions). An
// explicitly empty inventory has a digest too; omitting the argument is a different, refused state everywhere below.
export async function legacyInventoryIdentity(legacyFacts){
 if(!Array.isArray(legacyFacts))return {ok:false,reason:'legacy_inventory_required'};
 const canonical=canonicalLegacyInventory(legacyFacts);
 const material=JSON.stringify({entries:canonical.chosen.map(row=>[row.key,row.witnessedAt,row.sourceRef]),excluded:canonical.excluded.map(item=>[String(item.key),item.reason])});
 const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(material)))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
 return {ok:true,digest,...canonical};
}

// The frozen NON-legacy witnesses of the shared Stage A freeze (AIR-838 plan, `watchlistSeed`): every retained member / change / pointer member / ledger key the frozen bundle knew,
// with the time the frozen snapshot carried (never invented). They are carried into the acceptance set because retention may prune a retained witness between the freeze and the
// seed, and a live read can no longer discover it. Pinned by their own digest (witnesses plus the exclusions the freeze reported). Keys only: no Film join, no resolution.
const FROZEN_KINDS=['retained_member','ledger'];
const byText=(a,b)=>a<b?-1:a>b?1:0;
export async function frozenWitnessIdentity(frozenWitnesses,frozenExcluded=[]){
 if(!Array.isArray(frozenWitnesses)||!Array.isArray(frozenExcluded))return {ok:false,reason:'frozen_shape'};
 const seen=new Set(),rows=[];
 for(const item of frozenWitnesses){
  if(!item||typeof item!=='object')return {ok:false,reason:'frozen_shape'};
  const {key,witnessKind,witnessedAt,sourceRef}=item;
  if(typeof key!=='string'||!key.startsWith('letterboxd:')||key.length<=11||key.length>111||seen.has(key))return {ok:false,reason:'frozen_shape'};
  if(!FROZEN_KINDS.includes(witnessKind)||typeof sourceRef!=='string'||sourceRef.length<1||sourceRef.length>200)return {ok:false,reason:'frozen_shape'};
  if(witnessedAt!==null&&!(typeof witnessedAt==='string'&&witnessedAt.length>=1&&witnessedAt.length<=200))return {ok:false,reason:'frozen_shape'};
  seen.add(key);rows.push({key,witnessKind,witnessedAt,sourceRef});
 }
 const excluded=[];
 for(const item of frozenExcluded){
  if(!item||typeof item!=='object'||typeof item.reason!=='string'||(item.source!==undefined&&typeof item.source!=='string'))return {ok:false,reason:'frozen_shape'};
  excluded.push({key:item.key===null||item.key===undefined?null:String(item.key),reason:item.reason,source:item.source??null});
 }
 rows.sort((a,b)=>byText(a.key,b.key));
 excluded.sort((a,b)=>byText(String(a.key)+'|'+a.reason+'|'+a.source,String(b.key)+'|'+b.reason+'|'+b.source));
 const digest=await sha256Hex(JSON.stringify({witnesses:rows.map(row=>[row.key,row.witnessKind,row.witnessedAt,row.sourceRef]),excluded:excluded.map(item=>[item.key,item.reason,item.source])}));
 return {ok:true,digest,rows,excluded};
}
// The frozen block of an operation: omitted entirely (an operation without a shared freeze) or complete with its digest. A digest without witnesses, or witnesses whose digest
// differs from the pin, refuses before anything is read or written.
async function pinnedFrozen(frozenWitnesses,frozenExcluded,expectedFrozenDigest,{requireDigest}){
 if(frozenWitnesses===undefined){
  if(expectedFrozenDigest!==undefined&&expectedFrozenDigest!==null)return {ok:false,reason:'frozen_inventory_required'};
  return {ok:true,rows:[],digest:null,excluded:[]};
 }
 const identity=await frozenWitnessIdentity(frozenWitnesses,frozenExcluded??[]);
 if(!identity.ok)return identity;
 if(typeof expectedFrozenDigest!=='string')return {ok:false,reason:'frozen_digest_required'};
 if(expectedFrozenDigest!==identity.digest)return {ok:false,reason:'frozen_inventory_mismatch'};
 return identity;
}

async function pinnedInventory(legacyFacts,expectedLegacyDigest,{requireDigest}){
 if(legacyFacts===undefined)return {ok:false,reason:'legacy_inventory_required'};
 if(!Array.isArray(legacyFacts))return {ok:false,reason:'shape'};
 const identity=await legacyInventoryIdentity(legacyFacts);
 if(requireDigest&&typeof expectedLegacyDigest!=='string')return {ok:false,reason:'legacy_digest_required'};
 if(expectedLegacyDigest!==undefined&&expectedLegacyDigest!==null&&expectedLegacyDigest!==identity.digest)return {ok:false,reason:'legacy_inventory_mismatch'};
 return {ok:true,...identity};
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
// listed. legacy is over the caller's explicit frozen inventory (omitted input refuses; an explicit empty inventory is the
// demonstrably-empty case). Per-class missing counts may overlap; they are not a distinct union cardinality (seed reports the union).
// -> {ok:true,counts,missing} | {ok:false,reason}
export async function listingParity(source,{legacyFacts,frozenWitnesses}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(legacyFacts===undefined)return {ok:false,reason:'legacy_inventory_required'};
 if(!Array.isArray(legacyFacts))return {ok:false,reason:'shape'};
 if(frozenWitnesses!==undefined&&!Array.isArray(frozenWitnesses))return {ok:false,reason:'shape'};
 const cap=await readListingCapability(db);
 if(!cap.ok)return {ok:false,reason:'unavailable'};
 if(!cap.present)return {ok:false,reason:'schema_absent'};
 const missingEvidence=lid=>'NOT EXISTS (SELECT 1 FROM watchlist_listing_evidence e WHERE e.source_key=\'letterboxd:\'||'+lid+')';
 try{
  const counts={
   ledger:Number((await one(db,'SELECT COUNT(DISTINCT p.lid) AS n FROM watchlist_admission_pending p WHERE '+missingEvidence('p.lid')))?.n),
   retainedMembers:Number((await one(db,'SELECT COUNT(DISTINCT m.lid) AS n FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id WHERE '+missingEvidence('m.lid')))?.n),
   retainedChanges:Number((await one(db,'SELECT COUNT(DISTINCT c.lid) AS n FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id WHERE '+missingEvidence('c.lid')))?.n),
   pointerMembers:Number((await one(db,'SELECT COUNT(DISTINCT m.lid) AS n FROM watchlist_member m JOIN watchlist_current cur ON cur.id=1 AND cur.snapshot_id=m.snapshot_id WHERE '+missingEvidence('m.lid')))?.n),
  };
  const legacyKeys=canonicalLegacyInventory(legacyFacts).chosen.map(row=>row.key);
  const present=legacyKeys.length?await existingKeys(db,legacyKeys):new Set();
  counts.legacy=legacyKeys.length-present.size;
  if(frozenWitnesses!==undefined){
   const frozenKeys=[...new Set(frozenWitnesses.map(item=>item?.key))].filter(key=>typeof key==='string');
   const frozenPresent=frozenKeys.length?await existingKeys(db,frozenKeys):new Set();
   counts.frozen=frozenKeys.length-frozenPresent.size;
  }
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
  try{rows=(await db.prepare(LISTING_CATALOGUE_SQL).bind().all())?.results;}catch{return {ok:false,reason:'unavailable'};}
  if(!Array.isArray(rows)||!listingObjectsExact(rows))return {ok:false,reason:'unavailable'};
  try{if(Number((await one(db,'SELECT COUNT(*) AS n FROM watchlist_listing_capability'))?.n)!==0)return {ok:false,reason:'unavailable'};}catch{return {ok:false,reason:'unavailable'};}
 }else if(cap.present)return {ok:false,reason:'capability_present'};
 const outcome=await batch(db,[
  [guardOf(pointerGuardSql),[expectedPointerVersion]],
  ['INSERT INTO watchlist_listing_capability (id, mode, generation, captured_through, updated_at) VALUES (1,\'capture\',0,?,?)',[expectedPointerVersion,iso(now)]],
 ]);
 return outcome==='ok'?{ok:true,mode:'capture',generation:0,capturedThrough:expectedPointerVersion}:{ok:false,reason:outcome};
}

// Chunked conflict-targeted inserts of witness rows (each batch asserts the WHOLE approved envelope: capability row, pinned pointer, authority). Each insert is followed by its own
// `SELECT changes()`, so the seeded count is what the database reports for that chunk, never the number of rows attempted (an `ON CONFLICT DO NOTHING` that found the key present
// writes nothing). Returns {ok,seeded,proven} or a refusal; `proven` is false when any chunk's count was not answered in range.
async function witnessBatches(db,cap,rows,envelope){
 let seeded=0,proven=true;
 for(let at=0;at<rows.length;at+=LIMITS.legacyBatchRows){
  const slice=rows.slice(at,at+LIMITS.legacyBatchRows),statements=guardsFor(cap,envelope),caps=new Map();
  for(let from=0;from<slice.length;from+=LIMITS.legacyChunkRows){
   const chunk=slice.slice(from,from+LIMITS.legacyChunkRows);
   statements.push(['INSERT INTO watchlist_listing_evidence (source_key, witness_kind, witnessed_at, source_ref) VALUES '+chunk.map(()=>'(?,?,?,?)').join(',')+' ON CONFLICT(source_key) DO NOTHING',chunk.flatMap(row=>[row.key,row.witnessKind??'legacy_fact',row.witnessedAt,row.sourceRef])]);
   statements.push(CHANGED);caps.set(statements.length-1,chunk.length);
  }
  const outcome=await batchResults(db,statements,caps);
  if(outcome.outcome!=='ok')return {ok:false,reason:outcome.outcome,seeded:proven?seeded:null};
  if(outcome.proven)seeded+=outcome.changed.reduce((sum,value)=>sum+value,0);else proven=false;
 }
 return {ok:true,seeded:proven?seeded:null,proven};
}
const legacyRows=rows=>rows.map(row=>({...row,witnessKind:'legacy_fact'}));

// The authority marker, read for the envelope pin: d1 and writes open at the pinned generation.
async function authorityAtPin(db,generation){
 if(!Number.isInteger(generation))return true;
 try{
  const row=await one(db,'SELECT mode, generation, writes FROM watchlist_authority WHERE id=1');
  return Boolean(row)&&row.mode==='d1'&&row.writes==='open'&&Number(row.generation)===generation;
 }catch{return false;}
}

// ---- seed (one time, create-only, set-based, bounded by the pinned pointer) --
// Witness order per ADR 0246 7.1 as refined by review: timed witnesses first in class order (legacy timed facts, the frozen retained witnesses that carry a usable time, still-retained
// promoted members, usable retained added/removed change rows, the current pointer's members), then untimed witnesses (legacy facts with unknown/degraded time, the frozen untimed
// retained witnesses, the untimed live retained rows, the frozen ledger keys, then every admission-ledger row of any state). Restartable: conflict-targeted inserts keep the first
// recorded witness and EVERY batch re-asserts the approved envelope (capability generation and prefix when pinned, pinned pointer, authority generation when pinned), so a pointer
// publication, a capability change, an authority change or a seal landing mid-seed stops the next batch whole and an earlier batch is never silently out of envelope.
// `expectedGeneration` / `expectedCapturedThrough` / `expectedAuthorityGeneration` are the operator's pins; omitted, the seed binds the generation it reads (the delivered behaviour).
export async function seedListingEvidence(source,{legacyFacts,expectedPointerVersion,expectedLegacyDigest=null,expectedGeneration,expectedCapturedThrough,expectedAuthorityGeneration,frozenWitnesses,frozenExcluded,expectedFrozenDigest,now}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Number.isInteger(expectedPointerVersion)||expectedPointerVersion<0||!isStamp(now))return {ok:false,reason:'shape'};
 for(const pin of [expectedGeneration,expectedCapturedThrough,expectedAuthorityGeneration])if(pin!==undefined&&!(Number.isInteger(pin)&&pin>=0))return {ok:false,reason:'shape'};
 const inventory=await pinnedInventory(legacyFacts,expectedLegacyDigest,{requireDigest:false});
 if(!inventory.ok)return inventory;
 const frozen=await pinnedFrozen(frozenWitnesses,frozenExcluded,expectedFrozenDigest,{requireDigest:false});
 if(!frozen.ok)return frozen;
 const cap=await readListingCapability(db);
 if(!cap.ok||!cap.present)return {ok:false,reason:'unavailable'};
 if(cap.mode!=='capture')return {ok:false,reason:'sealed'};
 if(expectedGeneration!==undefined&&cap.generation!==expectedGeneration)return {ok:false,reason:'generation_moved'};
 if(expectedCapturedThrough!==undefined&&cap.capturedThrough!==expectedCapturedThrough)return {ok:false,reason:'captured_moved'};
 const pointer=await readPointer(db);
 if(!pointer)return {ok:false,reason:'unavailable'};
 if(pointer.version!==expectedPointerVersion)return {ok:false,reason:'pointer_moved'};
 if(!await authorityAtPin(db,expectedAuthorityGeneration))return {ok:false,reason:'authority_moved'};
 const envelope={pointerVersion:expectedPointerVersion,...(expectedAuthorityGeneration!==undefined?{authorityGeneration:expectedAuthorityGeneration}:{}),...(expectedCapturedThrough!==undefined?{capturedThrough:expectedCapturedThrough}:{})};
 let inputUnion,presentAtStart;
 try{
  const classes0={
   retainedMembers:new Set((await many(db,'SELECT DISTINCT m.lid AS lid FROM watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id WHERE s.version<=?', [expectedPointerVersion])).map(row=>'letterboxd:'+row.lid)),
   retainedChanges:new Set((await many(db,'SELECT DISTINCT c.lid AS lid FROM watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id WHERE s.version<=?', [expectedPointerVersion])).map(row=>'letterboxd:'+row.lid)),
   pointerMembers:new Set((await many(db,'SELECT DISTINCT m.lid AS lid FROM watchlist_member m JOIN watchlist_current cur ON cur.id=1 AND cur.snapshot_id=m.snapshot_id WHERE cur.version=?', [expectedPointerVersion])).map(row=>'letterboxd:'+row.lid)),
   ledger:new Set((await many(db,'SELECT DISTINCT p.lid AS lid FROM watchlist_admission_pending p WHERE p.first_seen_version<=?', [expectedPointerVersion])).map(row=>'letterboxd:'+row.lid)),
  };
  inputUnion=new Set([...inventory.chosen.map(row=>row.key),...frozen.rows.map(row=>row.key),...classes0.retainedMembers,...classes0.retainedChanges,...classes0.pointerMembers,...classes0.ledger]);
  presentAtStart=inputUnion.size?await existingKeys(db,[...inputUnion]):new Set();
 }catch{return {ok:false,reason:'unavailable'};}
 const presentBefore=presentAtStart;
 const chosenKeys=inventory.chosen.map(row=>row.key);
 const fresh=async rows=>{if(!rows.length)return [];const present=await existingKeys(db,rows.map(row=>row.key));return rows.filter(row=>!present.has(row.key));};
 const frozenTimed=frozen.rows.filter(row=>row.witnessKind==='retained_member'&&row.witnessedAt!==null);
 const frozenUntimed=frozen.rows.filter(row=>row.witnessKind==='retained_member'&&row.witnessedAt===null);
 const frozenLedger=frozen.rows.filter(row=>row.witnessKind==='ledger');
 const timed=inventory.chosen.filter(row=>row.witnessedAt!==null&&!presentBefore.has(row.key));
 const untimedAll=inventory.chosen.filter(row=>row.witnessedAt===null);
 const fail=(step,reason,seeded)=>({ok:false,reason,legacyDigest:inventory.digest,step,...(seeded!==undefined?{seededLegacy:seeded}:{})});
 let legacySeeded=0,frozenSeeded=0,proven=true;
 const take=(phase,target)=>{if(phase.proven===false)proven=false;else if(target==='legacy')legacySeeded+=phase.seeded;else frozenSeeded+=phase.seeded;};
 const phase1=await witnessBatches(db,cap,legacyRows(timed),envelope);
 if(!phase1.ok)return fail('legacy_timed',phase1.reason,phase1.seeded);
 take(phase1,'legacy');
 let step='frozen_timed';
 try{
  const pa=await witnessBatches(db,cap,await fresh(frozenTimed),envelope);
  if(!pa.ok)return fail(step,pa.reason);
  take(pa,'frozen');
 }catch{return fail(step,'unavailable');}
 const liveGuards=()=>guardsFor(cap,envelope);
 const d1Timed=await batchResults(db,[
  ...liveGuards(),
  [INSERT_MEMBERS_T,[expectedPointerVersion]],CHANGED,
  [INSERT_CHANGES_T,[expectedPointerVersion]],CHANGED,
  [INSERT_POINTER_T,[expectedPointerVersion]],CHANGED,
 ]);
 if(d1Timed.outcome!=='ok')return fail('live_timed',d1Timed.outcome);
 const [timedMembers,timedChanges,timedPointer]=d1Timed.changed;
 let untimedFresh=[];
 try{untimedFresh=await fresh(untimedAll);}catch{return fail('legacy_untimed','unavailable');}
 const phase3=await witnessBatches(db,cap,legacyRows(untimedFresh),envelope);
 if(!phase3.ok)return fail('legacy_untimed',phase3.reason,phase1.seeded===null||phase3.seeded===null?null:phase1.seeded+phase3.seeded);
 take(phase3,'legacy');
 try{
  const pb=await witnessBatches(db,cap,await fresh(frozenUntimed),envelope);
  if(!pb.ok)return fail('frozen_untimed',pb.reason);
  take(pb,'frozen');
 }catch{return fail('frozen_untimed','unavailable');}
 const d1Untimed=await batchResults(db,[
  ...liveGuards(),
  [INSERT_MEMBERS_U,[expectedPointerVersion]],CHANGED,
  [INSERT_CHANGES_U,[expectedPointerVersion]],CHANGED,
  [INSERT_POINTER_U,[expectedPointerVersion]],CHANGED,
 ]);
 if(d1Untimed.outcome!=='ok')return fail('live_untimed',d1Untimed.outcome);
 const [untimedMembers,untimedChanges,untimedPointer]=d1Untimed.changed;
 try{
  const pc=await witnessBatches(db,cap,await fresh(frozenLedger),envelope);
  if(!pc.ok)return fail('frozen_ledger',pc.reason);
  take(pc,'frozen');
 }catch{return fail('frozen_ledger','unavailable');}
 const ledgerBatch=await batchResults(db,[
  ...liveGuards(),
  [INSERT_LEDGER,[expectedPointerVersion]],CHANGED,
 ]);
 if(ledgerBatch.outcome!=='ok')return fail('live_ledger',ledgerBatch.outcome);
 const accountingProven=proven&&d1Timed.proven&&d1Untimed.proven&&ledgerBatch.proven;
 const sum=(...values)=>accountingProven?values.reduce((total,value)=>total+value,0):null;
 const classes={
  retainedMembers:{seeded:sum(timedMembers,untimedMembers)},retainedChanges:{seeded:sum(timedChanges,untimedChanges)},pointerMembers:{seeded:sum(timedPointer,untimedPointer)},
  ledger:{seeded:sum(ledgerBatch.changed[0])},...(frozenWitnesses!==undefined?{frozen:{seeded:accountingProven?frozenSeeded:null}}:{}),
 };
 const seededLegacy=accountingProven?legacySeeded:null;
 const seededTotal=accountingProven?legacySeeded+frozenSeeded+classes.retainedMembers.seeded+classes.retainedChanges.seeded+classes.pointerMembers.seeded+classes.ledger.seeded:null;
 const alreadyPresent=presentBefore.size;
 const parity=await listingParity(db,{legacyFacts,...(frozenWitnesses!==undefined?{frozenWitnesses}:{})});
 return {
  ok:true,accountingProven,legacyDigest:inventory.digest,...(frozen.digest?{frozenDigest:frozen.digest}:{}),
  legacy:{input:legacyFacts.length,seeded:seededLegacy,alreadyPresent:chosenKeys.filter(key=>presentBefore.has(key)).length,duplicateWithinInput:inventory.duplicateWithinInput,coveredByOtherWitness:accountingProven?chosenKeys.filter(key=>!presentBefore.has(key)).length-legacySeeded:null,degradedTime:inventory.degradedKeys,excluded:inventory.excluded},
  ...(frozenWitnesses!==undefined?{frozen:{witnesses:frozen.rows.length,excluded:frozen.excluded.length}}:{}),
  classes,
  // `reconciled`: every distinct input key was either already present or inserted by exactly one of this run's statements. False (with proven counts) means a key was written by someone
  // else during the run or an input was not covered: the operator treats it as a reconciliation case, never a pass.
  accounting:{inputDistinct:inputUnion.size,seeded:seededTotal,alreadyPresent,...(expectedGeneration!==undefined?{reconciled:accountingProven?seededTotal+alreadyPresent===inputUnion.size:null}:{}),excluded:inventory.excluded.length,unknownPrehistory:'unobservable_not_counted_as_input'},
  parity,
 };
}

// ---- catch-up ----------------------------------------------------------------
// Re-seeds the retained witnesses above captured_through and advances the prefix to the pinned pointer version, in one fenced batch
// guarded by the capability generation, the expected prefix, the pinned pointer and (when pinned) the authority generation. The same pinned legacy inventory and digest as
// the seed are required (the inventory itself is not re-read from D1 here), and the frozen witnesses when the freeze carries them. Ledger rows are scoped by first_seen_version in
// (captured_through, pinned]; anything still missing afterwards is the seal's parity refusal, never a silent advance.
export async function catchUpListingEvidence(source,{expectedCapturedThrough,expectedPointerVersion,expectedGeneration,expectedAuthorityGeneration,legacyFacts,expectedLegacyDigest,frozenWitnesses,frozenExcluded,expectedFrozenDigest,now}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(![expectedCapturedThrough,expectedPointerVersion,expectedGeneration].every(value=>Number.isInteger(value)&&value>=0)||expectedPointerVersion<expectedCapturedThrough||!isStamp(now))return {ok:false,reason:'shape'};
 if(expectedAuthorityGeneration!==undefined&&!(Number.isInteger(expectedAuthorityGeneration)&&expectedAuthorityGeneration>=0))return {ok:false,reason:'shape'};
 const inventory=await pinnedInventory(legacyFacts,expectedLegacyDigest,{requireDigest:true});
 if(!inventory.ok)return inventory;
 const frozen=await pinnedFrozen(frozenWitnesses,frozenExcluded,expectedFrozenDigest,{requireDigest:true});
 if(!frozen.ok)return frozen;
 const cap=await readListingCapability(db);
 if(!cap.ok||!cap.present)return {ok:false,reason:'unavailable'};
 if(cap.mode!=='capture')return {ok:false,reason:'sealed'};
 if(cap.generation!==expectedGeneration)return {ok:false,reason:'generation_moved'};
 if(cap.capturedThrough!==expectedCapturedThrough)return {ok:false,reason:'captured_moved'};
 const pointer=await readPointer(db);
 if(!pointer)return {ok:false,reason:'unavailable'};
 if(pointer.version!==expectedPointerVersion)return {ok:false,reason:'pointer_moved'};
 if(!await authorityAtPin(db,expectedAuthorityGeneration))return {ok:false,reason:'authority_moved'};
 const result=await batchResults(db,[
  ...guardsFor(cap,{pointerVersion:expectedPointerVersion,capturedThrough:expectedCapturedThrough,...(expectedAuthorityGeneration!==undefined?{authorityGeneration:expectedAuthorityGeneration}:{})}),
  [INSERT_MEMBERS_T,[expectedPointerVersion]],CHANGED,
  [INSERT_CHANGES_T,[expectedPointerVersion]],CHANGED,
  [INSERT_POINTER_T,[expectedPointerVersion]],CHANGED,
  [INSERT_MEMBERS_U,[expectedPointerVersion]],CHANGED,
  [INSERT_CHANGES_U,[expectedPointerVersion]],CHANGED,
  [INSERT_POINTER_U,[expectedPointerVersion]],CHANGED,
  [INSERT_LEDGER_CATCHUP,[expectedCapturedThrough,expectedPointerVersion]],CHANGED,
  ['UPDATE watchlist_listing_capability SET captured_through=?, updated_at=? WHERE id=1 AND mode=\'capture\' AND generation=? AND captured_through=?',[expectedPointerVersion,iso(now),expectedGeneration,expectedCapturedThrough]],
 ]);
 if(result.outcome!=='ok')return {ok:false,reason:result.outcome};
 const [timedMembers,timedChanges,timedPointer,untimedMembers,untimedChanges,untimedPointer,seededLedger]=result.changed;
 const accountingProven=result.proven;
 const count=value=>accountingProven?value:null;
 return {ok:true,accountingProven,capturedThrough:expectedPointerVersion,legacyDigest:inventory.digest,...(frozen.digest?{frozenDigest:frozen.digest}:{}),classes:{retainedMembers:{seeded:accountingProven?timedMembers+untimedMembers:null},retainedChanges:{seeded:accountingProven?timedChanges+untimedChanges:null},pointerMembers:{seeded:accountingProven?timedPointer+untimedPointer:null},ledger:{seeded:count(seededLedger)}},parity:await listingParity(db,{legacyFacts,...(frozenWitnesses!==undefined?{frozenWitnesses}:{})})};
}

// ---- seal --------------------------------------------------------------------
// One fenced batch: the caller must present the same pinned legacy inventory and digest the seed returned (an omitted or different
// inventory refuses before anything is read or written), the keyed parity of every D1-resident witness class (and the frozen witnesses) is re-asserted, captured_through must equal
// the pinned pointer version, and the flip bumps the generation by exactly one, arming the migration-owned seal fence. Refusal writes nothing.
export async function sealListingEvidence(source,{expectedGeneration,expectedPointerVersion,expectedAuthorityGeneration,legacyFacts,expectedLegacyDigest,frozenWitnesses,frozenExcluded,expectedFrozenDigest,now}={}){
 const db=database(source);
 if(!db)return {ok:false,reason:'unavailable'};
 if(!Number.isInteger(expectedGeneration)||expectedGeneration<0||!Number.isInteger(expectedPointerVersion)||expectedPointerVersion<0||!isStamp(now))return {ok:false,reason:'shape'};
 if(expectedAuthorityGeneration!==undefined&&!(Number.isInteger(expectedAuthorityGeneration)&&expectedAuthorityGeneration>=0))return {ok:false,reason:'shape'};
 const inventory=await pinnedInventory(legacyFacts,expectedLegacyDigest,{requireDigest:true});
 if(!inventory.ok)return inventory;
 const frozen=await pinnedFrozen(frozenWitnesses,frozenExcluded,expectedFrozenDigest,{requireDigest:true});
 if(!frozen.ok)return frozen;
 const cap=await readListingCapability(db);
 if(!cap.ok||!cap.present)return {ok:false,reason:'unavailable'};
 if(cap.mode!=='capture')return {ok:false,reason:'sealed'};
 if(cap.generation!==expectedGeneration)return {ok:false,reason:'generation_moved'};
 if(cap.capturedThrough!==expectedPointerVersion)return {ok:false,reason:'lagged',capturedThrough:cap.capturedThrough};
 const pointer=await readPointer(db);
 if(!pointer)return {ok:false,reason:'unavailable'};
 if(pointer.version!==expectedPointerVersion)return {ok:false,reason:'pointer_moved'};
 if(!await authorityAtPin(db,expectedAuthorityGeneration))return {ok:false,reason:'authority_moved'};
 const parity=await listingParity(db,{legacyFacts,...(frozenWitnesses!==undefined?{frozenWitnesses}:{})});
 if(!parity.ok)return parity;
 if(parity.missing>0)return {ok:false,reason:'parity',counts:parity.counts};
 const missingGuard=(from,alias)=>'CASE WHEN NOT EXISTS (SELECT 1 FROM '+from+' WHERE NOT EXISTS (SELECT 1 FROM watchlist_listing_evidence e WHERE e.source_key=\'letterboxd:\'||'+alias+'.lid)) THEN 1 ELSE 0 END';
 const outcome=await batch(db,[
  ...guardsFor(cap,{pointerVersion:expectedPointerVersion,capturedThrough:expectedPointerVersion,...(expectedAuthorityGeneration!==undefined?{authorityGeneration:expectedAuthorityGeneration}:{})}),
  [guardOf(missingGuard('watchlist_admission_pending p','p')),[]],
  [guardOf(missingGuard('watchlist_member m JOIN watchlist_snapshot s ON s.snapshot_id=m.snapshot_id','m')),[]],
  [guardOf(missingGuard('watchlist_change c JOIN watchlist_snapshot s ON s.snapshot_id=c.snapshot_id','c')),[]],
  ['UPDATE watchlist_listing_capability SET mode=\'sealed\', generation=generation+1, updated_at=? WHERE id=1 AND mode=\'capture\' AND generation=? AND captured_through=?',[iso(now),expectedGeneration,expectedPointerVersion]],
 ]);
 return outcome==='ok'?{ok:true,mode:'sealed',generation:expectedGeneration+1,legacyDigest:inventory.digest,...(frozen.digest?{frozenDigest:frozen.digest}:{})}:{ok:false,reason:outcome};
}

// ---- reader ------------------------------------------------------------------
// GET pin. One bound capability⋈pointer SELECT (`prepare().bind().first()`, the same published-binding path as the listing
// catalogue). Sealed only when the capability is sealed, captured_through equals the pointer version and (when a generation is
// pinned here) it matches. Anything else is typed unavailable, never an empty evidence set. This read does not scan
// sqlite_master: writers and operators still prove the seven listing objects through the listing-object catalogue. Missing tables are
// schema_absent. Consumers must use everListed with the Stage A flip generation pinned; the unpinned form proves no consumer
// availability.
// -> {state:'sealed',generation,capturedThrough,pointerVersion} | {state:'unavailable',reason,...}
export const LISTING_PIN_SQL='SELECT c.mode AS mode, c.generation AS generation, c.captured_through AS captured_through, cur.version AS pointer_version FROM watchlist_listing_capability c, watchlist_current cur WHERE c.id=1 AND cur.id=1';
const NO_SUCH_TABLE=/no such table/i;
export async function readListingEvidenceState(source,{expectedGeneration=null}={}){
 const db=database(source);
 if(!db)return {state:'unavailable',reason:'unavailable'};
 if(expectedGeneration!==null&&(!Number.isInteger(expectedGeneration)||expectedGeneration<0))return {state:'unavailable',reason:'shape'};
 let row;
 try{row=await db.prepare(LISTING_PIN_SQL).bind().first();}
 catch(error){return {state:'unavailable',reason:NO_SUCH_TABLE.test(String(error?.message||error))?'schema_absent':'unavailable'};}
 if(!row)return {state:'unavailable',reason:'schema_absent'};
 if(![row.generation,row.captured_through,row.pointer_version].every(value=>Number.isInteger(Number(value))))return {state:'unavailable',reason:'malformed_capability'};
 const generation=Number(row.generation),capturedThrough=Number(row.captured_through),pointerVersion=Number(row.pointer_version);
 if(row.mode!=='sealed')return {state:'unavailable',reason:'not_sealed',generation,capturedThrough,pointerVersion};
 if(capturedThrough!==pointerVersion)return {state:'unavailable',reason:'lagged',generation,capturedThrough,pointerVersion};
 if(expectedGeneration!==null&&expectedGeneration!==generation)return {state:'unavailable',reason:'generation_mismatch',generation,capturedThrough,pointerVersion};
 return {state:'sealed',generation,capturedThrough,pointerVersion};
}

// The Finds predicate core: is any of these verified source keys ever-listed evidence? The Stage A flip generation pin is REQUIRED
// (ADR 0246 7.1: evidence is read only at that generation): an omitted, invalid or mismatched pin is unavailable, never available.
// One indexed primary-key lookup per key chunk (at most EVER_LISTED_MAX_KEYS keys), only in the sealed state at the pinned
// generation. A Film admitted later with the verified claim is covered with no further write; nothing here creates a Film or a
// Personal row. I2 owns obtaining the flip generation and the routing; this function adds no gate of its own beyond the pin.
// -> {state:'available',generation,listed:[keys]} | {state:'unavailable',reason,...}
export async function everListed(source,keys,{expectedGeneration}={}){
 const db=database(source);
 if(!db)return {state:'unavailable',reason:'unavailable'};
 if(!Number.isInteger(expectedGeneration)||expectedGeneration<0)return {state:'unavailable',reason:'generation_required'};
 if(!Array.isArray(keys)||keys.length<1||keys.length>EVER_LISTED_MAX_KEYS||keys.some(key=>typeof key!=='string'||key.length<6||key.length>111||!(key.startsWith('letterboxd:')||key.startsWith('tmdb:'))))return {state:'unavailable',reason:'shape'};
 const state=await readListingEvidenceState(db,{expectedGeneration});
 if(state.state!=='sealed')return state;
 try{
  const found=await existingKeys(db,[...new Set(keys)]);
  return {state:'available',generation:state.generation,listed:keys.filter(key=>found.has(key))};
 }catch{return {state:'unavailable',reason:'unavailable'};}
}
