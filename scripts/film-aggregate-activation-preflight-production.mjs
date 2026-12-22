#!/usr/bin/env node
// AIR-648: the READ-ONLY, bounded pre-activation preflight of the internal FilmAggregateV1 route (the schema/index gate, the marker readbacks and the size-only G1 evidence of the card).
// It authorizes NOTHING: `pass` is evidence for the owner's activation GO, not the GO. It writes nothing to D1 or R2, calls no aggregate route, sets no flag, Task or lease.
//
//   node scripts/film-aggregate-activation-preflight-production.mjs --expect-version <n> [--rows <n>]
//
// Credentials: D1_BACKFILL_ACCOUNT_ID and D1_BACKFILL_API_TOKEN (behind a proxy NODE_USE_ENV_PROXY=1). The target is pinned to the production account and database and its identity (uuid and
// name) is read back before the first statement.
//
// How a measurement can (and cannot) become evidence
//   - Strict reads: every statement is ONE request whose answer must be exactly one successful statement result with a result array and real accounting (`rows_read` a non-negative
//     integer, `rows_written` exactly 0). A missing, extra, malformed or unaccounted result is a controlled FAILURE of the run (exit 2), never an empty table and never a negative. Singleton
//     reads have exact cardinality; every number is a non-negative safe integer; enumerations are closed. Nothing is coerced (no null, false or blank becomes 0 or absent).
//   - Bounded work, enforced at the read: every statement is reserved against a ledger BEFORE it is sent (a request count and a rows_read ceiling, the ENVELOPE below), is LIMITed in SQL to its
//     cap + 1, and its reported `rows_read` is settled against its reservation afterwards (over it, the run stops). The ENVELOPE is a ceiling for one run, it is NOT a product cap and NOT the
//     statement runtime request budget of the route (REQUEST_STATEMENT_BUDGET).
//   - The size-only G1 measure is ONE statement over a bounded cap + 1 slice of the primary-key range, so the part count, the per-record sizes and the verdict are one snapshot; a range
//     that does not fit the cap is `over_cap` and is never measured partially. The ratings marker is read before and after it (a fence), and the whole capture is repeated and compared.
//     Two equal captures are observed equality, not an atomic proof that nothing moved; the report says so.
//   - The report holds counts, states, booleans, reasons and digests only: never a Film id, lid, movie id, fact key, rating, document body, or any text taken from the database or the command line.
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {createD1Adapter,renderSql} from './d1-adapter.mjs';
import {productionTarget,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME} from './published-epg-production.mjs';
import {readOnlyTransport,describeError,UsageError,ControlledError} from './letterboxd-claim-cohort-preflight-production.mjs';
import {readMarker} from '../src/film-person-authority.js';
import {LINK_DOCUMENT_MAX_PARTS,LINK_DOCUMENT_PART_BYTES,LINK_DOCUMENT_MAX_BYTES,FACT_RECORD_MAX_PARTS,FACT_RECORD_MAX_BYTES} from '../src/film-aggregate.js';

// The accepted G1 bounds, imported from the aggregate (never copied): a fact record is read only up to FACT_RECORD_MAX_PARTS parts (FACT_RECORD_MAX_BYTES), the link index up to LINK_DOCUMENT_MAX_PARTS.
export const G1=Object.freeze({recordParts:FACT_RECORD_MAX_PARTS,recordBytes:FACT_RECORD_MAX_BYTES,linksParts:LINK_DOCUMENT_MAX_PARTS,linksBytes:LINK_DOCUMENT_MAX_BYTES,partBytes:LINK_DOCUMENT_PART_BYTES});
export const LINKS_KEY='letterboxd/facts/links.json';
const RECORD_FROM='letterboxd/facts/films/',RECORD_TO='letterboxd/facts/films0'; // the key range of every fact record ('/' + 1 = '0', over the primary key of ratings_document)

