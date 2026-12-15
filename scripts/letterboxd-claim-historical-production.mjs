#!/usr/bin/env node
// AIR-653 (ADR 0184, AIR-652): the owner-run operator of the trusted `letterboxd` claims of the HISTORICAL bridge-only pointer cohort. DORMANT: merging it authorizes nothing.
//
// WHAT IT IS: a narrow caller of the EXISTING writer. Every claim goes through `applyLetterboxdClaim` (the fenced `film_external_ids` unit in `addOnly` mode, the receipt protocol of
// `receiptedWrite`, the revision compare-and-swap and the write-time guards) with a fresh proof at write time. It adds no writer and writes no table of its own.
// WHAT IT IS NOT: the published-programme backfill (`letterboxd_claim_backfill` derives only `published_epg_member` candidates and caps a call at 12 pairs, so its pins do not authorize this
// cohort), a cohort discovery (the pairs come from the owner's PRIVATE allowlist, the output of the bounded capture), an admission change or a key renaming. The repository and every output hold
// counts, reasons, digests and generations, never a lid, movie id or Film id.
//
// EVERY READ IS STRICT AND BOUNDED AT THE READ. All reads of this operator, of the writer and of the readback go through one operator-scoped binding (`boundedBinding`) over the strict REST binding
// (a REST answer without its result array is an error, never an empty table): a document read of the planner is replaced by the accepted ATOMIC bounded document statement of the capture (parts,
// bytes and etag measured and the body joined in ONE statement, so a document that grew after any earlier measurement is rejected before its body is materialized); every other read is capped at
// the capture's list cap plus one row and an overflow is an error; the statements, rows and bytes of the whole execution (dry run or apply, capture, writer, readback) are charged to one explicit
// budget derived from the pair count and the AIR-647 document caps, and reported. dry_run reuses the accepted bounded capture on exactly the given pairs (the all-archives witness, one shared budget, the
// unchanged planner only on a private snapshot, a second pass that fences movement; both required indexes verified by their exact definitions). The live planner runs only inside the writer at write time,
// one pair at a time, behind this binding; at most LETTERBOXD_CLAIM_UNIT_CAP pairs per run.
//
// APPROVAL FENCE AND NO REPLAY. The approved pins (Film/Person generation, schema version, owner-review generation and writes) are bound as `approvedPins` of the existing receipt protocol with four
// per-pair conditions asserted ATOMICALLY in the receipt's RESERVATION and in the claim's batch: the frozen Ratings generation, the absence of any admission row of the movie, the captured Film still
// owning the movie as its trusted claim, and no OTHER unresolved receipt of this origin on that Film. The call also carries the captured Film (`expectedFilmId`: a fresh proof that names another Film is
// refused before anything is reserved) and `noReplay` (an id that already has an unsettled receipt is never replayed, settled or retried: it is refused before anything is read or written for it). A prior
// non-applied receipt of this origin on these Films makes the cohort `unsafe` at dry run; a partial or unknown outcome is never retried by this operator, and recovery is a separately approved decision with a new
// dry run. No registered reconciliation path replays these receipts (the reconcilers are origin-scoped and none registers `film_external_ids` for this origin).
//
// dry_run (default, read-only): prints the decision and the seven pins of an apply: Film/Person generation, Ratings generation, schema version, owner-review generation, owner-review writes, count and the
// digest of the sorted `lid:tmdb` lines (the capture's `candidateDigest`).
// apply (`--apply --confirm-go --request-id <id>` plus the seven `--expected-*` pins): derives everything again, refuses with zero writes on any difference, checks the frozen markers before the first write and
// before every pair, writes ONE pair after another and stops at the first that is not proved. Then a STRICT readback of every pair (`verifyPair`, `targetState`); any unreadable or failed proof is `unverified`,
// never `complete`; the final marker fence runs AFTER all reads.
// WRITES ARE TWO KINDS, reported separately: claim rows and receipt rows (`receipts.created`): a pair refused inside the claim batch can still leave its reserved receipt, so a rolled-back claim batch is not
// zero database writes. `writerReportedWritten` is what the writer answered; `claimsVerifiedWritten` is what the readback confirmed (null when the readback is incomplete, never inferred from a lost reply). The
// tracked write state latches uncertainty: a later successful write never hides an earlier unknown one.
// Run it between Ratings Sync slots: the Ratings generation moves with every natural Ratings write, and a moved pin refuses the run with zero writes.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {LETTERBOXD_CLAIM_UNIT_CAP,LETTERBOXD_CLAIM_ORIGIN,applyLetterboxdClaim,planLetterboxdClaim,claimExternalIds} from '../src/canonical-letterboxd-claim.js';
import {cohortDigest} from '../src/letterboxd-claim-backfill.js';
import {catalogStartedFilm} from '../src/canonical-catalog-reader.js';
import {FILM_EXTERNAL_IDS_OPERATION,filmExternalIdsDigest} from '../src/canonical-film-external-ids-producer.js';
import {producerRequestId} from '../src/canonical-producer-adapters.js';
import {LINK_DOCUMENT_MAX_PARTS,LINK_DOCUMENT_MAX_BYTES,FACT_RECORD_MAX_PARTS,FACT_RECORD_MAX_BYTES} from '../src/film-aggregate.js';
import {database,many,one,readAuthority} from '../src/film-person-authority.js';
import {preflight,DEFAULT_CAPS,BOUNDED_DOCUMENTS_SQL} from './letterboxd-claim-cohort-preflight.mjs';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const HISTORICAL_MAX=LETTERBOXD_CLAIM_UNIT_CAP;
export const REQUEST_ID=/^[A-Za-z0-9_-]{8,64}$/;
const LID=/^[A-Za-z0-9_-]{1,80}$/;
const TMDB=/^[1-9]\d{0,11}$/;
const HEX64=/^[0-9a-f]{64}$/;
const LINKS_KEY='letterboxd/facts/links.json';
const FACT_KEY=/^letterboxd\/facts\/films\/[A-Za-z0-9_-]{1,80}\.json$/;
const ALL_ARCHIVES={invariant:'diary_first_lb_record_with_inferred_import_admission',allArchives:true};
const RECEIPT_HISTORY_MAX=20;
export const PIN_NAMES=['filmPersonGeneration','ratingsGeneration','schemaVersion','ownerReviewGeneration','ownerReviewWrites','count','digest'];

