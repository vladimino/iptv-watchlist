// AIR-902 (ADR 0246 G2, Stage A). The reproducible FREEZE of the legacy Personal inventory: the exact READ-ONLY statements an owner-approved
// freeze operation runs, and the pure assembler that turns their raw rows into the manifest-pinned bundle `planPersonalBaseline` consumes
// (src/personal-baseline.js, AIR-838). OFFLINE and INERT: this module performs no I/O and holds no database handle; nothing in the Worker imports
// it. The live export itself is a separate owner-gated read (L0/L2 by the runbook) that this file neither performs nor authorizes: the operator
// runs `FREEZE_READS` against the production database through an approved read-only transport, saves the raw rows and hands them to the
// assembler. The Watchlist raw section is the same shape AIR-901 consumes (`documents.watchlist`); both cards share this one assembler so that
// there are not two incompatible freezes.
//
// Consistency and completeness. D1 offers no read snapshot across statements, and counts or a generation number cannot show that a same-size
// replacement (a claim moved to another Film, a trusted flag swapped, a ledger state changed) did not happen mid-read. The freeze therefore reads
// every row set (document parts, Film claims, Watchlist snapshots, members, changes, ledger) TWICE, in two complete passes, and keeps an order
// independent canonical digest of each set per pass; the two passes must be identical, set by set, and so must the authority and Watchlist
// pointer pins and the inventory. The GUARANTEE IS DELIBERATELY NARROW: this is a repeatable, scoped observation with refusal on detected drift.
// It is NOT an atomic or point-in-time snapshot and does NOT prove that nothing changed: two equal paginated observations can still hide an
// A->B->A change or a mutation that fell between two page reads, and a change made before pass one is simply part of the observation. Nothing here
// holds writers, adds revision infrastructure or requires a stable Film count. Legacy writers keep running after the freeze, so the G3 catch-up must
// reconcile every later change (see `planBaselineDelta`) before any flip; Stage A needs no stronger proof than that. Refusals: `freeze_unstable`
// (a pin, the inventory or a row-set digest differs between the passes), `freeze_incomplete` (rows differ from the first-pass digests or the
// inventory, or a required document is absent), `freeze_inconsistent` (malformed rows or documents, a required document with malformed content,
// a read result of the wrong shape). Nothing is repaired, defaulted or guessed: the links document is required and must be a JSON object; an
// absent optional document is recorded as absent.
import {canonicalJson,sectionDigest,manifestDigest as manifestDigestOf} from './personal-baseline.js';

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
const DOC_WHERE='(key IN (?,?,?,?) OR (key>=? AND key<?))';
const DOC_PARAMS=()=>[DOCUMENT_KEYS.links,DOCUMENT_KEYS.conflicts,DOCUMENT_KEYS.filmsListScan,DOCUMENT_KEYS.diaryHistory,RECORD_PREFIX,RECORD_PREFIX.slice(0,-1)+'0'];