// ---- the work envelope of one run (a ceiling, reserved before each statement) -----------------------------------------------------------------------------------------------------------
export const CAP_CEILINGS=Object.freeze({rows:1000000});
export const DEFAULT_ROWS=200000;       // part rows of the whole fact-record range the G1 measure may read (cap; one more proves an overflow)
export const COUNT_ROWS=100000;         // per table, for the bounded row counts (cap; one more proves `over_cap`)
export const SMALL_ROWS=50;             // a statement by primary key or a singleton
export const SCHEMA_ROWS=2000;          // a statement that reads sqlite_master (one row per schema object)
export const FILM_MARKER_REQUESTS=3;    // ceiling: installed pin is marker + version; sqlite_master inventory only when a Film/Person table is absent
export const COUNT_TABLES=Object.freeze([
 {table:'film',inWindowEvidence:true},{table:'film_metadata',inWindowEvidence:true},{table:'film_external_id',inWindowEvidence:true},{table:'canonical_write_receipt',inWindowEvidence:true},
 {table:'tmdb_retirement_decision',inWindowEvidence:false},{table:'film_redirect',inWindowEvidence:false},
]);
// One capture, statement by statement (the same list the capture executes; the envelope is derived from it, the tests assert that no capture exceeds it).
export const PLAN=Object.freeze([
 {id:'schema_contract',requests:1,rows:()=>SMALL_ROWS},
 {id:'schema_objects',requests:1,rows:()=>SCHEMA_ROWS},
 {id:'authority_markers',requests:7,rows:()=>SMALL_ROWS},            // six authority rows and the published generation row (a missing table spends none: the envelope is a ceiling)
 {id:'watchlist_pointer',requests:1,rows:()=>SMALL_ROWS},
 {id:'watchlist_members',requests:1,rows:()=>COUNT_ROWS+1},           // the member count of the current snapshot, cap + 1 rows at most (the only Watchlist work beyond the pointer)
 {id:'film_marker',requests:FILM_MARKER_REQUESTS,rows:()=>SCHEMA_ROWS},
 {id:'active_profile',requests:1,rows:()=>SMALL_ROWS},
 {id:'counts',requests:COUNT_TABLES.length,rows:()=>COUNT_ROWS+1},
 {id:'g1_links',requests:1,rows:()=>G1.linksParts+1},
 {id:'g1_records',requests:1,rows:rows=>2*(rows+1)+SMALL_ROWS},      // the bounded slice is read once and aggregated twice
 {id:'g1_marker_fence',requests:1,rows:()=>SMALL_ROWS},
]);
export const CAPTURES=2;
export function envelope(rows=DEFAULT_ROWS){
 const perCapture=PLAN.reduce((sum,item)=>({requests:sum.requests+item.requests,rowsRead:sum.rowsRead+item.requests*item.rows(rows)}),{requests:0,rowsRead:0});
 return {captures:CAPTURES,perCapture,maxRequests:CAPTURES*perCapture.requests,maxRowsRead:CAPTURES*perCapture.rowsRead};
}

// The migration objects the aggregate relies on (by name; their exact text is verified by the window operator against the pinned reference, this readback is presence, plus the exact definition of the two indexes).
export const REQUIRED_INDEXES=Object.freeze([
 {name:'tmdb_retirement_decision_movie',table:'tmdb_retirement_decision',column:'movie_id',migration:'0040'},
 {name:'film_redirect_by_target',table:'film_redirect',column:'to_film_id',migration:'0043'},
]);
export const MIGRATION_OBJECTS=Object.freeze([
 {type:'index',name:'canonical_write_receipt_operation_unresolved',migration:'0039'},{type:'index',name:'canonical_write_receipt_operation_history',migration:'0039'},
 {type:'trigger',name:'canonical_write_receipt_operation_key_immutable',migration:'0039'},
 {type:'table',name:'film_identity_evidence',migration:'0041'},
 {type:'table',name:'identity_evidence_writer',migration:'0042'},{type:'table',name:'identity_evidence_writer_change',migration:'0042'},{type:'index',name:'identity_evidence_writer_change_writer',migration:'0042'},
]);
const SECTION_TABLES_READ=Object.freeze(['ratings_domain_authority','prediction_domain_authority','owner_review_authority','published_epg_authority','watchlist_authority','watchlist_membership_authority','watchlist_current']);

export function parseArgs(argv){
 const out={expectVersion:null,rows:DEFAULT_ROWS};
 for(let i=2;i<argv.length;i++){
  const flag=argv[i],value=argv[i+1];
  if(flag==='--expect-version'){const n=Number(value);if(!Number.isInteger(n)||n<43||n>10000)throw new UsageError('usage: --expect-version must be an integer from 43 to 10000');out.expectVersion=n;i++;}
  else if(flag==='--rows'){const n=Number(value);if(!Number.isInteger(n)||n<1||n>CAP_CEILINGS.rows)throw new UsageError('usage: --rows must be an integer from 1 to '+CAP_CEILINGS.rows);out.rows=n;i++;}
  else throw new UsageError('usage: an option is not recognized'); // never echoes the argument
 }
 if(out.expectVersion===null)throw new UsageError('usage: --expect-version <n> is required (the schema version the GO names; the live state is compared to it, never assumed)');
 return out;
}

// ---- strict typing: nothing is coerced -------------------------------------------------------------------------------------------------------------------------------------------------------
const malformed=()=>new ControlledError('malformed_response');
const nat=value=>{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw malformed();return value;};
const natOrNull=value=>value===null?null:nat(value);
const oneOf=(value,list)=>{if(typeof value!=='string'||!list.includes(value))throw malformed();return value;};
const text=value=>{if(typeof value!=='string'||!value)throw malformed();return value;};
const flag01=value=>{if(value!==0&&value!==1)throw malformed();return value===1;};
const singleton=rows=>{if(!Array.isArray(rows)||rows.length!==1||rows[0]===null||typeof rows[0]!=='object')throw malformed();return rows[0];};
const atMost=(rows,count)=>{if(!Array.isArray(rows)||rows.length>count)throw malformed();return rows;};
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const canonical=value=>JSON.stringify(value,(key,item)=>plain(item)?Object.fromEntries(Object.keys(item).sort().map(name=>[name,item[name]])):item);
const digest=value=>crypto.createHash('sha256').update(canonical(value)).digest('hex');

