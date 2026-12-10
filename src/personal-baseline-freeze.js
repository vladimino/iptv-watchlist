// AIR-902 (ADR 0246 G2, Stage A). The reproducible FREEZE of the legacy Personal inventory: the exact READ-ONLY statements an owner-approved
// freeze operation runs, and the pure assembler that turns their raw rows into the manifest-pinned bundle `planPersonalBaseline` consumes
// (src/personal-baseline.js, AIR-838). OFFLINE and INERT: this module performs no I/O and holds no database handle; nothing in the Worker imports
// it. The live export itself is a separate owner-gated read (L0/L2 by the runbook) that this file neither performs nor authorizes: the operator
// runs `FREEZE_READS` against the production database through an approved read-only transport, saves the raw rows and hands them to the
// assembler. The Watchlist raw section is the same shape AIR-901 consumes (`documents.watchlist`); both cards share this one assembler so that
// there are not two incompatible freezes.
//
// Consistency. The legacy documents are partitioned into parts of one `etag` and are written by compare-and-swap, so one freeze is trusted only when
// (1) the ratings authority generation read BEFORE the reads equals the one read AFTER them (no legacy write interleaved), (2) every document's
// parts are contiguous from 0 under one etag, and (3) the Watchlist pointer names a retained snapshot. Anything else refuses `freeze_unstable` or
// `freeze_inconsistent`; nothing is repaired or guessed. A document that is absent is recorded as absent in the freeze provenance, and is bundled as
// `null` only for the sections the planner allows to be known-absent.
import {canonicalJson,sectionDigest} from './personal-baseline.js';

export const FREEZE_VERSION=1;
export class PersonalFreezeError extends Error{
 constructor(code,detail){super(detail?code+': '+detail:code);this.name='PersonalFreezeError';this.code=code;if(detail!==undefined)this.detail=detail;}
}
const refuse=(code,detail)=>new PersonalFreezeError(code,detail);
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const text=(a,b)=>(a<b?-1:a>b?1:0);
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

export const DOCUMENT_KEYS=Object.freeze({
 links:'letterboxd/facts/links.json',
 conflicts:'letterboxd/facts/conflicts.json',
 filmsListScan:'letterboxd/facts/scans/films-list.json',
 diaryHistory:'letterboxd/diary/history.json',
});
export const RECORD_PREFIX='letterboxd/facts/films/';
export const READ_PAGE=500;

// The READ-ONLY statements of one freeze, in order. Every one is a SELECT (the planner of the operator refuses anything else); the paged reads are
// keyset-ordered so a page boundary can never skip or repeat a row. `authority` is read first and last.
export const FREEZE_READS=Object.freeze({
 authority:()=>['SELECT mode,cutover,generation FROM ratings_domain_authority WHERE id=1',[]],
 documentsPage:(after={key:'',part:-1})=>['SELECT key,part,body,etag FROM ratings_document WHERE (key>? OR (key=? AND part>?)) AND (key IN (?,?,?,?) OR (key>=? AND key<?)) ORDER BY key,part LIMIT ?',
  [after.key,after.key,after.part,DOCUMENT_KEYS.links,DOCUMENT_KEYS.conflicts,DOCUMENT_KEYS.filmsListScan,DOCUMENT_KEYS.diaryHistory,RECORD_PREFIX,RECORD_PREFIX.slice(0,-1)+'0',READ_PAGE]],
 claimsPage:(after={film_id:'',scheme:'',value:''})=>["SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE scheme IN ('letterboxd','tmdb') AND (film_id>? OR (film_id=? AND (scheme>? OR (scheme=? AND value>?)))) ORDER BY film_id,scheme,value LIMIT ?",
  [after.film_id,after.film_id,after.scheme,after.scheme,after.value,READ_PAGE]],
 watchlistCurrent:()=>['SELECT version,snapshot_id FROM watchlist_current WHERE id=1',[]],
 watchlistSnapshots:()=>['SELECT snapshot_id,version,observed_at FROM watchlist_snapshot ORDER BY version',[]],
 watchlistMembersPage:(after={snapshot_id:'',lid:''})=>['SELECT snapshot_id,lid FROM watchlist_member WHERE (snapshot_id>? OR (snapshot_id=? AND lid>?)) ORDER BY snapshot_id,lid LIMIT ?',[after.snapshot_id,after.snapshot_id,after.lid,READ_PAGE]],
 watchlistChangesPage:(after={snapshot_id:'',kind:'',lid:''})=>['SELECT snapshot_id,kind,lid FROM watchlist_change WHERE (snapshot_id>? OR (snapshot_id=? AND (kind>? OR (kind=? AND lid>?)))) ORDER BY snapshot_id,kind,lid LIMIT ?',[after.snapshot_id,after.snapshot_id,after.kind,after.kind,after.lid,READ_PAGE]],
 watchlistLedger:()=>['SELECT lid,state,first_seen_version FROM watchlist_admission_pending ORDER BY lid',[]],
});
export const isReadOnlyStatement=sql=>/^\s*SELECT\b/i.test(sql)&&!/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|PRAGMA|ATTACH)\b/i.test(sql);