// The READ-ONLY statements of one freeze. Every one is a SELECT; the paged reads are keyset-ordered so a page boundary can never skip or repeat a row.
export const FREEZE_READS=Object.freeze({
 authority:()=>['SELECT mode,cutover,generation FROM ratings_domain_authority WHERE id=1',[]],
 claimAuthority:()=>['SELECT mode,cutover,generation FROM film_person_authority WHERE id=1',[]],
 watchlistCurrent:()=>['SELECT version,snapshot_id,revision,effects_drained_version FROM watchlist_current WHERE id=1',[]],
 documentsInventory:()=>['SELECT COUNT(*) AS parts,COUNT(DISTINCT key) AS keys,COALESCE(SUM(LENGTH(CAST(body AS BLOB))),0) AS bytes FROM ratings_document WHERE '+DOC_WHERE,DOC_PARAMS()],
 claimsInventory:()=>["SELECT COUNT(*) AS n,COALESCE(SUM(trusted),0) AS trusted,COALESCE(SUM(conflicting),0) AS conflicting FROM film_external_id WHERE scheme IN ('letterboxd','tmdb')",[]],
 watchlistInventory:()=>['SELECT (SELECT COUNT(*) FROM watchlist_snapshot) AS snapshots,(SELECT COUNT(*) FROM watchlist_member) AS members,(SELECT COUNT(*) FROM watchlist_change) AS changes,(SELECT COUNT(*) FROM watchlist_admission_pending) AS ledger',[]],
 documentsPage:(after={key:'',part:-1},limit=READ_PAGE)=>['SELECT key,part,body,etag FROM ratings_document WHERE (key>? OR (key=? AND part>?)) AND '+DOC_WHERE+' ORDER BY key,part LIMIT ?',
  [after.key,after.key,after.part,...DOC_PARAMS(),limit]],
 claimsPage:(after={film_id:'',scheme:'',value:''},limit=READ_PAGE)=>["SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE scheme IN ('letterboxd','tmdb') AND (film_id>? OR (film_id=? AND (scheme>? OR (scheme=? AND value>?)))) ORDER BY film_id,scheme,value LIMIT ?",
  [after.film_id,after.film_id,after.scheme,after.scheme,after.value,limit]],
 watchlistSnapshots:()=>['SELECT snapshot_id,version,observed_at FROM watchlist_snapshot ORDER BY version',[]],
 watchlistMembersPage:(after={snapshot_id:'',lid:''},limit=READ_PAGE)=>['SELECT snapshot_id,lid FROM watchlist_member WHERE (snapshot_id>? OR (snapshot_id=? AND lid>?)) ORDER BY snapshot_id,lid LIMIT ?',[after.snapshot_id,after.snapshot_id,after.lid,limit]],
 watchlistChangesPage:(after={snapshot_id:'',kind:'',lid:''},limit=READ_PAGE)=>['SELECT snapshot_id,kind,lid FROM watchlist_change WHERE (snapshot_id>? OR (snapshot_id=? AND (kind>? OR (kind=? AND lid>?)))) ORDER BY snapshot_id,kind,lid LIMIT ?',[after.snapshot_id,after.snapshot_id,after.kind,after.kind,after.lid,limit]],
 watchlistLedger:()=>['SELECT lid,state,first_seen_version FROM watchlist_admission_pending ORDER BY lid',[]],
});
export const isReadOnlyStatement=sql=>/^\s*SELECT\b/i.test(sql)&&!/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|PRAGMA|ATTACH)\b/i.test(sql);

// ---- collection (read-only; takes an explicit database handle, performs no write and is run only by an approved freeze) ----
const one=async(db,[sql,params])=>{if(!isReadOnlyStatement(sql))throw refuse('non_read_only_statement',sql.slice(0,40));return (await db.prepare(sql).bind(...params).first())??null;};
const all=async(db,[sql,params])=>{
 if(!isReadOnlyStatement(sql))throw refuse('non_read_only_statement',sql.slice(0,40));
 const result=await db.prepare(sql).bind(...params).all();
 if(!isObject(result)||!Array.isArray(result.results))throw refuse('freeze_inconsistent','read result of the wrong shape');
 if(result.results.some(row=>!isObject(row)))throw refuse('freeze_inconsistent','read row of the wrong shape');
 return result.results;
};
const cmpKey=(a,b)=>{for(const k of Object.keys(a)){if(a[k]<b[k])return -1;if(a[k]>b[k])return 1;}return 0;};
// Keyset paging: pages are bounded, the cursor key of every row is unique and strictly increasing across and inside pages, and the terminal page is the first short page.
async function pages(db,build,cursorOf,pageSize){
 const out=[];let after,previous=null;
 for(;;){
  const rows=await all(db,after===undefined?build(undefined,pageSize):build(after,pageSize));
  if(rows.length>pageSize)throw refuse('freeze_inconsistent','page larger than its limit');
  for(const row of rows){
   const key=cursorOf(row);
   if(previous&&cmpKey(previous,key)>=0)throw refuse('freeze_inconsistent','cursor keys are not unique and strictly increasing');
   previous=key;
  }
  out.push(...rows);
  if(rows.length<pageSize)return out;
  after=cursorOf(rows.at(-1));
 }
}
async function readPins(db){
 return {ratings:await one(db,FREEZE_READS.authority()),claimAuthority:await one(db,FREEZE_READS.claimAuthority()),watchlistCurrent:await one(db,FREEZE_READS.watchlistCurrent()),
  inventory:{documents:await one(db,FREEZE_READS.documentsInventory()),claims:await one(db,FREEZE_READS.claimsInventory()),watchlist:await one(db,FREEZE_READS.watchlistInventory())}};
}
async function readSets(db,pageSize){
 return {documents:await pages(db,FREEZE_READS.documentsPage,r=>({key:r.key,part:r.part}),pageSize),
  claims:await pages(db,FREEZE_READS.claimsPage,r=>({film_id:r.film_id,scheme:r.scheme,value:r.value}),pageSize),
  snapshots:await all(db,FREEZE_READS.watchlistSnapshots()),
  members:await pages(db,FREEZE_READS.watchlistMembersPage,r=>({snapshot_id:r.snapshot_id,lid:r.lid}),pageSize),
  changes:await pages(db,FREEZE_READS.watchlistChangesPage,r=>({snapshot_id:r.snapshot_id,kind:r.kind,lid:r.lid}),pageSize),
  ledger:await all(db,FREEZE_READS.watchlistLedger())};
}
// An order-independent canonical digest of one row set.
export const rowSetDigest=rows=>sectionDigest([...rows].map(row=>canonicalJson(row)).sort());
const SET_NAMES=['documents','claims','snapshots','members','changes','ledger'];
const rowSets=async sets=>Object.fromEntries(await Promise.all(SET_NAMES.map(async name=>[name,await rowSetDigest(sets[name])])));
export async function collectFreezeRaw(db,{pageSize=READ_PAGE}={}){
 if(!Number.isInteger(pageSize)||pageSize<1||pageSize>READ_PAGE)throw refuse('invalid_page_size');
 const before=await readPins(db);
 const first=await readSets(db,pageSize);
 before.rowSets=await rowSets(first);
 const second=await readSets(db,pageSize);
 const after=await readPins(db);
 after.rowSets=await rowSets(second);
 return {pins:{before,after},documents:first.documents,claims:first.claims,
  watchlist:{current:before.watchlistCurrent,snapshots:first.snapshots,members:first.members,changes:first.changes,ledger:first.ledger}};
}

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