// ---- the work ledger: reserve before the request, settle against the reported rows_read ----------------------------------------------------------------------------------
export function createLedger({maxRequests,maxRowsRead}){
 let requests=0,rowsRead=0,reservation=0;
 return {
  get requests(){return requests;},get rowsRead(){return rowsRead;},maxRequests,maxRowsRead,
  reserve(rows){
   if(requests+1>maxRequests||rowsRead+rows>maxRowsRead)throw new ControlledError('work_envelope_refused'); // refused BEFORE the request
   requests++;reservation=rows;
  },
  settle(actual){
   rowsRead+=actual;
   if(actual>reservation)throw new ControlledError('work_envelope_exceeded');
  },
 };
}

// The strict read path of the REST query endpoint: ONE statement, ONE successful result with a result array and real accounting. Anything else is a controlled failure.
export function strictReader({target,fetchImpl,databaseId=PRODUCTION_DATABASE_ID,ledger}){
 const url=target.endpoint+'/accounts/'+target.accountId+'/d1/database/'+databaseId+'/query';
 const headers={Authorization:'Bearer '+target.apiToken,'Content-Type':'application/json'};
 return async function read(sql,params,reserveRows){
  ledger.reserve(reserveRows);
  const body=JSON.stringify({sql:renderSql(sql,params||[])+';'});
  let response;
  try{response=await fetchImpl(url,{method:'POST',headers,body,redirect:'error',signal:AbortSignal.timeout(120000)});}
  catch(error){if(error instanceof ControlledError)throw error;throw new ControlledError('transport_failed');}
  if(response.status===401||response.status===403)throw new ControlledError('authorization_refused');
  if(!response.ok)throw new ControlledError('request_failed');
  let payload=null;try{payload=await response.json();}catch{throw malformed();}
  if(payload===null||typeof payload!=='object'||payload.success!==true||!Array.isArray(payload.result)||payload.result.length!==1)throw malformed();
  const item=payload.result[0];
  if(item===null||typeof item!=='object'||item.success!==true||!Array.isArray(item.results))throw malformed();
  const meta=item.meta;
  if(meta===null||typeof meta!=='object'||!Number.isSafeInteger(meta.rows_read)||meta.rows_read<0||meta.rows_written!==0)throw malformed(); // missing accounting is never negative evidence
  ledger.settle(meta.rows_read);
  return item.results;
 };
}

// A binding for the aggregate's own Film/Person marker reader (readMarker, unchanged). That reader coerces raw fields with Number and takes the first row of a singleton, so the RAW rows are validated
// here, at this operator's narrow boundary, before the reader sees them: exact cardinality, closed enumerations, non-negative safe integers, and the consistency between a row count and its fields. Only
// the statements the reader asks are allowed (anything else is a malformed run). Installed pin is marker + version; sqlite_master inventory only on `no such table`. A genuinely missing authority row (marker_rows 0 with null fields) is passed through: the reader then refuses and
// the operator reports a route blocker. A malformed answer is a controlled failure of the run.
const FILM_INVENTORY=/^SELECT name FROM sqlite_master WHERE type='table' AND name IN \('film_person_authority','film_person_cas','film_person_baseline','canonical_revision'\)$/;
const FILM_VERSION='SELECT version FROM schema_contract WHERE id=1';
const FILM_MARKER=/^SELECT \(SELECT COUNT\(\*\) FROM film_person_authority WHERE id=1\) AS marker_rows,/;
const nullable=(value,check)=>value===null?null:check(value);
export function validateFilmMarkerRows(sql,rows){
 const trimmed=sql.trim();
 if(FILM_INVENTORY.test(trimmed)){
  const names=['film_person_authority','film_person_cas','film_person_baseline','canonical_revision'];
  if(!Array.isArray(rows)||rows.length>names.length)throw malformed();
  const seen=new Set();
  for(const row of rows){const name=oneOf(row?.name,names);if(seen.has(name))throw malformed();seen.add(name);}
  return rows;
 }
 if(trimmed===FILM_VERSION){
  atMost(rows,1);
  if(rows.length)nat(rows[0].version);
  return rows;
 }
 if(FILM_MARKER.test(trimmed)){
  const row=singleton(rows);
  const markerRows=nat(row.marker_rows),fenceRows=nat(row.fence_rows),baselineRows=nat(row.baseline_rows);
  if(markerRows>1||fenceRows>1||baselineRows>1)throw malformed();
  const mode=nullable(row.mode,value=>oneOf(value,['r2','prepared','d1'])),cutover=nullable(row.cutover,value=>oneOf(value,['open','held'])),generation=nullable(row.generation,nat);
  if((markerRows===0)!==(mode===null&&cutover===null&&generation===null))throw malformed();
  if(markerRows===1&&(mode===null||cutover===null||generation===null))throw malformed();
  const fenceOk=nullable(row.fence_ok,nat);
  if((fenceRows===0)!==(fenceOk===null))throw malformed();
  const baselineState=nullable(row.baseline_state,value=>oneOf(value,['empty','loading','verified']));
  nullable(row.baseline_reference,text);
  if((baselineRows===0)!==(baselineState===null))throw malformed();
  return rows;
 }
 throw malformed(); // not a statement the marker reader asks
}
const markerBinding=read=>({DB:{prepare(sql){return {bind(...params){return {
 async all(){return {results:validateFilmMarkerRows(sql,await read(sql,params,SCHEMA_ROWS))};},
 async first(){const rows=validateFilmMarkerRows(sql,await read(sql,params,SCHEMA_ROWS));return rows[0]??null;},
};}};}}});

