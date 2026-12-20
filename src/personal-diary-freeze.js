// AIR-906 (ADR 0246 G2, Stage B). The reproducible FREEZE of the legacy Diary Stage B documents: viewing history,
// the Diary cursor and the removal-rating lookup queue, plus the Film claims that attribute a Letterboxd id to a
// canonical Film. The exact READ-ONLY statements an owner-approved freeze operation runs, and the pure assembler
// that turns their raw rows into the manifest-pinned bundle `planDiaryBaseline` consumes
// (src/personal-diary-import.js). OFFLINE and INERT: this module performs no I/O and holds no database handle;
// nothing in the Worker imports it. Producing the raw rows from production is a separate owner-gated read.
//
// Two complete passes, order-independent canonical digests per set, pins before and after. Guarantee, stated
// narrowly: a repeatable, scoped observation with refusal on detected drift — not an atomic snapshot. Legacy
// writers keep running, so G3 must reconcile later change before any Stage B flip. Refusals: `freeze_unstable`,
// `freeze_incomplete`, `freeze_inconsistent`. Nothing is repaired or guessed. Stage A freeze (AIR-902) is not
// reused or mutated: it already served the live Stage A import and does not read the cursor or the removal queue.
import {canonicalJson,sectionDigest,manifestDigest as manifestDigestOf} from './personal-baseline.js';

export const FREEZE_VERSION=1;
export class PersonalDiaryFreezeError extends Error{
 constructor(code,detail){super(detail?code+': '+detail:code);this.name='PersonalDiaryFreezeError';this.code=code;if(detail!==undefined)this.detail=detail;}
}
const refuse=(code,detail)=>new PersonalDiaryFreezeError(code,detail);
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const text=(a,b)=>(a<b?-1:a>b?1:0);
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

export const DOCUMENT_KEYS=Object.freeze({
 diaryHistory:'letterboxd/diary/history.json',
 diaryState:'letterboxd/diary/state.json',
 removalQueue:'enrichment/removal-rating-lookups.json',
});
export const READ_PAGE=500;
const DOC_WHERE='key IN (?,?,?)';
const DOC_PARAMS=()=>[DOCUMENT_KEYS.diaryHistory,DOCUMENT_KEYS.diaryState,DOCUMENT_KEYS.removalQueue];

export const FREEZE_READS=Object.freeze({
 authority:()=>['SELECT mode,cutover,generation FROM ratings_domain_authority WHERE id=1',[]],
 stageA:()=>["SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage='A'",[]],
 stageB:()=>["SELECT stage,state,generation,flip_generation FROM personal_stage WHERE stage='B'",[]],
 documentsInventory:()=>['SELECT COUNT(*) AS parts,COUNT(DISTINCT key) AS keys,COALESCE(SUM(LENGTH(CAST(body AS BLOB))),0) AS bytes FROM ratings_document WHERE '+DOC_WHERE,DOC_PARAMS()],
 claimsInventory:()=>["SELECT COUNT(*) AS n,COALESCE(SUM(trusted),0) AS trusted,COALESCE(SUM(conflicting),0) AS conflicting FROM film_external_id WHERE scheme IN ('letterboxd','tmdb')",[]],
 documentsPage:(after={key:'',part:-1},limit=READ_PAGE)=>['SELECT key,part,body,etag FROM ratings_document WHERE (key>? OR (key=? AND part>?)) AND '+DOC_WHERE+' ORDER BY key,part LIMIT ?',
  [after.key,after.key,after.part,...DOC_PARAMS(),limit]],
 claimsPage:(after={film_id:'',scheme:'',value:''},limit=READ_PAGE)=>["SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE scheme IN ('letterboxd','tmdb') AND (film_id>? OR (film_id=? AND (scheme>? OR (scheme=? AND value>?)))) ORDER BY film_id,scheme,value LIMIT ?",
  [after.film_id,after.film_id,after.scheme,after.scheme,after.value,limit]],
});
export const isReadOnlyStatement=sql=>/^\s*SELECT\b/i.test(sql)&&!/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|PRAGMA|ATTACH)\b/i.test(sql);