// ---- assembly ----
function assembleDocuments(rows){
 if(!Array.isArray(rows))throw refuse('freeze_inconsistent','documents');
 const byKey=new Map();
 for(const row of rows){
  if(!isObject(row)||typeof row.key!=='string'||!Number.isInteger(row.part)||row.part<0||typeof row.body!=='string'||typeof row.etag!=='string'||!row.etag.length)throw refuse('freeze_inconsistent','document row');
  if(!byKey.has(row.key))byKey.set(row.key,[]);
  byKey.get(row.key).push(row);
 }
 const docs=new Map();
 for(const [key,parts] of byKey){
  parts.sort((a,b)=>a.part-b.part);
  parts.forEach((p,i)=>{if(p.part!==i)throw refuse('freeze_inconsistent','non-contiguous parts of '+key);if(p.etag!==parts[0].etag)throw refuse('freeze_inconsistent','mixed etags in '+key);});
  let value;
  try{value=JSON.parse(parts.map(p=>p.body).join(''));}catch{throw refuse('freeze_inconsistent','unparsable document '+key);}
  docs.set(key,{value,etag:parts[0].etag,parts:parts.length});
 }
 return docs;
}
const claimRows=rows=>{
 if(!Array.isArray(rows))throw refuse('freeze_inconsistent','claims');
 return rows.map(r=>{
  if(!isObject(r)||typeof r.film_id!=='string'||typeof r.scheme!=='string'||typeof r.value!=='string')throw refuse('freeze_inconsistent','claim row');
  return {filmId:r.film_id,scheme:r.scheme,value:r.value,trusted:Number(r.trusted),conflicting:Number(r.conflicting)};
 }).sort((a,b)=>text(a.filmId,b.filmId)||text(a.scheme,b.scheme)||text(a.value,b.value));
};
function assembleWatchlist(raw){
 if(!isObject(raw))throw refuse('freeze_inconsistent','watchlist');
 for(const field of ['snapshots','members','changes','ledger'])if(!Array.isArray(raw[field]))throw refuse('freeze_inconsistent','watchlist.'+field);
 const current=raw.current??null;
 if(current!==null&&(!isObject(current)||!Number.isInteger(current.version)))throw refuse('freeze_inconsistent','watchlist current');
 const snapshots=raw.snapshots.map(s=>({snapshotId:s.snapshot_id,version:Number(s.version),observedAt:s.observed_at})).sort((a,b)=>a.version-b.version);
 const pointer=current&&current.snapshot_id?{snapshotId:current.snapshot_id,version:Number(current.version)}:null;
 if(pointer){
  const snap=snapshots.find(s=>s.snapshotId===pointer.snapshotId);
  if(!snap||snap.version!==pointer.version)throw refuse('freeze_inconsistent','watchlist pointer does not name a retained snapshot');
 }
 return {pointer,snapshots,
  members:raw.members.map(m=>({snapshotId:m.snapshot_id,lid:m.lid})).sort((a,b)=>text(a.snapshotId,b.snapshotId)||text(a.lid,b.lid)),
  changes:raw.changes.map(c=>({snapshotId:c.snapshot_id,kind:c.kind,lid:c.lid})).sort((a,b)=>text(a.snapshotId,b.snapshotId)||text(a.kind,b.kind)||text(a.lid,b.lid)),
  ledger:raw.ledger.map(l=>({lid:l.lid,state:l.state,firstSeenVersion:Number(l.first_seen_version)})).sort((a,b)=>text(a.lid,b.lid))};
}