// The exact definition of an index from sqlite_master: `CREATE INDEX [IF NOT EXISTS] <name> ON <table> (<column>)` and nothing else (no UNIQUE, no WHERE, no second column, no expression).
export function indexExact(spec,row){
 if(!row||row.tbl_name!==spec.table||typeof row.sql!=='string')return false;
 const definition=row.sql.replace(/\s+/g,' ').trim().replace(/;$/,'');
 return new RegExp('^CREATE INDEX (IF NOT EXISTS )?"?'+spec.name+'"? ON "?'+spec.table+'"? ?\\("?'+spec.column+'"?\\)$','i').test(definition);
}
// The active profile, as the readiness evidence needs it (src/film-readiness-reader.js profileOf): version, hash and a lineage that is legacy (NULL or JSON null) or an array of plain objects.
export function profileFacts(row){
 const version=nat(row.version),hash=text(row.profile_hash);
 let lineage;
 if(row.lineage_json===null)lineage=null;
 else{
  const raw=text(row.lineage_json);
  try{lineage=JSON.parse(raw);}catch{return {version,lineageReadable:false,digest:digest({version,hash,lineage:'unreadable'})};}
 }
 const readable=lineage===null||(Array.isArray(lineage)&&lineage.every(plain));
 return {version,lineageReadable:readable,digest:digest({version,hash,lineage:readable?lineage:'malformed'})};
}

// ---- one capture ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// `degraded(values)` is the runtime rule of the section that reads the marker (src/film-aggregate.js), returning its typed reason or null when the section is served. Nothing here invents a rule.
const MARKER_SPECS=Object.freeze([
 {table:'ratings_domain_authority',section:'personal',columns:'mode,cutover,generation',parse:r=>({mode:oneOf(r.mode,['r2','d1']),cutover:oneOf(r.cutover,['open','held']),generation:nat(r.generation)}),degraded:v=>v.mode!=='d1'||v.cutover!=='open'?'marker_not_served':null},
 {table:'prediction_domain_authority',section:'predictions',columns:'mode,writes,generation,profile_generation',parse:r=>({mode:oneOf(r.mode,['r2','d1']),writes:oneOf(r.writes,['open','held']),generation:nat(r.generation),profileGeneration:nat(r.profile_generation)}),degraded:v=>v.mode!=='d1'?'marker_not_served':null},
 {table:'owner_review_authority',section:'display_title',columns:'mode,writes,generation',parse:r=>({mode:oneOf(r.mode,['r2','d1']),writes:oneOf(r.writes,['open','held']),generation:nat(r.generation)}),degraded:v=>v.mode!=='d1'?'marker_not_served':null},
 // The published EPG section needs the marker at d1/open and a programme run id; it does not read the generation table (that is a separate consistency fact below). The run id never leaves this function: only its digest.
 {table:'published_epg_authority',section:'availability',columns:'mode,cutover,generation,programme_run_id',parse:r=>({mode:oneOf(r.mode,['r2','d1']),cutover:oneOf(r.cutover,['open','held']),generation:nat(r.generation),runDigest:r.programme_run_id===null?null:digest(text(r.programme_run_id))}),degraded:v=>v.mode!=='d1'||v.cutover!=='open'?'marker_not_served':v.runDigest===null?'no_published_generation':null},
 // The Watchlist membership needs source d1 and writes open: epg mode is `source_epg_mode`, a held source is `source_held` (an unknown membership, never a negative).
 {table:'watchlist_authority',section:'watchlist',columns:'mode,writes,generation',parse:r=>({mode:oneOf(r.mode,['epg','d1']),writes:oneOf(r.writes,['open','held']),generation:nat(r.generation)}),degraded:v=>v.mode!=='d1'?'source_epg_mode':v.writes!=='open'?'source_held':null},
 {table:'watchlist_membership_authority',section:'watchlist_projection',columns:'mode,generation,baseline_version',parse:r=>({mode:oneOf(r.mode,['producer','sync']),generation:nat(r.generation),baselineVersion:natOrNull(r.baseline_version)}),degraded:()=>null},
]);

async function readMarkers(read,present){
 const out=[];
 for(const spec of MARKER_SPECS){
  if(!present.has(spec.table)){out.push({table:spec.table,section:spec.section,present:false,served:false});continue;}
  const rows=atMost(await read('SELECT '+spec.columns+' FROM '+spec.table+' WHERE id=1 LIMIT 2',[],SMALL_ROWS),1);
  if(!rows.length){out.push({table:spec.table,section:spec.section,present:true,row:false,served:false});continue;}
  const values=spec.parse(rows[0]);
  const reason=spec.degraded(values);
  out.push({table:spec.table,section:spec.section,present:true,row:true,values,served:reason===null,reason});
 }
 return out;
}