const one=async(db,[sql,params])=>{if(!isReadOnlyStatement(sql))throw refuse('non_read_only_statement',sql.slice(0,40));return (await db.prepare(sql).bind(...params).first())??null;};
const all=async(db,[sql,params])=>{
 if(!isReadOnlyStatement(sql))throw refuse('non_read_only_statement',sql.slice(0,40));
 const result=await db.prepare(sql).bind(...params).all();
 if(!isObject(result)||!Array.isArray(result.results))throw refuse('freeze_inconsistent','read result of the wrong shape');
 if(result.results.some(row=>!isObject(row)))throw refuse('freeze_inconsistent','read row of the wrong shape');
 return result.results;
};
const cmpKey=(a,b)=>{for(const k of Object.keys(a)){if(a[k]<b[k])return -1;if(a[k]>b[k])return 1;}return 0;};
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
 return {ratings:await one(db,FREEZE_READS.authority()),stageA:await one(db,FREEZE_READS.stageA()),stageB:await one(db,FREEZE_READS.stageB()),
  inventory:{documents:await one(db,FREEZE_READS.documentsInventory()),claims:await one(db,FREEZE_READS.claimsInventory())}};
}
async function readSets(db,pageSize){
 return {documents:await pages(db,FREEZE_READS.documentsPage,r=>({key:r.key,part:r.part}),pageSize),
  claims:await pages(db,FREEZE_READS.claimsPage,r=>({film_id:r.film_id,scheme:r.scheme,value:r.value}),pageSize)};
}
export const rowSetDigest=rows=>sectionDigest([...rows].map(row=>canonicalJson(row)).sort());
const SET_NAMES=['documents','claims'];
const rowSets=async sets=>Object.fromEntries(await Promise.all(SET_NAMES.map(async name=>[name,await rowSetDigest(sets[name])])));
export async function collectFreezeRaw(db,{pageSize=READ_PAGE}={}){
 if(!Number.isInteger(pageSize)||pageSize<1||pageSize>READ_PAGE)throw refuse('invalid_page_size');
 const before=await readPins(db);
 const first=await readSets(db,pageSize);
 before.rowSets=await rowSets(first);
 const second=await readSets(db,pageSize);
 const after=await readPins(db);
 after.rowSets=await rowSets(second);
 return {pins:{before,after},documents:first.documents,claims:first.claims};
}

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
const stageAOpen=row=>isObject(row)&&row.stage==='A'&&row.state==='open'&&row.flip_generation!=null&&Number(row.generation)===Number(row.flip_generation);
const stageBNeverFlipped=row=>{
 if(row==null)return true;
 if(!isObject(row)||row.stage!=='B')return false;
 return row.state==='closed'&&(row.flip_generation==null);
};
const claimRows=rows=>{
 if(!Array.isArray(rows))throw refuse('freeze_inconsistent','claims');
 return rows.map(r=>{
  if(!isObject(r)||typeof r.film_id!=='string'||typeof r.scheme!=='string'||typeof r.value!=='string')throw refuse('freeze_inconsistent','claim row');
  return {filmId:r.film_id,scheme:r.scheme,value:r.value,trusted:Number(r.trusted),conflicting:Number(r.conflicting)};
 }).sort((a,b)=>text(a.filmId,b.filmId)||text(a.scheme,b.scheme)||text(a.value,b.value));
};