export class HistoricalStop extends Error{constructor(reason,details={}){super(reason);this.name='HistoricalStop';this.reason=reason;this.details=details;}}
export class ReadStop extends Error{constructor(code){super(code);this.name='ReadStop';this.code=code;}}
const controlled=value=>typeof value==='string'&&/^[a-z0-9_:.-]{1,80}$/.test(value)?value:'unclassified';

// ---- the explicit read budget and the bounded binding ------------------------------------------------------------------------------------------------
// Limits derived from what one run can legitimately read, not product caps: the statements measured for a whole apply (about 145 per pair plus the capture, twice) with a margin; rows and bytes from the
// per-statement row cap and the AIR-647 caps of the two documents the planner reads (three planner passes per pair: the proof, the write-time re-plan and the readback).
export const READ_ROWS_MAX=DEFAULT_CAPS.list;
// ONE set of envelope units, used by the reserve AND the settle: a text value is at most TEXT_VALUE_MAX+1 characters after the SQL projection; each character serializes to at most 6 bytes (a JSON \u00XX escape; multibyte
// UTF-8 is at most 4); a serialized row adds its field names, quotes and separators. A document row adds its part/etag/measure fields. These are operator envelopes, not product caps and not schema constraints.
export const TEXT_VALUE_MAX=2048;
const CHAR_BYTES=6;
export const columnBytes=name=>CHAR_BYTES*(TEXT_VALUE_MAX+1)+name.length+8;
// A document row carries the body, the BOUNDED metadata (the key projected to DOC_KEY_MAX+1 and the etag to DOC_ETAG_MAX+1 characters inside SQL) and the measure numbers.
export const DOC_KEY_MAX=128,DOC_ETAG_MAX=64;
export const docRowBytes=maxBytes=>CHAR_BYTES*(maxBytes+DOC_KEY_MAX+1+DOC_ETAG_MAX+1)+400;
export const docBytes=(maxParts,maxBytes)=>maxParts*docRowBytes(Math.ceil(maxBytes/maxParts))+2;
// The audited `SELECT *` shapes of the accepted capture (the tables it reads whole). Checked against the real schema by the test: a column added by a migration fails it and forces this list to be updated.
export const TABLE_COLUMNS=Object.freeze({
 schema_contract:['id','version','note'],ratings_domain_authority:['id','mode','cutover','generation'],prediction_domain_authority:['id','mode','generation','queue_generation','profile_generation','writes'],
 film_person_cas:['id','ok'],film_person_baseline:['id','state','reference','updated_at'],film_person_authority:['id','mode','cutover','generation'],
 tmdb_retirement_decision:['seq','request_id','film_id','kind','lid','movie_id','tv_id','evidence_json','confirmation_json','origin','input_sha256','supersedes_seq','payload_json','recorded_at'],
 film_redirect:['from_id','to_film_id','at'],film_rated_admission:['film_id','tmdb','source_code','archive_sha256','title','year','receipt_key','receipt_film_key','verified_at','request_id','updated_at'],
 film:['id','contract_version','canonical_identity','original_title','updated_at','discovered_at_ms','discovery_source','discovery_generation','discovery_programme_run_id','discovery_proof_digest'],canonical_revision:['kind','id','revision','updated_at'],ratings_view:['alias_id','fact_key','watched','actual_rating','watchlist','rating_known','updated_at'],
});
const WORST_LIST_READ=(DEFAULT_CAPS.list+1)*Math.max(...Object.values(TABLE_COLUMNS).map(columns=>columns.reduce((sum,name)=>sum+columnBytes(name),2)));
export const readLimits=pairs=>({statements:1000+250*pairs,rows:20000+1000*pairs,bytes:2*WORST_LIST_READ+pairs*3*(docBytes(LINK_DOCUMENT_MAX_PARTS,LINK_DOCUMENT_MAX_BYTES)+docBytes(FACT_RECORD_MAX_PARTS,FACT_RECORD_MAX_BYTES))});
export function newReadBudget(pairs){
 const limits=readLimits(pairs),used={statements:0,rows:0,bytes:0},writes={batches:0,statements:0},attempts={reads:0};
 const take=(name,amount)=>{used[name]+=amount;if(used[name]>limits[name])throw new ReadStop('read_budget_exhausted');};
 // Reserve-before-read: a read may only START when the ledger can still hold its WORST CASE rows AND bytes (the bound it is given, not a guess). It then charges one statement; the actual returned rows and
 // exact UTF-8 bytes are charged after it. Attempts are counted before the request leaves, so a failed or refused read is still visible.
 const reserve=(rowsBound,bytesBound)=>{attempts.reads++;if(used.statements+1>limits.statements||used.rows+rowsBound>limits.rows||used.bytes+bytesBound>limits.bytes)throw new ReadStop('read_budget_exhausted');used.statements++;};
 return {limits,used,writes,attempts,reserve,rows:amount=>take('rows',amount),bytes:amount=>take('bytes',amount),write:count=>{writes.batches++;writes.statements+=count;},
  report:()=>({statements:used.statements,rows:used.rows,bytes:used.bytes,limits,attempts:{...attempts},writes:{...writes},note:'read attempts and the returned rows and UTF-8 bytes of read statements; not D1 rows_read, not REST requests'})};
}
const utf8=value=>Buffer.byteLength(JSON.stringify(value),'utf8');
const BOUND=Symbol.for('iptv.historical.bounded');
const PART_SQL='SELECT part, body, etag FROM ratings_document WHERE key=? ORDER BY part';
const LIMIT_TAIL=/\blimit\s+(\?|\d+)\s*;?\s*$/i;
// OPERATOR ENVELOPES (not product caps): one text value of a row, and the bytes reserved per returned row. Every non-document read is rewritten SQL-side so that no text column can return more than
// TEXT_VALUE_MAX+1 characters: a longer value is refused (`read_over_cap`) after at most that many characters per column were materialized, not after an arbitrary one.
const project=(expr,name)=>`CASE WHEN typeof(${expr})='text' THEN substr(${expr},1,${TEXT_VALUE_MAX+1}) ELSE ${expr} END AS ${name}`;
// Audits the SELECT list of a statement and returns {sql, rowBytes}: a simple column (or one column of the audited `SELECT *` tables) is projected through `substr` (text values only; numbers and NULL keep their type), a scalar
// subselect of one column or COUNT is projected inside, a constant, COUNT or EXISTS returns no text of its own, and anything else (an expression, a JSON aggregate, an unknown table behind `*`) is not audited and is refused,
// so a new statement of the writer path or of the capture can never silently bypass the byte bound. `rowBytes` is the worst-case serialized size of one returned row, in the units of `columnBytes`.
function auditSelect(sql){
 const head=/^\s*SELECT\s+(DISTINCT\s+)?/i.exec(sql);
 if(!head)return null;
 let depth=0,end=-1;
 for(let at=head[0].length;at<sql.length;at++){const ch=sql[at];if(ch==='(')depth++;else if(ch===')')depth--;else if(depth===0&&/\s/.test(ch)&&/^\s+FROM\s/i.test(sql.slice(at,at+7)+' ')){end=at;break;}}
 const noFrom=end<0;
 if(noFrom)end=sql.replace(/;?\s*$/,'').length;
 const list=sql.slice(head[0].length,end),tail=noFrom?null:sql.slice(end).replace(/^\s+FROM\s+/i,'');
 const items=[];depth=0;let current='';
 for(const ch of list){if(ch==='(')depth++;if(ch===')')depth--;if(ch===','&&depth===0){items.push(current.trim());current='';}else current+=ch;}
 items.push(current.trim());
 const columns=[];let rowBytes=2;
 const add=(text,name,projected)=>{columns.push(text);rowBytes+=projected?columnBytes(name):name.length+40;};
 for(const item of items){
  if(item==='*'){
   const table=/^(\w+)/.exec(tail||'')?.[1];
   if(!table||!TABLE_COLUMNS[table])return null;
   for(const name of TABLE_COLUMNS[table])add(project(name,name),name,true);
   continue;
  }
  const column=/^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)(?:\s+AS\s+([A-Za-z_]\w*))?$/i.exec(item);
  if(column){const name=column[2]||column[1].split('.').pop();add(project(column[1],name),name,true);continue;}
  const scalar=/^\(\s*SELECT\s+(COUNT\s*\(\*\)|[A-Za-z_]\w*)\s+(FROM\s+\w+(?:\s+WHERE\s+[^()]*)?)\)(?:\s+AS\s+([A-Za-z_]\w*))?$/i.exec(item);
  if(scalar){const count=/^COUNT/i.test(scalar[1]);const name=scalar[3]||scalar[1];add(`(SELECT ${count?scalar[1]:project(scalar[1],'v').replace(/ AS v$/,'')} ${scalar[2]})${scalar[3]?' AS '+scalar[3]:''}`,name,!count);continue;}
  const constant=/^(?:\d+|COUNT\s*\([^()]*\)|(?:NOT\s+)?EXISTS\s*\([\s\S]*\))(?:\s+AS\s+([A-Za-z_]\w*))?$/i.exec(item);
  if(constant){add(item,constant[1]||'x',false);continue;}
  return null;
 }
 return {sql:`SELECT ${head[1]||''}${columns.join(', ')}${tail===null?'':' FROM '+tail}`,rowBytes};
}
// The catalog reader's title read (one Film by primary key): its three text columns are projected the same way.
const TITLE_READ=/^SELECT f\.canonical_identity AS canonical_identity,f\.original_title AS original_title,m\.year AS year,\(SELECT d\.value FROM film_dimension d WHERE [\s\S]*\) AS title FROM film f LEFT JOIN film_metadata m ON m\.film_id=f\.id WHERE f\.id=\?$/;
const auditStatement=sql=>TITLE_READ.test(sql)?{sql:sql.replace('f.canonical_identity AS','substr(f.canonical_identity,1,'+(TEXT_VALUE_MAX+1)+') AS').replace('f.original_title AS','substr(f.original_title,1,'+(TEXT_VALUE_MAX+1)+') AS').replace('(SELECT d.value FROM','(SELECT substr(d.value,1,'+(TEXT_VALUE_MAX+1)+') FROM'),rowBytes:2+3*columnBytes('title')+40}:auditSelect(sql);
// The operator's document statement: the UNCHANGED shared atomic statement as a subquery, with the two unrestricted TEXT metadata columns (key, etag) projected inside SQL, so oversized metadata never leaves SQL.
const OPERATOR_DOCUMENTS_SQL='SELECT substr(key,1,'+(DOC_KEY_MAX+1)+') AS key,parts,bytes,etags,substr(etag,1,'+(DOC_ETAG_MAX+1)+') AS etag,part,body FROM ('+BOUNDED_DOCUMENTS_SQL+')';
const badMetadata=rows=>rows.some(row=>(typeof row.key==='string'&&row.key.length>DOC_KEY_MAX)||(typeof row.etag==='string'&&row.etag.length>DOC_ETAG_MAX));
const overText=rows=>rows.some(row=>Object.values(row).some(value=>typeof value==='string'&&value.length>TEXT_VALUE_MAX));
// The planner's document read, replaced by the accepted atomic statement (see BOUNDED_DOCUMENTS_SQL): over the caps the statement itself returns no body, so nothing oversized is ever materialized. It reserves the
// SERIALIZED worst case of the parts it can return (escaping, key, etag and measure fields included).
async function readDocumentParts(inner,budget,key){
 const link=key===LINKS_KEY;
 if(!link&&!FACT_KEY.test(String(key)))throw new ReadStop('read_unbounded_document_key');
 const maxParts=link?LINK_DOCUMENT_MAX_PARTS:FACT_RECORD_MAX_PARTS,maxBytes=link?LINK_DOCUMENT_MAX_BYTES:FACT_RECORD_MAX_BYTES;
 const reserved=docBytes(maxParts,maxBytes);
 budget.reserve(maxParts,reserved);
 const rows=(await inner.prepare(OPERATOR_DOCUMENTS_SQL).bind(JSON.stringify([key]),maxParts,maxBytes).all()).results;
 if(!Array.isArray(rows))throw new ReadStop('read_malformed');
 budget.rows(rows.length);budget.bytes(utf8(rows));
 if(utf8(rows)>reserved||badMetadata(rows))throw new ReadStop('read_over_cap');
 if(!rows.length)return [];
 const head=rows[0];
 if(Number(head.parts)>maxParts||Number(head.bytes)>maxBytes)throw new ReadStop('read_over_cap');
 if(Number(head.etags)!==1||rows.length!==Number(head.parts)||rows.some((item,index)=>item.part==null||Number(item.part)!==index||item.body==null))throw new ReadStop('read_malformed');
 return rows.map(item=>({part:Number(item.part),body:item.body,etag:item.etag}));
}
// EVERY read of the execution passes here, the operator's, the writer's and the ACCEPTED bounded capture's alike (there is no pass-through and no independent budget): the capture keeps its own query-specific `LIMIT ?`
// semantics (an explicit limit is its proven row bound; the last bound parameter is its value) and is bounded by the same audited projection, the same worst-case reserve and the same ledger.
export function boundedBinding(inner,budget){
 if(inner&&inner[BOUND])return inner;
 const read=async(sql,params,mode)=>{
  if(sql===PART_SQL)return readDocumentParts(inner,budget,params[0]);
  if(sql===BOUNDED_DOCUMENTS_SQL){
   const keys=JSON.parse(params[0]).length,maxParts=Number(params[1]),maxBytes=Number(params[2]),reserved=keys*docBytes(maxParts,maxBytes);
   budget.reserve(keys*maxParts,reserved);
   const rows=(await inner.prepare(OPERATOR_DOCUMENTS_SQL).bind(...params).all()).results;
   if(!Array.isArray(rows))throw new ReadStop('read_malformed');
   budget.rows(rows.length);budget.bytes(utf8(rows));
   if(utf8(rows)>reserved||badMetadata(rows))throw new ReadStop('read_over_cap');
   return rows;
  }
  const tail=LIMIT_TAIL.exec(sql);
  const explicit=tail?(tail[1]==='?'?Number(params[params.length-1]):Number(tail[1])):null;
  const injected=!tail;
  const rowBound=mode==='first'?1:(explicit!=null&&Number.isFinite(explicit)?explicit:READ_ROWS_MAX+1);
  const audited=auditStatement(sql);
  if(!audited){budget.reserve(0,0);throw new ReadStop('read_unaudited_statement');}
  const reserved=rowBound*audited.rowBytes+2;
  budget.reserve(rowBound,reserved);
  let text=audited.sql,bind=params;
  if(injected){text=audited.sql.replace(/;?\s*$/,'')+' LIMIT ?';bind=[...params,rowBound];}
  const rows=(await inner.prepare(text).bind(...bind).all()).results;
  if(!Array.isArray(rows))throw new ReadStop('read_malformed');
  budget.rows(rows.length);budget.bytes(utf8(rows));
  if(utf8(rows)>reserved)throw new ReadStop('read_over_cap');
  if(injected&&mode==='all'&&rows.length>READ_ROWS_MAX)throw new ReadStop('read_over_cap');
  if(overText(rows))throw new ReadStop('read_over_cap');
  return rows;
 };
 return {
  [BOUND]:true,budget,
  batch:async statements=>{budget.write(statements.length);return inner.batch(statements);},
  prepare(sql){
   const text=String(sql),isRead=/^\s*(?:with|select)\b/i.test(text);
   return {bind(...params){
    if(!isRead){const bound=inner.prepare(text).bind(...params);return {text:bound.text,first:()=>bound.first(),all:()=>bound.all(),run:()=>{budget.write(1);return bound.run();}};}
    return {
     get text(){return inner.prepare(text).bind(...params).text;},
     async first(){return (await read(text,params,'first'))[0]??null;},
     async all(){return {results:await read(text,params,'all')};},
     run:async()=>{throw new ReadStop('read_cannot_run');},
    };
   }};
  },
 };
}
// Wraps the caller's env once (idempotent): everything below reads through it and is charged to ONE budget.
export function withBounds(env,pairs){
 const db=database(env);
 if(db&&db[BOUND])return {env,budget:db.budget};
 const budget=newReadBudget(pairs);
 return {env:{...env,DB:boundedBinding(db,budget)},budget};
}