// The Watchlist current pointer, with its real (safe) numbers and a digest of the snapshot identity, and the ONE bounded fact the runtime reads to state a membership at all: the member count of the CURRENT
// snapshot (completeness: it must equal the pointer's film count). The count is a cap + 1 slice, so a count above the cap is truncated and proves nothing about equality: it is `unknown` (null), unless
// the pointer's film count itself is within the cap, in which case the truncated count already exceeds it and the snapshot is provably incomplete. The predicates of a NEGATIVE (an unresolved admission or
// handoff among the snapshot's members) need a join over the members: they are NOT measured by this preflight (it must not become a Watchlist audit) and are deferred to the scoped activation smoke; the
// runtime contract for them is documented. Effects not drained to the version are LAG in the runtime (reported as a number, never a gate on a membership or a negative).
async function readWatchlist(read,present){
 if(!present.has('watchlist_current'))return null;
 const rows=atMost(await read('SELECT version,snapshot_id,film_count,effects_drained_version FROM watchlist_current WHERE id=1 LIMIT 2',[],SMALL_ROWS),1);
 if(!rows.length)return {row:false};
 const version=nat(rows[0].version),snapshot=rows[0].snapshot_id===null?null:text(rows[0].snapshot_id),filmCount=natOrNull(rows[0].film_count),drainedVersion=natOrNull(rows[0].effects_drained_version);
 const out={row:true,version,filmCount,drainedVersion,lag:drainedVersion===null?null:version-drainedVersion,snapshotDigest:snapshot===null?null:digest(snapshot),members:null,membersOverCap:false,completeSnapshot:false};
 if(snapshot===null||!present.has('watchlist_member'))return out;
 const counted=nat(singleton(await read('SELECT COUNT(*) AS n FROM (SELECT 1 FROM watchlist_member WHERE snapshot_id=? LIMIT ?)',[snapshot,COUNT_ROWS+1],COUNT_ROWS+1)).n);
 if(counted>COUNT_ROWS+1)throw malformed();
 if(counted<=COUNT_ROWS){out.members=counted;out.completeSnapshot=version>0&&filmCount!==null&&counted===filmCount;}
 else{out.membersOverCap=true;out.completeSnapshot=version>0&&filmCount!==null&&filmCount<=COUNT_ROWS?false:null;}
 return out;
}