// raw = {pins:{before,after}, documents:[{key,part,body,etag}], claims:[...], watchlist:{current,snapshots,members,changes,ledger}} as `collectFreezeRaw` returns it
// (pins = {ratings, claimAuthority, watchlistCurrent, inventory:{documents,claims,watchlist}}).
export async function assembleFreezeBundle(raw,{manifestId,frozenAt}){
 if(typeof manifestId!=='string'||!manifestId.length||manifestId.length>200)throw refuse('invalid_manifest_id');
 if(typeof frozenAt!=='string'||!ISO.test(frozenAt))throw refuse('invalid_frozen_at');
 if(!isObject(raw))throw refuse('freeze_inconsistent','raw');
 const pins=raw.pins;
 if(!isObject(pins)||!isObject(pins.before)||!isObject(pins.after))throw refuse('freeze_unstable','pins not read before and after');
 const {before:a,after:b}=pins;
 for(const side of [a,b])if(!isObject(side.ratings)||!isObject(side.claimAuthority)||!isObject(side.inventory)||!isObject(side.inventory.documents)||!isObject(side.inventory.claims)||!isObject(side.inventory.watchlist)||!isObject(side.watchlistCurrent))throw refuse('freeze_incomplete','pin or inventory absent');
 if(a.ratings.mode!=='d1'||a.ratings.cutover!=='open')throw refuse('freeze_unstable','ratings authority is not d1/open');
 if(!isObject(a.rowSets)||!isObject(b.rowSets)||SET_NAMES.some(name=>typeof a.rowSets[name]!=='string'||typeof b.rowSets[name]!=='string'))throw refuse('freeze_unstable','row-set digests of both passes are required');
 if(canonicalJson(a)!==canonicalJson(b))throw refuse('freeze_unstable','a pin, the inventory or a row set differs between the first and the second pass');
 const inv=a.inventory,enc=new TextEncoder();
 const need=(ok,what)=>{if(!ok)throw refuse('freeze_incomplete',what);};
 if(!Array.isArray(raw.documents))throw refuse('freeze_inconsistent','documents');
 // Document completeness is proven BEFORE any part is parsed, so a dropped terminal part is `freeze_incomplete`, never a parse accident.
 need(raw.documents.length===Number(inv.documents.parts),'document parts '+raw.documents.length+' != '+inv.documents.parts);
 need(new Set(raw.documents.map(r=>r?.key)).size===Number(inv.documents.keys),'document keys != '+inv.documents.keys);
 need(raw.documents.reduce((n,r)=>n+(typeof r?.body==='string'?enc.encode(r.body).length:0),0)===Number(inv.documents.bytes),'document bytes');
 const docs=assembleDocuments(raw.documents);
 if(!docs.has(DOCUMENT_KEYS.links))throw refuse('freeze_incomplete','required document absent: links');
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
 if(!isObject(links))throw refuse('freeze_inconsistent','the required links document is not a JSON object');
 const documents={
  links,
  records,
  claims:claimRows(raw.claims),
  filmsListScan:get(DOCUMENT_KEYS.filmsListScan),
  diaryHistory:get(DOCUMENT_KEYS.diaryHistory),
  conflicts:get(DOCUMENT_KEYS.conflicts),
  watchlist:assembleWatchlist(raw.watchlist),
  reassignments:null, // known absent: the legacy store has no converted reassignment ledger before the first relational conversion
 };
 // Completeness: the rows in hand must equal the inventory that was read before and after them.
 need(documents.claims.length===Number(inv.claims.n),'claim rows '+documents.claims.length+' != '+inv.claims.n);
 need(documents.claims.reduce((n,c)=>n+c.trusted,0)===Number(inv.claims.trusted)&&documents.claims.reduce((n,c)=>n+c.conflicting,0)===Number(inv.claims.conflicting),'claim totals');
 const w=documents.watchlist;
 need(w.snapshots.length===Number(inv.watchlist.snapshots)&&w.members.length===Number(inv.watchlist.members)&&w.changes.length===Number(inv.watchlist.changes)&&w.ledger.length===Number(inv.watchlist.ledger),'watchlist witness counts');
 const cur=a.watchlistCurrent;
 need(Number(cur.version)===(w.pointer?w.pointer.version:0)&&(cur.snapshot_id??null)===(w.pointer?w.pointer.snapshotId:null),'watchlist pointer pin');
 // the rows in hand must be exactly the rows of the first pass (an order-independent digest per set)
 const mine=await rowSets({documents:raw.documents,claims:raw.claims,snapshots:raw.watchlist.snapshots,members:raw.watchlist.members,changes:raw.watchlist.changes,ledger:raw.watchlist.ledger});
 for(const name of SET_NAMES)need(isObject(a.rowSets)&&a.rowSets[name]===mine[name],'row set digest '+name);
 const sectionPins=[];
 for(const key of Object.keys(documents).sort(text))sectionPins.push({key,sha256:await sectionDigest(documents[key]??null)});
 const provenance={version:FREEZE_VERSION,authority:{ratings:a.ratings,claims:a.claimAuthority,watchlist:a.watchlistCurrent},inventory:a.inventory,rowSets:a.rowSets,
  documents:[...docs].filter(([key])=>!key.startsWith(RECORD_PREFIX)).map(([key,d])=>({key,parts:d.parts,etag:d.etag})).sort((x,y)=>text(x.key,y.key)),
  recordDocuments:records.length,
  absent:Object.entries(DOCUMENT_KEYS).filter(([,key])=>!docs.has(key)).map(([name])=>name).sort(text),
  claims:documents.claims.length,
  watchlist:{pointer:documents.watchlist.pointer,snapshots:documents.watchlist.snapshots.length,members:documents.watchlist.members.length,changes:documents.watchlist.changes.length,ledger:documents.watchlist.ledger.length}};
 return {manifest:{id:manifestId,complete:true,frozenAt,documents:sectionPins,freeze:provenance},documents};
}
// The bundle's identity for the package pins: the SHA-256 over its WHOLE manifest (id, completeness flag, freeze instant, every section pin and the
// freeze provenance) in canonical form. This is the one shared definition: it is the manifest digest that `legacyInventory.manifestDigest` of the
// AIR-901 planner carries (`sectionDigest(manifest)`), so the same generated bundle yields one digest for both cards.
export const manifestDigest=bundle=>manifestDigestOf(bundle.manifest);
export {canonicalJson};
// The read helpers (SELECT-only guard, shape checks, keyset paging) are shared with the baseline recovery capture.
export {one,all,pages};