// STRICT reads: a REST answer without its result array is an error (D1Error), never an empty result. Writes and batches go through the published binding unchanged (one tracked REST request per statement
// or batch, `retries: 0`). Exported for the tests of the real REST fault paths.
export async function strictBinding(adapter){
 const {createPublishedBinding}=await import('./published-epg-production.mjs');
 const base=createPublishedBinding(adapter);
 return {
  batch:statements=>base.batch(statements),
  prepare(sql){
   const prepared=base.prepare(sql);
   return {bind(...params){
    const bound=prepared.bind(...params);
    return {text:bound.text,
     async first(){return (await adapter.allStrict(sql,params))[0]??null;},
     async all(){return {results:await adapter.allStrict(sql,params)};},
     run:()=>bound.run()};
   }};
  },
 };
}
// The tracked write state LATCHES uncertainty: `trackProductionWrites` records the last attempt only, so a later successful write (a receipt settlement) would hide an earlier unknown one.
export async function trackWrites(adapter,ctx){
 const {trackProductionWrites}=await import('./published-epg-production.mjs');
 const tracked=trackProductionWrites(adapter,ctx);
 const guarded=run=>async(...args)=>{try{return await run(...args);}catch(error){ctx.everUncertain=true;throw error;}};
 // AIR-930: the published binding of main may offer `executeEntries` (bound statements, AIR-720). This operator sends rendered statements only, and that path would bypass the uncertainty latch: it is never exposed here.
 const {executeEntries:_bound,...rest}=tracked;
 return {...rest,run:guarded(tracked.run),executeRendered:guarded(tracked.executeRendered)};
}
export const writeStateOf=ctx=>ctx?.everUncertain?'unknown':(ctx?.writeState??'none');