export async function capture(read,{rows=DEFAULT_ROWS}={}){
 const out={};
 // schema_contract: zero, one or more rows are all VALID answers (cardinality is a finding), a malformed row is a failure.
 const contract=atMost(await read('SELECT id,version FROM schema_contract LIMIT 3',[],SMALL_ROWS),3);
 out.schema={rows:contract.length,version:contract.length===1&&nat(contract[0].id)===1?nat(contract[0].version):null};
 // The objects: both required indexes, the 0039/0041/0042 objects and every table read below, in ONE sqlite_master statement.
 const names=[...REQUIRED_INDEXES.map(item=>item.name),...MIGRATION_OBJECTS.map(item=>item.name),...SECTION_TABLES_READ,'canonical_write_receipt','published_epg_generation','prediction_profile','ratings_document','watchlist_member',...COUNT_TABLES.map(item=>item.table)];
 const unique=[...new Set(names)];
 const objects=atMost(await read('SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name IN ('+unique.map(()=>'?').join(',')+')',unique,SCHEMA_ROWS),unique.length+8).map(row=>({type:text(row.type),name:text(row.name),tbl_name:text(row.tbl_name),sql:row.sql===null?null:text(row.sql)}));
 const find=(type,name)=>objects.find(item=>item.type===type&&item.name===name);
 out.indexes=REQUIRED_INDEXES.map(spec=>{const row=find('index',spec.name);return {name:spec.name,migration:spec.migration,present:!!row,exact:indexExact(spec,row)};});
 out.objects=MIGRATION_OBJECTS.map(spec=>({name:spec.name,migration:spec.migration,present:!!find(spec.type,spec.name)}));
 const receipt=find('table','canonical_write_receipt');
 out.objects.push({name:'canonical_write_receipt.operation_key',migration:'0039',present:!!receipt&&typeof receipt.sql==='string'&&/\boperation_key\b/.test(receipt.sql)});
 const present=new Set(objects.filter(item=>item.type==='table').map(item=>item.name));
 // The authority markers of the sections (section-level facts, not route-level ones).
 out.markers=await readMarkers(read,present);
 out.watchlist=await readWatchlist(read,present);
 // The published generation ROW is a consistency fact: the availability section reads the authority's programme run id and the show rows of that run, not this table. Resolved inside the statement.
 out.publishedGenerationRow=null;
 if(present.has('published_epg_generation')&&present.has('published_epg_authority'))
  out.publishedGenerationRow=atMost(await read("SELECT 1 AS n FROM published_epg_generation WHERE programme_run_id=(SELECT programme_run_id FROM published_epg_authority WHERE id=1) AND phase='published' LIMIT 1",[],SMALL_ROWS),1).length===1;
 // The Film/Person marker through the aggregate's own reader: only `open` serves identity (route-level).
 try{const marker=await readMarker(markerBinding(read));out.film={state:text(marker.state),generation:nat(marker.generation)};}
 catch(error){const cause=error instanceof ControlledError?error:error?.cause instanceof ControlledError?error.cause:null;if(cause)throw cause;out.film={state:'unavailable',generation:null};}
 // The active prediction profile and its lineage (readiness evidence); the digest of the actual profile and lineage joins the capture comparison.
 if(present.has('prediction_profile')){
  const profiles=atMost(await read('SELECT version,profile_hash,lineage_json FROM prediction_profile WHERE active=1 LIMIT 2',[],SMALL_ROWS),2);
  out.profile=profiles.length===1?{active:1,...profileFacts(profiles[0])}:{active:profiles.length,version:null,lineageReadable:null,digest:null};
 }else out.profile={active:0,version:null,lineageReadable:null,digest:null};
 // Bounded row counts: a count is exact up to COUNT_ROWS, `over_cap` beyond it (never an unbounded scan).
 out.counts=[];
 for(const spec of COUNT_TABLES){
  if(!present.has(spec.table)){out.counts.push({table:spec.table,inWindowEvidence:spec.inWindowEvidence,present:false});continue;}
  const row=singleton(await read('SELECT COUNT(*) AS n FROM (SELECT 1 FROM '+spec.table+' LIMIT ?)',[COUNT_ROWS+1],COUNT_ROWS+1));
  const n=nat(row.n);
  out.counts.push({table:spec.table,inWindowEvidence:spec.inWindowEvidence,present:true,count:n>COUNT_ROWS?null:n,overCap:n>COUNT_ROWS});
 }
// The size-only G1 evidence: SQL-side measurement, no body returned, ONE statement per measure. The typed figures must also be CONSISTENT with each other and with the slice that was selected: a summary
// that cannot describe any real slice (parts without records, records above the parts, a maximum above its total, more flagged records than records) is a malformed answer, not an empty range.
 out.g1={measured:false};
 if(present.has('ratings_document')){
  const links=singleton(await read('SELECT COUNT(*) AS parts,COALESCE(SUM(n),0) AS bytes,COUNT(DISTINCT etag) AS etags FROM (SELECT length(CAST(body AS BLOB)) AS n,etag FROM ratings_document WHERE key=? ORDER BY part LIMIT ?)',[LINKS_KEY,G1.linksParts+1],G1.linksParts+1));
  const linkParts=nat(links.parts),linkBytes=nat(links.bytes),linkEtags=nat(links.etags);
  if(linkParts>G1.linksParts+1||linkEtags>linkParts||(linkParts===0)!==(linkBytes===0&&linkEtags===0)||(linkParts>0&&linkEtags<1))throw malformed();
  // Over the cap the statement saw only the cap + 1 prefix: its bytes and etags describe that prefix, never the whole document, so they are not reported at all.
  out.g1.links=linkParts>G1.linksParts?{present:true,overCap:true}:{present:linkParts>0,overCap:false,parts:linkParts,bytes:linkBytes,etags:linkEtags};
  const slice=singleton(await read('WITH b AS (SELECT key,etag,length(CAST(body AS BLOB)) AS n FROM ratings_document WHERE key>=? AND key<? ORDER BY key LIMIT ?), g AS (SELECT key,COUNT(*) AS parts,SUM(n) AS bytes,COUNT(DISTINCT etag) AS etags FROM b GROUP BY key) SELECT (SELECT COUNT(*) FROM b) AS part_rows,COUNT(*) AS records,COALESCE(MAX(parts),0) AS max_parts,COALESCE(MAX(bytes),0) AS max_bytes,COALESCE(SUM(parts>?),0) AS over_parts,COALESCE(SUM(bytes>?),0) AS over_bytes,COALESCE(SUM(etags>1),0) AS mixed_etags,COALESCE(SUM(bytes),0) AS total_bytes FROM g',[RECORD_FROM,RECORD_TO,rows+1,G1.recordParts,G1.recordBytes],2*(rows+1)+SMALL_ROWS));
  const f={partRows:nat(slice.part_rows),records:nat(slice.records),maxParts:nat(slice.max_parts),maxBytes:nat(slice.max_bytes),overParts:nat(slice.over_parts),overBytes:nat(slice.over_bytes),mixedEtags:nat(slice.mixed_etags),totalBytes:nat(slice.total_bytes)};
  const empty=f.partRows===0;
  if(f.partRows>rows+1||f.records>f.partRows||(empty!==(f.records===0))||(empty&&(f.maxParts||f.maxBytes||f.overParts||f.overBytes||f.mixedEtags||f.totalBytes)))throw malformed();
  if(!empty&&(f.maxParts<1||f.maxParts>f.partRows||f.partRows>f.records*f.maxParts||f.maxBytes>f.totalBytes||f.overParts>f.records||f.overBytes>f.records||f.mixedEtags>f.records))throw malformed();
  out.g1.overCap=f.partRows>rows;
  out.g1.partRows=out.g1.overCap?null:f.partRows;
  if(!out.g1.overCap)Object.assign(out.g1,{measured:true,records:f.records,maxParts:f.maxParts,maxBytes:f.maxBytes,overParts:f.overParts,overBytes:f.overBytes,mixedEtags:f.mixedEtags,totalBytes:f.totalBytes});
 }else out.g1.absentTable=true;
 // The marker fence around the measure: the ratings marker read again after it must equal the one read before it.
 if(present.has('ratings_domain_authority')){
  const after=atMost(await read('SELECT mode,cutover,generation FROM ratings_domain_authority WHERE id=1 LIMIT 2',[],SMALL_ROWS),1);
  const before=out.markers.find(item=>item.table==='ratings_domain_authority');
  out.g1.markerStable=after.length===1&&before.row===true&&canonical({mode:oneOf(after[0].mode,['r2','d1']),cutover:oneOf(after[0].cutover,['open','held']),generation:nat(after[0].generation)})===canonical(before.values);
 }else out.g1.markerStable=false;
 return out;
}