// raw = {pins:{before,after}, documents:[{key,part,body,etag}], claims:[...]} as `collectFreezeRaw` returns it.
export async function assembleFreezeBundle(raw,{manifestId,frozenAt}){
 if(typeof manifestId!=='string'||!manifestId.length||manifestId.length>200)throw refuse('invalid_manifest_id');
 if(typeof frozenAt!=='string'||!ISO.test(frozenAt))throw refuse('invalid_frozen_at');
 if(!isObject(raw))throw refuse('freeze_inconsistent','raw');
 const pins=raw.pins;
 if(!isObject(pins)||!isObject(pins.before)||!isObject(pins.after))throw refuse('freeze_unstable','pins not read before and after');
 const {before:a,after:b}=pins;
 for(const side of [a,b])if(!isObject(side.ratings)||!isObject(side.inventory)||!isObject(side.inventory.documents)||!isObject(side.inventory.claims)||!('stageA' in side)||!('stageB' in side))throw refuse('freeze_incomplete','pin or inventory absent');
 if(a.ratings.mode!=='d1'||a.ratings.cutover!=='open')throw refuse('freeze_unstable','ratings authority is not d1/open');
 if(!stageAOpen(a.stageA))throw refuse('freeze_unstable','Stage A is not open at its flip generation');
 if(!stageBNeverFlipped(a.stageB))throw refuse('freeze_unstable','Stage B has a recorded flip or is not closed');
 if(!isObject(a.rowSets)||!isObject(b.rowSets)||SET_NAMES.some(name=>typeof a.rowSets[name]!=='string'||typeof b.rowSets[name]!=='string'))throw refuse('freeze_unstable','row-set digests of both passes are required');
 if(canonicalJson(a)!==canonicalJson(b))throw refuse('freeze_unstable','a pin, the inventory or a row set differs between the first and the second pass');
 const inv=a.inventory,enc=new TextEncoder();
 const need=(ok,what)=>{if(!ok)throw refuse('freeze_incomplete',what);};
 if(!Array.isArray(raw.documents))throw refuse('freeze_inconsistent','documents');
 need(raw.documents.length===Number(inv.documents.parts),'document parts '+raw.documents.length+' != '+inv.documents.parts);
 need(new Set(raw.documents.map(r=>r?.key)).size===Number(inv.documents.keys),'document keys != '+inv.documents.keys);
 need(raw.documents.reduce((n,r)=>n+(typeof r?.body==='string'?enc.encode(r.body).length:0),0)===Number(inv.documents.bytes),'document bytes');
 const docs=assembleDocuments(raw.documents);
 const claims=claimRows(raw.claims);
 need(claims.length===Number(inv.claims.n),'claim rows '+claims.length+' != '+inv.claims.n);
 need(claims.reduce((n,c)=>n+c.trusted,0)===Number(inv.claims.trusted)&&claims.reduce((n,c)=>n+c.conflicting,0)===Number(inv.claims.conflicting),'claim totals');
 const mine=await rowSets({documents:raw.documents,claims:raw.claims});
 for(const name of SET_NAMES)need(a.rowSets[name]===mine[name],'row set digest '+name);
 const parsed={claims};
 for(const [key,doc] of [...docs].sort(([x],[y])=>text(x,y)))parsed[key]=doc.value;
 const sectionPins=[];
 for(const key of Object.keys(parsed).sort(text))sectionPins.push({key,sha256:await sectionDigest(parsed[key]??null)});
 const provenance={version:FREEZE_VERSION,authority:{ratings:a.ratings,stageA:a.stageA,stageB:a.stageB},inventory:a.inventory,rowSets:a.rowSets,
  documents:[...docs].map(([key,d])=>({key,parts:d.parts,etag:d.etag})).sort((x,y)=>text(x.key,y.key)),
  absent:Object.entries(DOCUMENT_KEYS).filter(([,key])=>!docs.has(key)).map(([name])=>name).sort(text),
  claims:claims.length};
 return {manifest:{id:manifestId,complete:true,frozenAt,documents:sectionPins,freeze:provenance},documents:parsed};
}
export const manifestDigest=bundle=>manifestDigestOf(bundle.manifest);
export {canonicalJson,one,all,pages};