// The allowlist: the private result of the bounded capture (`{eligible:[{lid,tmdb}]}`) or a bare list. Pure and strict: one pair per lid and per movie, 1 to HISTORICAL_MAX pairs.
export function parseAllowlist(text){
 let value;
 try{value=JSON.parse(text);}catch{throw new HistoricalStop('allowlist_unreadable');}
 const list=Array.isArray(value)?value:Array.isArray(value?.eligible)?value.eligible:null;
 if(!list)throw new HistoricalStop('allowlist_shape');
 if(list.length<1)throw new HistoricalStop('allowlist_empty');
 if(list.length>HISTORICAL_MAX)throw new HistoricalStop('allowlist_over_limit');
 const lids=new Set(),movies=new Set(),pairs=[];
 for(const item of list){
  if(!item||typeof item!=='object'||typeof item.lid!=='string'||!LID.test(item.lid)||item.lid.startsWith('tmdb_')||typeof item.tmdb!=='string'||!TMDB.test(item.tmdb))throw new HistoricalStop('allowlist_invalid_pair');
  if(lids.has(item.lid)||movies.has(item.tmdb))throw new HistoricalStop('allowlist_duplicate');
  lids.add(item.lid);movies.add(item.tmdb);pairs.push({lid:item.lid,tmdb:item.tmdb});
 }
 return pairs.sort((a,b)=>a.lid<b.lid?-1:a.lid>b.lid?1:0);
}