// Pure. `blockers` are ROUTE-LEVEL: the route cannot be certified (schema, indexes, migration objects, the Film/Person marker, an unmeasurable or moved G1 evidence, a state that moved). `observations` are
// SECTION-LEVEL or evidence-for-the-owner facts: a section whose authority is not served answers `unavailable` or `unknown` inside a 200 answer (never a route refusal), and an over-cap record is
// `discovery_cap` coverage. Nothing here is a GO.
export function evaluate(first,second,{expectVersion}){
 const blockers=[],observations=[];
 if(canonical(first)!==canonical(second))blockers.push('state_moved_between_captures');
 if(first.schema.version===null)blockers.push('schema_contract_not_one_row');
 else if(first.schema.version!==expectVersion)blockers.push('schema_version_not_expected');
 for(const index of first.indexes){if(!index.present)blockers.push('index_missing:'+index.name);else if(!index.exact)blockers.push('index_not_exact:'+index.name);}
 for(const object of first.objects)if(!object.present)blockers.push('migration_object_missing:'+object.name);
 if(first.film.state!=='open')blockers.push('film_person_marker_not_open');
 const g1=first.g1;
 if(g1.absentTable)blockers.push('g1_documents_unavailable');
 else{
  if(g1.overCap||!g1.measured)blockers.push('g1_measure_over_row_cap');
  if(g1.markerStable!==true)blockers.push('ratings_marker_moved_during_measure');
  if(g1.measured){
   if(g1.mixedEtags>0)observations.push('fact_records_with_mixed_etags');
   if(g1.overParts>0||g1.overBytes>0)observations.push('fact_records_over_the_g1_cap');
  }
  if(!g1.links.present)observations.push('link_index_absent');
  else if(g1.links.overCap)observations.push('link_index_over_the_g1_cap');
  else{
   if(g1.links.bytes>G1.linksBytes)observations.push('link_index_over_the_g1_cap');
   if(g1.links.etags!==1)observations.push('link_index_not_one_etag');
  }
 }
// SECTION-LEVEL facts, each by the runtime rule of the section that reads it (src/film-aggregate.js). Nothing here invents a rule or a gate.
 for(const marker of first.markers){
  if(!marker.present)observations.push('section_unavailable:'+marker.section+':marker_table_missing');
  else if(!marker.row)observations.push('section_unavailable:'+marker.section+':marker_row_missing');
  else if(!marker.served)observations.push('section_degraded:'+marker.section+':'+marker.reason);
 }
 // Readiness: a held prediction authority still serves `predictions` (the section reads mode and generation) but NOT the readiness evidence (the reader also requires writes open): P1 unknown.
 const prediction=first.markers.find(item=>item.table==='prediction_domain_authority');
 if(prediction?.row){
  if(prediction.values.mode!=='d1')observations.push('readiness_unproven:prediction_not_authoritative');
  else if(prediction.values.writes!=='open')observations.push('readiness_unproven:prediction_marker_held');
 }
 // Watchlist: a membership is stated only for a source at d1 with writes open (see the marker), a COMPLETE current snapshot (members equal the pointer's film count, version above 0) and, for a negative,
 // no unresolved listed ids: that predicate is NOT measured by the preflight (a join over the members; deferred to the scoped activation smoke). Effects not drained to the version are lag, reported, never a gate.
 const watchlist=first.watchlist;
 if(watchlist===null||watchlist.row===false)observations.push('section_unavailable:watchlist:pointer_missing');
 else{
  // `false` is a measured incompleteness; `null` is NOT measured (the count was truncated at its cap): never reported as complete and never as a proved incompleteness.
  if(watchlist.completeSnapshot===false)observations.push('watchlist_membership_unproven:snapshot_incomplete');
  else if(watchlist.completeSnapshot===null)observations.push('watchlist_membership_unmeasured:member_count_over_cap');
  if(watchlist.lag!==null&&watchlist.lag>0)observations.push('watchlist_projection_lag');
 }
 // Availability: the section serves with the marker at d1/open and a programme run (see the marker). The generation ROW is not read by the section: its absence is a consistency fact for the owner.
 if(first.publishedGenerationRow===false)observations.push('consistency:published_generation_row_absent_not_read_by_the_section');
 if(first.profile.active!==1)observations.push('readiness_unproven:active_profile_not_single');
 else if(first.profile.lineageReadable!==true)observations.push('readiness_unproven:active_profile_lineage_unreadable');
 return {decision:blockers.length?'stop':'pass',blockers,observations,needsOwnerDecision:observations.some(item=>/over_the_g1_cap|mixed_etags|^section_|^watchlist_|^readiness_|^consistency:/.test(item))};
}