// raw = {authorityBefore,authorityAfter:{mode,cutover,generation}, documents:[{key,part,body,etag}], claims:[...], watchlist:{current,snapshots,members,changes,ledger}}
export async function assembleFreezeBundle(raw,{manifestId,frozenAt}){
 if(typeof manifestId!=='string'||!manifestId.length||manifestId.length>200)throw refuse('invalid_manifest_id');
 if(typeof frozenAt!=='string'||!ISO.test(frozenAt))throw refuse('invalid_frozen_at');
 if(!isObject(raw))throw refuse('freeze_inconsistent','raw');
 const {authorityBefore:a,authorityAfter:b}=raw;
 if(!isObject(a)||!isObject(b))throw refuse('freeze_unstable','authority not read before and after');
 if(a.mode!=='d1'||a.cutover!=='open'||b.mode!==a.mode||b.cutover!==a.cutover)throw refuse('freeze_unstable','authority is not d1/open on both sides');
 if(Number(a.generation)!==Number(b.generation))throw refuse('freeze_unstable','generation moved '+a.generation+'->'+b.generation);
 const docs=assembleDocuments(raw.documents);
 const get=key=>docs.get(key)?.value??null;
 const records=[];
 for(const [key,doc] of [...docs].sort(([x],[y])=>text(x,y))){
  if(!key.startsWith(RECORD_PREFIX)||!key.endsWith('.json'))continue;
  const factKey=key.slice(RECORD_PREFIX.length,-'.json'.length);
  if(!factKey||factKey.includes('/'))throw refuse('freeze_inconsistent','record key '+key);
  if(!isObject(doc.value))throw refuse('freeze_inconsistent','record body '+key);
  records.push({factKey,record:doc.value});
 }
 const links=get(DOCUMENT_KEYS.links);
 if(links!==null&&!isObject(links))throw refuse('freeze_inconsistent','links');
 const documents={
  links:links??{},
  records,
  claims:claimRows(raw.claims),
  filmsListScan:get(DOCUMENT_KEYS.filmsListScan),
  diaryHistory:get(DOCUMENT_KEYS.diaryHistory),
  conflicts:get(DOCUMENT_KEYS.conflicts),
  watchlist:assembleWatchlist(raw.watchlist),
  reassignments:null, // known absent: the legacy store has no converted reassignment ledger before the first relational conversion
 };
 const pins=[];
 for(const key of Object.keys(documents).sort(text))pins.push({key,sha256:await sectionDigest(documents[key]??null)});
 const provenance={version:FREEZE_VERSION,authority:{mode:a.mode,cutover:a.cutover,generation:Number(a.generation)},
  documents:[...docs].filter(([key])=>!key.startsWith(RECORD_PREFIX)).map(([key,d])=>({key,parts:d.parts,etag:d.etag})).sort((x,y)=>text(x.key,y.key)),
  recordDocuments:records.length,
  absent:Object.entries(DOCUMENT_KEYS).filter(([,key])=>!docs.has(key)).map(([name])=>name).sort(text),
  claims:documents.claims.length,
  watchlist:{pointer:documents.watchlist.pointer,snapshots:documents.watchlist.snapshots.length,members:documents.watchlist.members.length,changes:documents.watchlist.changes.length,ledger:documents.watchlist.ledger.length}};
 return {manifest:{id:manifestId,complete:true,frozenAt,documents:pins,freeze:provenance},documents};
}
// The bundle's identity for the package pins: the SHA-256 over its manifest (which pins every section) in canonical form.
export const manifestDigest=bundle=>sectionDigest({id:bundle.manifest.id,frozenAt:bundle.manifest.frozenAt,documents:bundle.manifest.documents,freeze:bundle.manifest.freeze});
export {canonicalJson};