// The authorities of the frozen snapshot, read as one record (strict, bounded reads; a missing row is a missing authority, never a default).
async function readMarkers(env,db){
 const gate=await readAuthority(env);
 const ratings=await one(db,'SELECT mode,cutover,generation FROM ratings_domain_authority WHERE id=1');
 const schema=await one(db,'SELECT version FROM schema_contract WHERE id=1');
 const review=await one(db,'SELECT mode,generation,writes FROM owner_review_authority WHERE id=1');
 return {
  filmPerson:{state:gate.state,generation:Number(gate.generation)},
  ratings:ratings?{mode:ratings.mode,cutover:ratings.cutover,generation:Number(ratings.generation)}:null,
  schema:schema?{version:Number(schema.version)}:null,
  ownerReview:review?{mode:review.mode,generation:Number(review.generation),writes:review.writes}:null,
 };
}
const sameMarkers=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
// The request id and content digest the writer derives for one pair (origin, operation, event, target, content): the same values the receipt is verified against.
async function receiptIdentity({pair,filmId,event}){
 const digest=await filmExternalIdsDigest({id:filmId,schemes:['letterboxd'],addOnly:true,externalIds:claimExternalIds(pair)});
 const requestId=await producerRequestId({origin:LETTERBOXD_CLAIM_ORIGIN,operation:FILM_EXTERNAL_IDS_OPERATION,event,target:{kind:'film',id:filmId},digest});
 return {digest,requestId};
}
// The approved pins of one pair, for the receipt protocol (see approvedPinsOf in src/canonical-mutations.js): the fixed Film/Person, schema and owner-review pins plus four conditions asserted in the SAME
// batches (the receipt's reservation and the claim's batch): the frozen Ratings generation; the conservative all-archives witness (any admission row of this movie refuses); the captured Film still owning the
// movie as its trusted claim; and no OTHER unresolved receipt of this origin on that Film (an atomic no-prior-attempt condition: the pair's own receipt is excluded by its id).
const pinsOf=(markers,{movie,filmId,requestId})=>({
 filmPersonGeneration:markers.filmPerson.generation,schemaVersion:markers.schema.version,ownerReviewGeneration:markers.ownerReview.generation,ownerReviewWrites:markers.ownerReview.writes,
 guards:[
  {sql:"EXISTS (SELECT 1 FROM ratings_domain_authority WHERE id=1 AND mode='d1' AND cutover='open' AND generation=?)",params:[markers.ratings.generation]},
  {sql:'NOT EXISTS (SELECT 1 FROM film_rated_admission WHERE tmdb=?)',params:[movie]},
  {sql:"EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme='tmdb' AND value=? AND trusted=1 AND conflicting=0)",params:[filmId,movie]},
  {sql:"NOT EXISTS (SELECT 1 FROM canonical_write_receipt WHERE target_kind='film' AND target_id=? AND origin=? AND state<>'applied' AND request_id<>?)",params:[filmId,LETTERBOXD_CLAIM_ORIGIN,requestId]},
 ],
});
const pinValues=(markers,count,digest)=>({filmPersonGeneration:markers.filmPerson.generation,ratingsGeneration:markers.ratings.generation,schemaVersion:markers.schema.version,ownerReviewGeneration:markers.ownerReview.generation,ownerReviewWrites:markers.ownerReview.writes,count,digest});

// Read-only, bounded, strict. {decision:'eligible'|'already_current'|'unsafe'|'unknown', counts, blockers:[{reason,count}], markers, expect, results, work, reads}. `results` and `markers` stay inside the trusted process.
export async function inspect(rawEnv,pairs){
 const {env,budget}=withBounds(rawEnv,pairs.length);
 const db=database(env);
 const out={decision:'unsafe',counts:{pairs:pairs.length,would_write:0,already:0,refused:0,unknown:0,duplicate:0},blockers:[],markers:null,expect:null,results:[],work:null};
 const reasons={};
 const bump=reason=>{reasons[reason]=(reasons[reason]||0)+1;};
 const done=decision=>{out.decision=decision;out.blockers=Object.keys(reasons).sort().map(reason=>({reason,count:reasons[reason]}));out.reads=budget.report();return out;};
 if(!db){bump('film_person_unavailable');return done('unknown');}
 let markers;
 try{markers=await readMarkers(env,db);}
 catch(error){bump(controlled(error?.code||'film_person_unavailable'));return done(['film_person_held','film_person_not_open'].includes(error?.code)?'unsafe':'unknown');}
 out.markers=markers;
 if(markers.filmPerson.state!=='open'){bump('film_person_not_open');return done('unsafe');}
 if(!markers.ratings||markers.ratings.mode!=='d1'||markers.ratings.cutover!=='open'){bump('ratings_not_authoritative');return done('unsafe');}
 if(!markers.schema||!markers.ownerReview||markers.ownerReview.mode!=='d1'||!['open','held'].includes(markers.ownerReview.writes)){bump('authority_unreadable');return done('unsafe');}
 // The bounded capture on exactly the given pairs (the all-archives witness; both required indexes verified by their definitions inside it; one shared budget; a second pass that fences movement).
 let capture;
 try{capture=await preflight(env,{scope:ALL_ARCHIVES,subjects:pairs,caps:{...DEFAULT_CAPS}});}
 catch(error){bump(controlled(error?.code||'capture_failed'));return done('unknown');}
 out.work=capture.work;
 if(capture.decision!=='complete'){bump(controlled(capture.reason||'capture_not_complete'));if(Array.isArray(capture.missing))for(const name of capture.missing)bump('required_index_missing:'+controlled(name));return done('unknown');}
 for(const item of capture.results){
  if(item.state==='eligible_in_scope'){out.counts.would_write++;out.results.push({lid:item.lid,tmdb:item.movie,filmId:item.filmId,state:'would_write'});}
  else if(item.state==='already'){out.counts.already++;bump('already_current');out.results.push({lid:item.lid,tmdb:item.movie,filmId:item.filmId??null,state:'already'});}
  else{out.counts[item.state==='unknown'?'unknown':'refused']++;bump(controlled(item.reason));out.results.push({lid:item.lid,tmdb:item.movie,state:item.state==='unknown'?'unknown':'refused'});}
 }
 // A prior attempt is never replayed here: any receipt of this origin for these Films that is not applied makes the cohort unsafe until a separately approved recovery disposition.
 const filmIds=out.results.map(item=>item.filmId).filter(Boolean);
 if(filmIds.length){
  let prior;
  try{prior=await many(db,"SELECT request_id,state FROM canonical_write_receipt WHERE target_kind='film' AND target_id IN (SELECT value FROM json_each(?)) AND origin=? AND state<>'applied' LIMIT ?",[JSON.stringify(filmIds),LETTERBOXD_CLAIM_ORIGIN,READ_ROWS_MAX+1]);}
  catch(error){bump(controlled(error?.code||'film_person_unavailable'));return done('unknown');}
  for(let at=0;at<prior.length;at++)bump('prior_receipt_unresolved');
 }
 out.expect=pinValues(markers,pairs.length,await cohortDigest(pairs));
 // The snapshot must still be the one read at the start; a moved marker makes every pin stale.
 try{if(!sameMarkers(markers,await readMarkers(env,db))){bump('state_moved_during_read');out.expect=null;return done('unknown');}}
 catch(error){bump(controlled(error?.code||'film_person_unavailable'));out.expect=null;return done('unknown');}
 if(out.counts.unknown)return done('unknown');
 if(reasons.prior_receipt_unresolved)return done('unsafe');
 if(out.counts.would_write===pairs.length)return done('eligible');
 if(out.counts.already===pairs.length)return done('already_current');
 return done('unsafe');
}