export async function preflight(read,{expectVersion,rows=DEFAULT_ROWS}){
 const first=await capture(read,{rows}),second=await capture(read,{rows});
 return {...evaluate(first,second,{expectVersion}),expectVersion,rows,facts:first};
}

// The printed report: the sanitized facts, the verdict, the work done against its envelope. Nothing here is text taken from the database or the command line.
export function sanitize(result,{transport=null,ledger=null}={}){
 const f=result.facts;
 const bound=envelope(result.rows);
 return {
  decision:result.decision,blockers:[...result.blockers],observations:[...result.observations],needsOwnerDecision:result.needsOwnerDecision,expectVersion:result.expectVersion,
  schema:f.schema,indexes:f.indexes,objects:f.objects,film:f.film,
  markers:f.markers.map(item=>({table:item.table,section:item.section,present:item.present,row:item.row??null,served:item.served,values:item.values??null})),
  watchlist:f.watchlist,publishedGenerationRow:f.publishedGenerationRow,profile:f.profile,counts:f.counts,g1:{caps:G1,...f.g1},
  // Reserved INPUT work (the declared per-statement estimates, enforced before each request against the run ceiling) is reported apart from the ACTUAL D1 accounting (`rows_read` as the endpoint reports it,
  // settled after each response). Settlement detects an excessive scan and stops the run; it cannot prevent one: what bounds a scan is the SQL itself (the primary-key range, the LIMIT).
  work:{envelope:{selectRequests:bound.maxRequests,describeRequests:1,totalRequests:bound.maxRequests+1,reservedRowsCeiling:bound.maxRowsRead,captures:bound.captures,perCapture:bound.perCapture},
   used:ledger?{selectRequests:ledger.requests,describeRequests:1,totalRequests:transport?transport.requests:null,actualRowsRead:ledger.rowsRead}:null,transport},
  limitations:[
   'two equal captures are observed equality, not an atomic proof that nothing moved; the size-only G1 measure is one statement (one snapshot) and the ratings marker is read before and after it',
   'the rows_read ceiling is a reservation of declared per-statement estimates; the endpoint\'s own accounting is settled after each response, so an excessive scan is detected (the run stops), not prevented: the SQL bounds (key range, LIMIT) are what bound a scan',
   'a link index over its cap is reported as over cap only: the statement saw a cap + 1 prefix, so no byte or etag total of the whole document is claimed',
   'no EXPLAIN QUERY PLAN over the read-only transport: the scoped plans are asserted offline on the real schema and the live definition of the two indexes is read back exactly',
   'the row counts are a NEW baseline for the activation window, not proof that the migration window preserved anything: the AIR-603 evidence records before and after only for film, film_metadata, film_external_id and canonical_write_receipt',
   'the unresolved-ids predicate of a Watchlist negative (an unresolved admission or handoff among the snapshot\'s members) is not measured here: it needs a join over the members and is deferred to the scoped activation smoke; a member count above its cap is reported as not measured, never as complete',
   'the 0039, 0041 and 0042 objects are read back by presence; their exact text was verified by the window operator against the pinned reference',
   'authorizes nothing: not an apply, an activation, a route, a flag, a Task or a live call of the aggregate',
  ],
 };
}

export async function run({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,log=console.log,preflightImpl=preflight}={}){
 const args=parseArgs(argv);
 const transport={requests:0,rowsRead:0,rowsWritten:0};
 const guarded=readOnlyTransport(fetchImpl,transport);
 const target=productionTarget(env);
 const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:guarded,retries:0});
 const described=await adapter.describe();
 if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw new ControlledError('target_identity_mismatch');
 const bound=envelope(args.rows);
 const ledger=createLedger({maxRequests:bound.maxRequests,maxRowsRead:bound.maxRowsRead});
 const read=strictReader({target,fetchImpl:guarded,ledger});
 const result=await preflightImpl(read,{expectVersion:args.expectVersion,rows:args.rows});
 const report=sanitize(result,{transport,ledger});
 log(JSON.stringify(report,null,1));
 return report;
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 run().then(report=>{if(report.decision!=='pass')process.exitCode=1;}).catch(error=>{console.error('preflight failed:',describeError(error));process.exitCode=2;});
}