const publicView=inspected=>({decision:inspected.decision,counts:inspected.counts,blockers:inspected.blockers,markers:inspected.markers,expect:inspected.expect,work:inspected.work,reads:inspected.reads});

// SCOPED evidence around one pair (indexed, bounded reads only): the Film's revision, its receipts of this origin (history overflow is an error), its row, its external ids, its aliases, the pair's projection rows
// and its started marks (an absent table is proved absent before and after). No table-wide count is read or claimed as evidence.
async function targetState(db,pair,filmId){
 const receiptRows=await many(db,'SELECT request_id,state FROM canonical_write_receipt WHERE target_kind=\'film\' AND target_id=? AND origin=? ORDER BY request_id LIMIT ?',[filmId,LETTERBOXD_CLAIM_ORIGIN,RECEIPT_HISTORY_MAX+1]);
 if(receiptRows.length>RECEIPT_HISTORY_MAX)throw new ReadStop('read_over_cap');
 const startedPresent=await one(db,"SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='started_mark'");
 const stamp=rows=>JSON.stringify(rows);
 return {
  revision:Number((await one(db,"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[filmId]))?.revision??0),
  receiptIds:receiptRows.map(row=>row.request_id),receiptStates:receiptRows.map(row=>row.state),
  film:stamp(await one(db,'SELECT contract_version,canonical_identity,original_title FROM film WHERE id=?',[filmId])),
  externalIds:(await many(db,'SELECT scheme,value,trusted,conflicting FROM film_external_id WHERE film_id=?',[filmId])).map(row=>row.scheme+':'+row.value+':'+row.trusted+':'+row.conflicting).sort(),
  aliases:stamp(await many(db,'SELECT kind,value FROM film_alias WHERE film_id=? ORDER BY kind,value',[filmId])),
  view:stamp(await many(db,'SELECT alias_id,fact_key,watched,actual_rating,watchlist,rating_known FROM ratings_view WHERE alias_id IN (?,?) ORDER BY alias_id',[pair.lid,'tmdb_'+pair.tmdb])),
  started:startedPresent?stamp(await many(db,'SELECT id,started,rev FROM started_mark WHERE id IN (?,?,?) ORDER BY id',[pair.lid,filmId,'tmdb_'+pair.tmdb])):'absent',
 };
}
// Exactly the effects of the existing writer on one target: for a written pair its revision plus one, one more receipt (applied) and the one new external id; for any other pair nothing.
function effectsExact(before,after,{wrote,pair}){
 const claim='letterboxd:'+pair.lid+':1:0';
 const newReceipts=after.receiptIds.filter(id=>!before.receiptIds.includes(id));
 const receiptsOk=wrote?newReceipts.length===1&&after.receiptIds.length===before.receiptIds.length+1&&after.receiptStates[after.receiptIds.indexOf(newReceipts[0])]==='applied':JSON.stringify(after.receiptIds)===JSON.stringify(before.receiptIds)&&JSON.stringify(after.receiptStates)===JSON.stringify(before.receiptStates);
 const idsOk=JSON.stringify(after.externalIds)===JSON.stringify(wrote?[...before.externalIds,claim].sort():before.externalIds);
 return after.revision===before.revision+(wrote?1:0)&&receiptsOk&&idsOk&&after.film===before.film&&after.aliases===before.aliases&&after.view===before.view&&after.started===before.started;
}

// The STRICT readback of one pair. Every field is read from the store through the bounded binding; a throw is not a pass (the caller reports `unverified`). For a pair this run WROTE the exact applied receipt is checked
// too: the request id and content digest the writer derives, the operation, origin, target, state `applied` and the applied revision (the Film's revision before the run plus one, equal to its revision now).
async function verifyPair(env,db,{pair,filmId,revisionBefore,written,event}){
 const checks={claim:false,receipt:written?false:null,reader:false,reproof:false};
 const claims=await many(db,"SELECT film_id,trusted,conflicting,provenance_json FROM film_external_id WHERE scheme='letterboxd' AND value=? LIMIT 3",[pair.lid]);
 if(claims.length===1){
  let provenance=null;try{provenance=JSON.parse(claims[0].provenance_json);}catch{provenance=null;}
  checks.claim=claims[0].film_id===filmId&&claims[0].trusted===1&&claims[0].conflicting===0&&provenance?.source==='ratings_alias_bridge'&&String(provenance?.tmdb)===pair.tmdb&&provenance?.adr==='0184';
 }
 if(written){
  const {digest,requestId}=await receiptIdentity({pair,filmId,event});
  const receipt=await one(db,'SELECT request_id,operation,origin,target_kind,target_id,content_digest,state,applied_revision,error_class FROM canonical_write_receipt WHERE request_id=?',[requestId]);
  const revisionNow=Number((await one(db,"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?",[filmId]))?.revision??-1);
  checks.receipt=!!receipt&&receipt.operation===FILM_EXTERNAL_IDS_OPERATION&&receipt.origin===LETTERBOXD_CLAIM_ORIGIN&&receipt.target_kind==='film'&&receipt.target_id===filmId&&receipt.content_digest===digest&&receipt.state==='applied'&&receipt.error_class==null&&Number(receipt.applied_revision)===revisionBefore+1&&revisionNow===revisionBefore+1;
 }
 const found=await catalogStartedFilm(env,pair.lid);
 checks.reader=found?.state==='found'&&found.film?.filmId===filmId&&String(found.film?.tmdb)===pair.tmdb;
 const plan=await planLetterboxdClaim(env,pair);
 checks.reproof=plan.verdict==='pass'&&plan.already===true&&plan.filmId===filmId;
 return checks;
}

// The one apply. `expected` carries the seven pins. Returns {mode:'apply', outcome:'complete'|'partial'|'unverified'|'refused', ...}; never a pair, a lid or a movie.
export async function applyHistorical(rawEnv,pairs,{expected={},confirmGo=false,requestId,now}={}){
 const refuse=(reason,extra={})=>({mode:'apply',outcome:'refused',reason,writerReportedWritten:0,claimsVerifiedWritten:0,receipts:{created:0},...extra});
 if(confirmGo!==true)return refuse('confirm_required');
 if(typeof requestId!=='string'||!REQUEST_ID.test(requestId))return refuse('invalid_request_id');
 const generation=value=>Number.isInteger(value)&&value>=0;
 if(!generation(expected.filmPersonGeneration)||!generation(expected.ratingsGeneration)||!generation(expected.ownerReviewGeneration))return refuse('invalid_expected_generation');
 if(!Number.isInteger(expected.schemaVersion)||expected.schemaVersion<1)return refuse('invalid_expected_schema_version');
 if(!['open','held'].includes(expected.ownerReviewWrites))return refuse('invalid_expected_owner_review_writes');
 if(!Number.isInteger(expected.count)||expected.count<1||expected.count>HISTORICAL_MAX)return refuse('invalid_expected_count');
 if(typeof expected.digest!=='string'||!HEX64.test(expected.digest))return refuse('invalid_expected_digest');
 const {env,budget}=withBounds(rawEnv,pairs.length);
 const db=database(env);
 const first=await inspect(env,pairs);
 if(first.decision!=='eligible')return refuse('not_eligible',publicView(first));
 const mismatched=PIN_NAMES.filter(name=>first.expect[name]!==expected[name]);
 if(mismatched.length)return refuse('pins_mismatch',{mismatched,...publicView(first)});
 const frozen=first.markers;
 const holds=async()=>{try{return sameMarkers(frozen,await readMarkers(env,db));}catch{return false;}};
 if(!(await holds()))return refuse('state_moved',publicView(first));
 const filmIds=first.results.map(item=>item.filmId);
 const event='historical:'+requestId+':'+first.expect.digest.slice(0,16);
 const at=(typeof now==='function'?now:()=>now||new Date().toISOString())();
 const clock=()=>at;
 let before;
 try{before=[];for(const [index,pair] of pairs.entries())before.push(await targetState(db,pair,filmIds[index]));}
 catch(error){return refuse(controlled(error?.code||'film_person_unavailable'));}
 const identities=[];
 for(const [index,pair] of pairs.entries())identities.push(await receiptIdentity({pair,filmId:filmIds[index],event}));
 const counts={written:0,already:0,refused:0,unknown:0,deferred:0,failed:0,notAttempted:0};
 const states=[],failureCodes=[];let stopped=null;
 for(const [index,pair] of pairs.entries()){
  if(stopped){counts.notAttempted++;states.push('not_attempted');continue;}
  try{
   if(!(await holds())){stopped='state_moved';counts.notAttempted++;states.push('not_attempted');continue;}
  }catch{stopped='fence_unreadable';counts.notAttempted++;states.push('not_attempted');continue;}
  try{
   const result=await applyLetterboxdClaim(env,{event,lid:pair.lid,tmdb:pair.tmdb,now:clock,expectedFilmId:filmIds[index],noReplay:true,approvedPins:pinsOf(frozen,{movie:pair.tmdb,filmId:filmIds[index],requestId:identities[index].requestId})});
   const state=['written','already','refused','unknown'].includes(result.state)?result.state:'deferred';
   counts[state]++;states.push(state);
   if(state!=='written'&&state!=='already')stopped='previous_pair_not_proved';
  }catch(error){counts.failed++;states.push('failed');failureCodes.push(controlled(error?.code||error?.reason));stopped='previous_pair_failed';}
 }
 // The STRICT readback. Every pair this run proved is verified; the markers are fenced AFTER all reads; any unreadable proof makes the outcome `unverified`.
 let readback='complete';
 const verified=[];
 for(const [index,pair] of pairs.entries()){
  if(states[index]!=='written'&&states[index]!=='already')continue;
  try{verified.push({index,checks:await verifyPair(env,db,{pair,filmId:filmIds[index],revisionBefore:before[index].revision,written:states[index]==='written',event})});}
  catch{readback='incomplete';}
 }
 const after=[];
 try{for(const [index,pair] of pairs.entries())after.push(await targetState(db,pair,filmIds[index]));}catch{readback='incomplete';}
 let markersHold=false;
 try{markersHold=await holds();}catch{readback='incomplete';}
 const proved=counts.written+counts.already;
 // A pair that was attempted but not proved (a lost reply, a failure, an unknown or deferred answer) may still have committed: its claim is unknown, never counted as zero.
 const attemptedUnproved=states.filter(state=>['failed','unknown','deferred','refused'].includes(state)).length;
 if(states.some(state=>['failed','unknown','deferred'].includes(state)))readback='incomplete';
 // A vacuous pass is no pass: at least one pair must have been proved, every proved pair must have been verified, and every check of every verified pair must hold.
 const allChecks=proved>0&&verified.length===proved&&verified.every(item=>Object.values(item.checks).every(value=>value===null||value===true));
 let collateral=null;
 if(after.length===pairs.length){
  const exact=pairs.every((pair,index)=>effectsExact(before[index],after[index],{wrote:states[index]==='written',pair}));
  const receiptsCreated=pairs.reduce((sum,pair,index)=>sum+(after[index].receiptIds.length-before[index].receiptIds.length),0);
  collateral={scope:'per-target',exact,receiptsCreated};
 }
 const complete=readback==='complete'&&proved===pairs.length&&allChecks&&markersHold&&collateral?.exact===true;
 // `partial`: the run stopped before every pair was proved. `unverified`: every pair was proved by the writer, but the readback is not fully clean (an unreadable read, a failed check, a moved marker, an inexact effect).
 const outcome=complete?'complete':proved===pairs.length?'unverified':'partial';
 const verifiedLowerBound=verified.filter(item=>states[item.index]==='written'&&item.checks.claim===true&&item.checks.receipt===true).length;
 const claimsVerifiedWritten=readback==='complete'?verifiedLowerBound:null;
 return {mode:'apply',outcome,writerReportedWritten:counts.written,claimsVerifiedWritten,claimsVerifiedLowerBound:verifiedLowerBound,attemptedUnproved,failureCodes,receipts:{created:collateral?.receiptsCreated??null},requestId,digest:first.expect.digest,counts,
  readback:{status:readback,verified:verified.length,expected:proved,checks:verified.length&&proved>0?{claim:verified.every(item=>item.checks.claim),receipt:verified.every(item=>item.checks.receipt!==false),reader:verified.every(item=>item.checks.reader),reproof:verified.every(item=>item.checks.reproof)}:null,markersHold,collateral},
  reads:budget.report(),markers:frozen};
}

export async function dryRun(env,pairs){
 const inspected=await inspect(env,pairs);
 return {mode:'dry_run',sideEffects:'none',...publicView(inspected)};
}

// The allowlist file is private: a regular file (not a link) outside the repository.
export function readAllowlistFile(file,root=ROOT){
 const resolved=path.resolve(file);
 let real;
 try{real=fs.realpathSync(resolved);}catch{throw new HistoricalStop('allowlist_unreadable');}
 const realRoot=fs.realpathSync(root);
 if(real===realRoot||real.startsWith(realRoot+path.sep))throw new HistoricalStop('allowlist_inside_repository');
 if(fs.lstatSync(resolved).isSymbolicLink()||!fs.statSync(real).isFile())throw new HistoricalStop('allowlist_not_a_regular_file');
 return fs.readFileSync(real,'utf8');
}

function parseArgs(argv){
 const args=argv.slice(2),value=name=>{const at=args.indexOf(name);return at>=0?args[at+1]:undefined;};
 const known=new Set(['--allowlist','--apply','--confirm-go','--request-id','--expected-film-person-generation','--expected-ratings-generation','--expected-schema-version','--expected-owner-review-generation','--expected-owner-review-writes','--expected-count','--expected-digest']);
 for(const arg of args)if(arg.startsWith('--')&&!known.has(arg))throw new HistoricalStop('unknown_option');
 const integer=name=>{const v=value(name);return v!=null&&/^\d+$/.test(v)?Number(v):undefined;};
 return {
  allowlist:value('--allowlist'),apply:args.includes('--apply'),confirmGo:args.includes('--confirm-go'),requestId:value('--request-id'),
  expected:{filmPersonGeneration:integer('--expected-film-person-generation'),ratingsGeneration:integer('--expected-ratings-generation'),schemaVersion:integer('--expected-schema-version'),ownerReviewGeneration:integer('--expected-owner-review-generation'),ownerReviewWrites:value('--expected-owner-review-writes'),count:integer('--expected-count'),digest:value('--expected-digest')},
 };
}

// The REAL transport ledger, separate from the binding's: every request that leaves the process and the rows D1 reports it read and wrote (`meta.rows_read`, `meta.rows_written`).
export function meteredFetch(fetchImpl,stats={requests:0,rowsRead:0,rowsWritten:0}){
 return async(url,init={})=>{
  stats.requests++;
  const response=await fetchImpl(url,init);
  // An HTTP 429 LATCHES at this boundary, whatever a caller later does with the error: `halted` is never cleared inside a run.
  if(response?.status===429){stats.halted=true;stats.rateLimited=(stats.rateLimited||0)+1;}
  try{
   const payload=await response.clone().json();
   for(const item of Array.isArray(payload?.result)?payload.result:[]){stats.rowsRead+=Number(item?.meta?.rows_read||0);stats.rowsWritten+=Number(item?.meta?.rows_written||0);}
  }catch{/* an unreadable body is counted as a request only */}
  return response;
 };
}
export async function openProductionBinding(env,fetchImpl){
 const {createD1Adapter}=await import('./d1-adapter.mjs');
 const {productionTarget,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,OperatorStop}=await import('./published-epg-production.mjs');
 const ctx={writeState:'none',transport:{requests:0,rowsRead:0,rowsWritten:0}};
 const adapter=await trackWrites(createD1Adapter({target:productionTarget(env),databaseId:PRODUCTION_DATABASE_ID,fetchImpl:meteredFetch(fetchImpl,ctx.transport),retries:0}),ctx);
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_identity_mismatch',3);
 return {binding:await strictBinding(adapter),ctx};
}

// Exit codes: 0 dry run or `complete`; 2 invalid input; 3 nothing written (`refused`); 4 `partial` (a claim or receipt may be written, the run stopped); 5 `unverified` or write state unknown; 1 any other failure.
export const EXIT={ok:0,input:2,notWritten:3,partial:4,unknown:5,failed:1};
export async function main({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,print=text=>process.stdout.write(text+'\n'),openBinding=openProductionBinding,readFile=readAllowlistFile}={}){
 let options,pairs,ctx=null;
 try{options=parseArgs(argv);if(!options.allowlist)throw new HistoricalStop('allowlist_required');pairs=parseAllowlist(readFile(options.allowlist));}
 catch(error){print(JSON.stringify({error:error instanceof HistoricalStop?error.reason:'invalid_input'}));return EXIT.input;}
 try{
  const opened=await openBinding(env,fetchImpl);
  ctx=opened.ctx;
  const target={DB:opened.binding};
  const out=options.apply?await applyHistorical(target,pairs,options):await dryRun(target,pairs);
  if(options.apply)out.writeState=writeStateOf(ctx);
  if(ctx.transport)out.transport=ctx.transport;
  print(JSON.stringify(out,null,1));
  // Uncertainty DOMINATES the exit decision: a latched unknown write state is never a success and never "nothing written".
  if(options.apply&&writeStateOf(ctx)==='unknown')return EXIT.unknown;
  if(out.mode!=='apply'||out.outcome==='complete')return EXIT.ok;
  if(out.outcome==='refused')return EXIT.notWritten;
  return out.outcome==='unverified'?EXIT.unknown:EXIT.partial;
 }catch(error){
  const state=writeStateOf(ctx);
  print(JSON.stringify({error:controlled(error?.reason||error?.code),writeState:state,next:state==='none'?null:'run dry_run to read back; never repeat apply'}));
  if(state==='none')return error instanceof HistoricalStop?EXIT.input:Number.isInteger(error?.exit)?error.exit:EXIT.failed;
  return state==='committed'?EXIT.partial:state==='unknown'?EXIT.unknown:EXIT.failed;
 }
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().then(code=>{process.exitCode=code;});
