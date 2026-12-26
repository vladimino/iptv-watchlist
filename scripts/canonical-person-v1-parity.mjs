#!/usr/bin/env node
// Owner-gated STRICTLY READ-ONLY (on production) runner of Canonical Person V1 (AIR-763, ADR 0236 decision 11 step 5, ADR 0242): shadow/parity
// verification on the reconciled live data. Revised after the independent review of PR 1388 (P1.1/P1.2): the S7 reader is NOT driven once per holder
// over REST (about 1.4 million paced requests). The runner instead
//   1. brackets a bulk keyset extraction with the existing monotonic fences (every Person and Film canonical_revision row and the authority/owner markers),
//   2. loads the extracted rows into a LOCAL sqlite replica built from the repository's own migrations (the schema definitions are compared with the live
//      sqlite_master first; nothing extracted is ever executed on production),
//   3. runs the REAL S7 reader (readCanonicalPerson, a fully traversed readPersonFilmography, readPersonAliases continuations, resolvePersonByKey) for EVERY
//      holder and every stored claim against the replica, and the pure S8 harness (compareParity) over inputs read from the same replica,
//   4. GROUNDS the replica in the live reader: the real S7 is called live for deterministic contract witnesses chosen from the extracted population and each
//      live answer must equal the replica's answer for the same call; any mismatch blocks V1. Grounding is bracketed by the same fence.
// The report states plainly which facts are `offline_replay` (full cohort) and which are `live_observation` (witnesses only); it never claims a full live
// reader census. DORMANT until the owner approves the execution envelope: merging this file authorizes no production read. `--verify` needs
// --operator-sha256 (the exact bytes of this file, printed by --status) and --tree (the reviewed git tree).
//
//   --status    read-only: schema/authority, three counts, the operator pin. A handful of cheap reads.
//   --estimate  read-only: exact row counts of every extracted table, the number of keyset pages of the capture, the fence reads, the grounding bound.
//   --verify    the whole procedure above. The O2 baseline.json/facts.json are only READ. The local replica lives in --work-dir (outside the repository and
//               the O2 state directory, mode 0700) and is deleted when the run ends unless --keep-replica is given; that is the only local write besides
//               an optional NEW --report-file.
//
// Nothing here writes D1, R2, flags or Tasks: every production request is a GET or a single SELECT/WITH statement (anything else is refused before it
// leaves the process), every read answer must state zero written rows, no provider is called and no GET route with side effects is touched.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';
import {isOverloadError,PACING_MIN_INTERVAL_MS,pacedFetch,readFacts,readSnapshot,READ_RETRY_DELAYS} from './canonical-person-o2-production.mjs';
import {applyMigrations,migrationsIdentity} from './local-d1.mjs';
import {d1Standin} from '../tests/d1-standin.mjs';
import {sqliteSync} from '../tests/sqlite-session.mjs';
import {nativeKeyOf,readPersonSchema,stableJson,validKey} from '../src/canonical-person-key.js';
import {FILMOGRAPHY_MAX_LIMIT,PERSON_ALIAS_CAP,PERSON_KEY_CAP,PERSON_RECORD_CAP,PERSON_REDIRECT_CAP,readCanonicalPerson,readPersonAliases,readPersonFilmography,resolvePersonByKey} from '../src/canonical-person-reader.js';
import {ROLES} from '../src/domain/canonical-person-read-model.js';
import {deriveClaims,membershipDigest,RECONCILIATION_VERSION,snapshotDigest} from '../src/domain/canonical-person-reconciliation.js';
import {compareParity,PARITY_VERSION} from '../src/domain/canonical-person-parity.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const OPERATOR_PATH=path.join(ROOT,'scripts/canonical-person-v1-parity.mjs');
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const operatorSha256=(bytes=fs.readFileSync(OPERATOR_PATH))=>sha256(bytes);
export const PAGE_SIZE=2000;
export const REPORT_VERSION=2;
const stop=(reason,details={})=>new OperatorStop(reason,3,details);
const realSleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// ---- the read-only transport guard (innermost operator-local layer; the shared adapter and the O2 operator are untouched) ----
const READ_STATEMENT=/^\s*(select|with)\b/i;
const FORBIDDEN=/\b(insert|update|delete|replace|drop|alter|create|attach|detach|vacuum|pragma|reindex)\b/i;
export const isReadOnlyRequest=init=>{
 const method=String(init?.method??'GET').toUpperCase();
 if(method==='GET')return init?.body===undefined||init?.body===null;
 if(method!=='POST'||typeof init?.body!=='string')return false;
 let body;
 try{body=JSON.parse(init.body);}catch{return false;}
 if(!body||typeof body!=='object'||Object.keys(body).some(key=>key!=='sql'&&key!=='params')||typeof body.sql!=='string')return false;
 const text=body.sql.trim().replace(/;+$/,'');
 return READ_STATEMENT.test(text)&&!text.includes(';')&&!FORBIDDEN.test(text.replace(/'(?:[^']|'')*'/g,"''"));
};
export function readOnlyFetch(fetchImpl){
 return async(url,init)=>{
  if(!isReadOnlyRequest(init))throw stop('read_only_violation');
  const response=await fetchImpl(url,init);
  let body=null;try{body=init?.body===undefined?null:JSON.parse(init.body);}catch{body=null;}
  if(!body||typeof body.sql!=='string'||/^\s*select\b/i.test(body.sql))return response; // SELECT bodies are accounted by accountedFetch
  let payload=null;try{payload=await response.json();}catch{payload=null;}
  const results=Array.isArray(payload?.result)?payload.result:null;
  const bad=response.ok&&payload?.success!==false&&(!results||results.some(item=>item?.success===true&&item?.meta?.rows_written!==0));
  const out=bad?{success:false,errors:[{message:'read_accounting'}]}:payload;
  return {ok:bad?false:response.ok,status:bad?500:response.status,json:async()=>out};
 };
}

// ---- strict reads over a binding, with statement/row accounting ----
// `counted` wraps a binding and counts every statement and every row it returns; the totals are part of the evidence (actual accounting, not an estimate).
// `counts.guard`, when set, runs BEFORE each statement is sent and may throw: the work envelope is enforced at the binding, so no statement beyond it is ever sent. A guard stop is also kept in
// `counts.guardStop`, because a reader may normalize any error into its own answer; the caller re-raises the kept stop so the distinct reason survives.
export function counted(binding){
 const counts={statements:0,rows:0,guard:null,guardStop:null,phase:null,byPhase:{}};
 const admit=()=>{if(counts.guard){try{counts.guard();}catch(error){counts.guardStop??=error;throw error;}}};
 const tick=()=>{if(counts.phase)counts.byPhase[counts.phase]=(counts.byPhase[counts.phase]??0)+1;};
 const wrap=sql=>({bind:(...params)=>{
  const inner=binding.prepare(sql).bind(...params);
  return {...inner,
   async all(){admit();counts.statements++;tick();const out=await inner.all();counts.rows+=Array.isArray(out?.results)?out.results.length:0;return out;},
   async first(){admit();counts.statements++;tick();const row=await inner.first();counts.rows+=row?1:0;return row;},
  };
 }});
 // AIR-946: the accounting here is compared statement by statement with an envelope, so every schema probe is sent: `false` opts this binding, and every spread of it, out of src/schema-fact.js.
 return {binding:{...binding,prepare:wrap,[Symbol.for('iptv.d1.binding')]:false},counts};
}
const rowsOf=async(binding,sql,params=[])=>{
 const out=await binding.prepare(sql).bind(...params).all();
 if(!Array.isArray(out?.results))throw stop('unknown_state');
 return out.results;
};
const countOf=async(binding,sql)=>{
 const rows=await rowsOf(binding,sql);
 const n=rows[0]?.n;
 if(rows.length!==1||typeof n!=='number'||!Number.isSafeInteger(n)||n<0)throw stop('unknown_state');
 return n;
};
async function retried(fn,{sleep=realSleep}={}){
 for(let attempt=0;;attempt++){
  try{return await fn();}
  catch(error){
   if(isOverloadError(error)&&attempt<READ_RETRY_DELAYS.length){await sleep(READ_RETRY_DELAYS[attempt]);continue;}
   throw error;
  }
 }
}

// ---- what is extracted ----
// Every table the S7 reader statements, the S8 harness inputs (through the O2 snapshot reader) and the facts read. `where` narrows to the rows the readers
// can see; the keyset is the primary key, so a page is an index range. canonical_revision is NOT copied (it is the fence, read separately); the singleton
// marker tables are copied whole because the reader gates on them.
export const EXTRACT_TABLES=Object.freeze([
 {name:'person',pk:['id']},
 {name:'person_alias',pk:['person_id','kind','value']},
 {name:'person_external_id',pk:['person_id','scheme','value']},
 {name:'person_dimension',pk:['person_id','dimension'],where:"dimension='localization'"},
 {name:'person_localization_source',pk:['person_id','source']},
 {name:'localization_conflict',pk:['id'],where:"entity_kind='person'"},
 {name:'film_person_credit',pk:['film_id','person_id','role']},
 {name:'person_record',pk:['record_id']},
 {name:'person_record_external_id',pk:['record_id','scheme','value']},
 {name:'person_record_alias',pk:['record_id','kind','value','source']},
 {name:'film_person_credit_record',pk:['film_id','record_id','role','source','source_ordinal']},
 {name:'person_key_claim',pk:['scheme','value']},
 {name:'person_redirect',pk:['from_id']},
 {name:'film',pk:['id']},
 {name:'film_external_id',pk:['film_id','scheme','value'],where:"scheme IN ('tmdb','tmdb_tv')"},
 {name:'film_redirect',pk:['from_id']},
 {name:'owner_review_entry',pk:['kind','source_key'],where:"kind='person'"},
]);
export const SINGLETON_TABLES=Object.freeze(['canonical_person_authority','film_person_authority','film_person_cas','film_person_baseline','owner_review_authority','schema_contract']);
const keysetSql=(spec,columns='*')=>{
 const tuple='('+spec.pk.join(',')+')';
 const marks='('+spec.pk.map(()=>'?').join(',')+')';
 return {first:'SELECT '+columns+' FROM '+spec.name+(spec.where?' WHERE '+spec.where:'')+' ORDER BY '+spec.pk.join(',')+' LIMIT '+PAGE_SIZE,
  next:'SELECT '+columns+' FROM '+spec.name+' WHERE '+(spec.where?spec.where+' AND ':'')+tuple+'>'+marks+' ORDER BY '+spec.pk.join(',')+' LIMIT '+PAGE_SIZE};
};
// Keyset pages of one table, each handed to `onPage`; returns the manifest row {rows,pages,sha256} (digest over the exact JSON of every row, in key order).
export async function extractTable(binding,spec,onPage){
 const sqlOf=keysetSql(spec);
 const hash=createHash('sha256');
 let rows=0,pages=0,cursor=null;
 for(;;){
  const page=await rowsOf(binding,cursor?sqlOf.next:sqlOf.first,cursor??[]);
  pages++;
  for(const row of page){hash.update(stableJson(row)+'\n');}
  rows+=page.length;
  if(page.length)await onPage(page);
  if(page.length<PAGE_SIZE)break;
  const last=page[page.length-1];
  const next=spec.pk.map(column=>last[column]);
  if(next.some(value=>value===undefined||value===null)||(cursor&&stableJson(next)===stableJson(cursor)))throw stop('unknown_state');
  cursor=next;
 }
 return {rows,pages,sha256:hash.digest('hex')};
}

// ---- the consistency fence (existing monotonic fences only; no counter invented, no schema added) ----
// Every writer of the tables above bumps `canonical_revision` of the entity it changes in the SAME batch (kind 'person' for records, evidence, aliases, credits,
// claims, redirects, localization and conflicts; kind 'film' for Film verification, identities and Film redirects; tests/canonical-person-v1-parity.mjs
// pins that every src/ writer of these tables references the revision bump), and the authority/owner markers carry a generation. A revision only increases, so
// an equal full set of (kind, id, revision) rows read before and after the capture proves no covered write committed between the two reads (no ABA).
export const FENCE_SQL={
 first:"SELECT kind,id,revision FROM canonical_revision WHERE kind IN ('person','film') ORDER BY kind,id LIMIT "+PAGE_SIZE,
 next:"SELECT kind,id,revision FROM canonical_revision WHERE kind IN ('person','film') AND (kind,id)>(?,?) ORDER BY kind,id LIMIT "+PAGE_SIZE,
};
export const MARKER_SQL=Object.freeze({
 personAuthority:'SELECT id,mode,generation,updated_at FROM canonical_person_authority',
 filmPerson:'SELECT id,mode,cutover,generation FROM film_person_authority',
 filmBaseline:'SELECT id,state,reference,updated_at FROM film_person_baseline',
 owner:'SELECT id,mode,generation,writes FROM owner_review_authority',
 // version is recorded on the fence (and in markersDigest for artifact integrity); it is not an invalidation pin (ADR 0263).
 schemaContract:'SELECT id,version FROM schema_contract',
});
export const MARKER_TABLES=Object.freeze({
 personAuthority:'canonical_person_authority',
 filmPerson:'film_person_authority',
 filmBaseline:'film_person_baseline',
 owner:'owner_review_authority',
 schemaContract:'schema_contract',
});
export function pinMarkers(markers){
 const out={};
 for(const [name,rows] of Object.entries(markers??{})){
  if(name!=='schemaContract'){out[name]=rows;continue;}
  out[name]=(Array.isArray(rows)?rows:[]).map(row=>{
   if(!row||typeof row!=='object'||Array.isArray(row))return row;
   const pin={};
   for(const [key,value] of Object.entries(row))if(key!=='version')pin[key]=value;
   return pin;
  });
 }
 return out;
}
export const markersDigestOf=markers=>sha256(stableJson(markers??{}));
export const authorityMarkersDigest=markers=>sha256(stableJson(pinMarkers(markers)));
export function movedAuthorityMarkers(before,after){
 const a=pinMarkers(before?.markers),b=pinMarkers(after?.markers);
 return [...new Set([...Object.keys(a),...Object.keys(b)])].filter(name=>stableJson(a[name]??null)!==stableJson(b[name]??null)).sort();
}
async function loadMarkers(binding){
 const markers={};
 for(const [name,sql] of Object.entries(MARKER_SQL))markers[name]=await rowsOf(binding,sql);
 return {markers,markersDigest:markersDigestOf(markers)};
}
export async function readMarkers(binding){
 return loadMarkers(binding);
}
export const revisionMapDigest=map=>sha256(stableJson(Object.entries(map).sort(([a],[b])=>(a<b?-1:a>b?1:0))));
export async function readFence(binding,{now=()=>new Date().toISOString()}={}){
 const schema=await readPersonSchema({DB:binding});
 if(schema.verdict!=='ready')throw stop('schema_not_ready',{verdict:schema.verdict});
 const {markers,markersDigest}=await loadMarkers(binding);
 // Defense in depth for the writers that carry no revision bump (the O2 seed statements, owner-review entry replacement, offline operator scripts): the row
 // count of every captured table. A bump-less INSERT/DELETE moves it; an in-place UPDATE by such a writer is not detectable here (see the runbook limits).
 const counts={};
 for(const spec of EXTRACT_TABLES)counts[spec.name]=await countOf(binding,'SELECT COUNT(*) AS n FROM '+spec.name+(spec.where?' WHERE '+spec.where:''));
 const revisions={person:{},film:{}};
 let cursor=null;
 for(;;){
  const page=await rowsOf(binding,cursor?FENCE_SQL.next:FENCE_SQL.first,cursor??[]);
  for(const row of page)revisions[row.kind][row.id]=row.revision;
  if(page.length<PAGE_SIZE)break;
  const last=page[page.length-1];
  cursor=[last.kind,last.id];
 }
 const digestOf=revisionMapDigest;
 return {at:now(),markers,markersDigest,counts,countsDigest:sha256(stableJson(counts)),revisions,
  personRows:Object.keys(revisions.person).length,filmRows:Object.keys(revisions.film).length,personDigest:digestOf(revisions.person),filmDigest:digestOf(revisions.film)};
}
export function fenceDiff(before,after){
 const moved={persons:[],films:[]};
 for(const kind of ['person','film']){
  const ids=new Set([...Object.keys(before.revisions[kind]),...Object.keys(after.revisions[kind])]);
  // presence is part of the comparison: a row that appears or disappears is a movement, never equal to a missing/zero value
  for(const id of [...ids].sort()){
   const a=Object.hasOwn(before.revisions[kind],id)?before.revisions[kind][id]:null,b=Object.hasOwn(after.revisions[kind],id)?after.revisions[kind][id]:null;
   if(a!==b)moved[kind==='person'?'persons':'films'].push(id);
  }
 }
 const countsMoved=Object.keys(before.counts).filter(name=>before.counts[name]!==after.counts[name]);
 // Invalidation omits schema_contract.version (ADR 0263). The recorded markersDigest still hashes the full rows.
 const movedMarkers=movedAuthorityMarkers(before,after);
 const markersMoved=movedMarkers.length>0;
 return {markersMoved,movedMarkers,countsMoved,movedPersons:moved.persons,movedFilms:moved.films,
  moved:markersMoved||countsMoved.length>0||moved.persons.length>0||moved.films.length>0};
}
// Person revision, authority/owner markers (ADR 0263: schema_contract.version is not a pin) and per-table counts. Film-only revision growth is not covered: the caller rechecks the consumed projection.
export function coveredFenceMoved(diff){
 return Boolean(diff?.markersMoved)||(Array.isArray(diff?.countsMoved)&&diff.countsMoved.length>0)||(Array.isArray(diff?.movedPersons)&&diff.movedPersons.length>0);
}
// ---- Film-only movement: recheck the projection the replay actually consumes, never "any Film revision moved" ----
// What a Film contributes to V1 (traced in docs/runbooks/canonical-person-reconciliation.md and pinned by tests/canonical-person-v1-parity.mjs against the consumer sources):
// S7 (readPersonFilmography) reads film_redirect (from_id,to_film_id) and the credit tables; O2 readSnapshot/verifiedFilms (the S8 `films` input) reads film.id,
// film.canonical_identity and film_external_id (tmdb/tmdb_tv: scheme,value,trusted,conflicting); the credit rows are compared whole. Everything else on a Film row
// (titles, poster, metadata, dimensions) is not consumed, so a Film revision bump that leaves this projection equal to the replica is a proven irrelevant update.
// Admission/deletion (row counts), a changed identity/trust/conflict/redirect/credit (same-count UPDATE included), any Person, marker or count movement stay a stop.
export const FILM_PROJECTION=Object.freeze([
 {name:'film',select:'id,canonical_identity',ids:['id'],order:'id'},
 {name:'film_external_id',select:'film_id,scheme,value,trusted,conflicting',where:"scheme IN ('tmdb','tmdb_tv') AND ",ids:['film_id'],order:'film_id,scheme,value'},
 {name:'film_redirect',select:'from_id,to_film_id',ids:['from_id','to_film_id'],order:'from_id,to_film_id'},
 {name:'film_person_credit',select:'*',ids:['film_id'],order:'film_id,person_id,role'},
 {name:'film_person_credit_record',select:'*',ids:['film_id'],order:'film_id,record_id,role,source,source_ordinal'},
]);
export const FILM_RECHECK_CHUNK=500;
const projectionSql=spec=>'SELECT '+spec.select+' FROM '+spec.name+' WHERE '+(spec.where??'')+'('+spec.ids.map(column=>column+' IN (SELECT value FROM json_each(?))').join(' OR ')+') ORDER BY '+spec.order;
const filmsOfRow=row=>[row.id,row.film_id,row.from_id,row.to_film_id].filter(value=>typeof value==='string');
export const FILM_PROJECTION_CONTRACT=Object.freeze({id:'film-projection-v1',tables:FILM_PROJECTION.map(({name,select,where,ids,order})=>({name,select,where:where??null,ids,order}))});
export const FILM_PROJECTION_CONTRACT_SHA256=sha256(stableJson(FILM_PROJECTION_CONTRACT));
// One deterministic digest per Film of its whole consumed projection (the row lists of every projection table that mention the Film, an incoming or outgoing
// redirect counting for both of its Films; an empty projection has the digest of five empty lists). The same function runs on the replica (proof) and on live (recheck).
export async function filmProjectionDigests(binding,ids){
 const sorted=[...new Set(ids)].sort(),parts=new Map();
 const slot=id=>{if(!parts.has(id))parts.set(id,Object.fromEntries(FILM_PROJECTION.map(spec=>[spec.name,[]])));return parts.get(id);};
 for(const spec of FILM_PROJECTION){
  const sql=projectionSql(spec);
  for(let at=0;at<sorted.length;at+=FILM_RECHECK_CHUNK){
   const chunk=sorted.slice(at,at+FILM_RECHECK_CHUNK),list=JSON.stringify(chunk),member=new Set(chunk);
   for(const row of await rowsOf(binding,sql,spec.ids.map(()=>list)))for(const id of new Set(filmsOfRow(row)))if(member.has(id))slot(id)[spec.name].push(row);
  }
 }
 const digests=new Map();
 for(const id of sorted)digests.set(id,sha256(stableJson(slot(id))));
 return digests;
}
// The same per-Film digests `adjudicateAgainstProof` uses: live versus the replica (or any other binding that holds the consumed projection).
export async function filmsWithChangedProjection(live,replica,ids){
 const sorted=[...new Set(ids)].sort();
 if(!sorted.length)return [];
 const fromLive=await filmProjectionDigests(live,sorted);
 const fromReplica=await filmProjectionDigests(replica,sorted);
 return sorted.filter(id=>fromLive.get(id)!==fromReplica.get(id));
}
const EMPTY_FILM_DIGEST=sha256(stableJson(Object.fromEntries(FILM_PROJECTION.map(spec=>[spec.name,[]]))));
// Judges a fence movement. Anything but Film revisions that appeared or increased is a stop with the caller's reason. A Film-only movement is accepted only when the
// consumed projection of exactly the moved Films, read live, equals the replica, and a second full fence read after that recheck equals the one it was judged on (so
// nothing covered moved while the recheck read; a racing recheck is a stop, never retried silently). No new state, no cap: the recheck is bounded by the moved set.
// What this proves: the fences read markers, counts and the paged revision rows one after another (not atomically); under the writers' monotonic, same-batch bump
// assumption a successful bracket establishes equality of the consumed projection at a boundary after the projection reads and before the confirming scan - not
// immobility through the end of that scan - and a write whose revision page had already been read is not seen by it. A later O3 freshness check stays mandatory.
// `observe` receives what was actually seen BEFORE it is judged ('candidate', 'confirming') and the recheck record, so a stop keeps the fence that caused it.
export async function adjudicateFence({live,replica,before,after,reason,now=()=>new Date().toISOString(),observe=()=>{}}){
 observe('candidate',after);
 const diff=fenceDiff(before,after);
 if(!diff.moved)return {fence:after,recheck:null};
 const detail={markersMoved:diff.markersMoved,countsMoved:diff.countsMoved,movedPersons:diff.movedPersons.length,movedFilms:diff.movedFilms.length,persons:diff.movedPersons.slice(0,50),films:diff.movedFilms.slice(0,50)};
 if(diff.markersMoved||diff.countsMoved.length||diff.movedPersons.length)throw stop(reason,detail);
 const regressed=diff.movedFilms.filter(id=>{const a=before.revisions.film[id],b=after.revisions.film[id];return b===undefined||(a!==undefined&&b<=a);});
 if(regressed.length)throw stop(reason,{...detail,filmRevisionRegressed:regressed.length});
 const ids=[...diff.movedFilms].sort();
 const record={reason,movedFilms:ids.length,candidateFenceAt:after.at,projectionReadStartedAt:now(),projectionReadEndedAt:null,tables:{},confirmingFenceAt:null,outcome:'rechecking',
  boundary:'equality of the consumed projection at a boundary after the projection reads and before the confirming scan; the confirming scan is not atomic and a recheck never proves immobility through its end'};
 const note=patch=>{Object.assign(record,patch);observe('recheck',{...record});};
 note({});
 const tables={},changed=new Set();
 let statements=0;
 for(const spec of FILM_PROJECTION){
  const sql=projectionSql(spec);
  let liveRows=0,replicaRows=0,differing=0;
  for(let at=0;at<ids.length;at+=FILM_RECHECK_CHUNK){
   const list=JSON.stringify(ids.slice(at,at+FILM_RECHECK_CHUNK)),params=spec.ids.map(()=>list);
   const fromLive=await rowsOf(live,sql,params),fromReplica=await rowsOf(replica,sql,params);
   statements++;
   liveRows+=fromLive.length;replicaRows+=fromReplica.length;
   const liveSet=new Set(fromLive.map(stableJson)),replicaSet=new Set(fromReplica.map(stableJson));
   for(const row of fromLive)if(!replicaSet.has(stableJson(row))){differing++;for(const id of filmsOfRow(row))changed.add(id);}
   for(const row of fromReplica)if(!liveSet.has(stableJson(row))){differing++;for(const id of filmsOfRow(row))changed.add(id);}
  }
  tables[spec.name]={live:liveRows,replica:replicaRows,differing};
 }
 note({projectionReadEndedAt:now(),tables,projectionStatements:statements});
 if(changed.size){
  note({outcome:'projection_differs',changedFilmCount:changed.size});
  throw stop(reason,{...detail,relevantProjectionChanged:true,projection:tables,changedFilms:[...changed].sort().slice(0,50),changedFilmCount:changed.size});
 }
 const again=await readFence(live,{now});
 observe('confirming',again);
 const second=fenceDiff(after,again);
 note({confirmingFenceAt:again.at});
 if(second.moved){
  note({outcome:'confirming_fence_moved'});
  throw stop('snapshot_moved_during_film_recheck',{markersMoved:second.markersMoved,countsMoved:second.countsMoved,movedPersons:second.movedPersons.length,movedFilms:second.movedFilms.length,films:second.movedFilms.slice(0,50)});
 }
 note({outcome:'accepted'});
 return {fence:again,recheck:{...record}};
}
// ---- delta reconciliation of the replica (AIR-763): normal concurrent writers are expected; the replica follows them, it does not demand a quiet catalog ----
// The accepted contract is NOT "nothing moved during the capture" but "the replica equals live at a checkpoint, proven from monotonic evidence". The writers of every captured
// table bump `canonical_revision` of the entity they change in the same batch (pinned by tests/canonical-person-v1-parity.mjs against src/), a revision only increases, and the
// authority/owner markers carry a generation. So, against the fence the replica reflects:
//   - an entity whose revision is equal was not written (its captured rows are one consistent state, whenever each table page was read);
//   - an entity whose revision appeared/increased/disappeared is PENDING: its dependency closure is deleted from the replica and re-read from live AFTER the fence that named it
//     (person rows, member records and their evidence, credits by Person, by record and by Film, redirects at both endpoints, Films with identity and redirects, and every KEY CLAIM of
//     a key the pending entities touch: native keys of their records, their evidence keys, the keys of the claims they held, old and new, whoever holds the claim now, or nobody);
//   - every read is a fixed-shape keyset-paged statement (one JSON array bound, ORDER BY primary key, LIMIT PAGE_SIZE), so no result is unbounded and none is truncated;
//   - the next fence names what was written while that refresh read; the loop ends when a refresh interval saw no covered write, i.e. the replica equals live at a boundary after the
//     refresh reads and before the confirming fence scan (the same non-atomic boundary the Film recheck always had; it is not a global snapshot and is never claimed to be one);
//   - small tables whose writers carry no revision bump (owner review entries, and the localization sources/conflicts/redirects when their row count moved) are re-read whole;
//   - the per-table row counts of the replica must equal the live counts of the converged fence: a difference no revision explains is an integrity finding, a STOP, never discarded.
// Genuine failures stay stops: an authority/owner marker or schema movement, a revision that disappeared or did not increase, a count nothing explains. A movement that keeps arriving is NOT a
// failure: the work spent following it is bounded by an envelope (statements, below) and exhausting it is reported as its own reason (`reconcile_budget_exhausted`), never as an integrity finding.
// What it does not prove: an in-place UPDATE by a writer that neither bumps a revision nor changes a count (listed in the runbook), and equality through the end of the confirming scan.
export const RECONCILE_RULES=Object.freeze({skewReads:2,chunk:500});
export const REFRESH_WHOLE=Object.freeze(['owner_review_entry','person_localization_source','localization_conflict','person_redirect']);
const ALWAYS_WHOLE=Object.freeze(['owner_review_entry']);
const CLOSURE=Object.freeze([
 {name:'person',by:[['A','id']]},
 {name:'person_alias',by:[['A','person_id']]},
 {name:'person_external_id',by:[['A','person_id']],keys:true},
 {name:'person_dimension',by:[['A','person_id']]},
 {name:'film_person_credit',by:[['A','person_id'],['F','film_id']]},
 {name:'person_record',by:[['A','person_id'],['R','record_id']]},
 {name:'person_record_external_id',by:[['R','record_id']],keys:true},
 {name:'person_record_alias',by:[['R','record_id']]},
 {name:'film_person_credit_record',by:[['A','person_id'],['R','record_id'],['F','film_id']]},
 {name:'person_key_claim',by:[['A','person_id']],claims:true},
 {name:'person_localization_source',by:[['A','person_id']]},
 {name:'localization_conflict',by:[['A','entity_id']]},
 {name:'person_redirect',by:[['A','from_id'],['A','to_person_id']]},
 {name:'film',by:[['F','id']]},
 {name:'film_external_id',by:[['F','film_id']]},
 {name:'film_redirect',by:[['F','from_id'],['F','to_film_id']]},
]);
const specOf=name=>EXTRACT_TABLES.find(spec=>spec.name===name);
const pkOf=(spec,row)=>stableJson(spec.pk.map(column=>row[column]));
const sqlList=ids=>"(SELECT value FROM json_each('"+JSON.stringify(ids).replace(/'/g,"''")+"'))";
const splitList=(list,size)=>{const out=[];for(let at=0;at<list.length;at+=size)out.push(list.slice(at,at+size));return out;};
const tableCounts=async(binding)=>{
 const counts={};
 for(const spec of EXTRACT_TABLES)counts[spec.name]=await countOf(binding,'SELECT COUNT(*) AS n FROM '+spec.name+(spec.where?' WHERE '+spec.where:''));
 return counts;
};
// One keyset-paged read of a table under a predicate: the same fixed statement for any scope (its list is ONE bound JSON array), PAGE_SIZE rows per page, ordered by primary key, a
// page above the page size or a cursor that does not advance is refused (never truncated, never looped).
export async function pagedRows(binding,spec,predicate,params){
 const out=[];
 let cursor=null;
 for(;;){
  const sql='SELECT * FROM '+spec.name+' WHERE '+(spec.where?spec.where+' AND ':'')+'('+predicate+')'+(cursor?' AND ('+spec.pk.join(',')+')>('+spec.pk.map(()=>'?').join(',')+')':'')+' ORDER BY '+spec.pk.join(',')+' LIMIT '+PAGE_SIZE;
  const page=await rowsOf(binding,sql,[...params,...(cursor??[])]);
  if(page.length>PAGE_SIZE)throw stop('unknown_state');
  out.push(...page);
  if(page.length<PAGE_SIZE)break;
  const next=spec.pk.map(column=>page[page.length-1][column]);
  if(next.some(value=>value===undefined||value===null)||(cursor&&stableJson(next)===stableJson(cursor)))throw stop('unknown_state');
  cursor=next;
 }
 return out;
}
const byColumn=(binding,spec,column,ids)=>pagedRows(binding,spec,column+' IN (SELECT value FROM json_each(?))',[JSON.stringify(ids)]);
const byPrimaryKey=(binding,spec,keys)=>pagedRows(binding,spec,'('+spec.pk.join(',')+') IN (SELECT '+spec.pk.map((column,at)=>"json_extract(value,'$["+at+"]')").join(',')+' FROM json_each(?))',[JSON.stringify(keys)]);
const triggersOff=(replica,body)=>replica.triggers.map(item=>'DROP TRIGGER IF EXISTS '+item.name+';').join('\n')+'\nBEGIN;\n'+body+'COMMIT;\n'+replica.triggers.map(item=>item.sql+';').join('\n');
// Refreshes the closure of the pending Persons/Films in the replica from live, as of `fence` (the revision map that named them). Returns what was refreshed.
export async function refreshClosure({live,replica,persons,films,fence}){
 const A=[...new Set(persons)].sort(),F=[...new Set(films)].sort();
 const recordRows=specOf('person_record');
 const recordsReplica=[];
 for(const part of splitList(A,RECONCILE_RULES.chunk))recordsReplica.push(...(await byColumn(replica.db,recordRows,'person_id',part)).map(row=>row.record_id));
 const recordsLive=[];
 for(const part of splitList(A,RECONCILE_RULES.chunk))recordsLive.push(...(await byColumn(live,recordRows,'person_id',part)).map(row=>row.record_id));
 // a legacy Person id is also the id of its own source record (a write on the record may bump either the holder or that Person), so the records whose id IS a pending Person are members too
 for(const part of splitList(A,RECONCILE_RULES.chunk)){
  recordsReplica.push(...(await byColumn(replica.db,recordRows,'record_id',part)).map(row=>row.record_id));
  recordsLive.push(...(await byColumn(live,recordRows,'record_id',part)).map(row=>row.record_id));
 }
 const R=[...new Set([...recordsReplica,...recordsLive])].sort();
 const sets={A,R,F};
 // the keys the pending entities touch: native keys of their records, plus the keys of their evidence rows and claims as the replica held them and as live holds them now
 const keys=new Map();
 const addKey=(scheme,value)=>{if(typeof scheme==='string'&&typeof value==='string')keys.set(stableJson([scheme,value]),[scheme,value]);};
 for(const recordId of R){const native=nativeKeyOf(recordId);if(native)addKey(native.scheme,native.value);}
 const reads={},scripts=[];
 for(const table of CLOSURE){
  const spec=specOf(table.name);
  const clauses=table.by.filter(([setName])=>sets[setName].length);
  const replicaRows=new Map(),liveRows=new Map();
  for(const [setName,column] of clauses)for(const part of splitList(sets[setName],RECONCILE_RULES.chunk)){
   for(const row of await byColumn(replica.db,spec,column,part))replicaRows.set(pkOf(spec,row),row);
   for(const row of await byColumn(live,spec,column,part))liveRows.set(pkOf(spec,row),row);
  }
  if(table.keys)for(const row of [...replicaRows.values(),...liveRows.values()])addKey(row.scheme,row.value);
  if(table.claims){
   // claims by the touched keys as well, whoever holds them now (or nobody): a claim removed from an UNCHANGED holder because a native/competing record arrived is read by its key
   for(const row of [...replicaRows.values(),...liveRows.values()])addKey(row.scheme,row.value);
   const keyList=[...keys.values()];
   for(const part of splitList(keyList,RECONCILE_RULES.chunk)){
    for(const row of await byPrimaryKey(replica.db,spec,part))replicaRows.set(pkOf(spec,row),row);
    for(const row of await byPrimaryKey(live,spec,part))liveRows.set(pkOf(spec,row),row);
   }
  }
  // a row the replica held that live holds under the same key elsewhere (moved owner) is replaced too
  const missing=[...replicaRows.keys()].filter(key=>!liveRows.has(key)).map(key=>JSON.parse(key));
  for(const part of splitList(missing,RECONCILE_RULES.chunk))for(const row of await byPrimaryKey(live,spec,part))liveRows.set(pkOf(spec,row),row);
  reads[table.name]=[...liveRows.values()];
  const allKeys=[...new Map([...replicaRows.keys(),...liveRows.keys()].map(key=>[key,JSON.parse(key)])).values()];
  const where=spec.where?spec.where+' AND ':'';
  let script='';
  const pkIn=list=>'('+spec.pk.join(',')+') IN (SELECT '+spec.pk.map((column,at)=>"json_extract(value,'$["+at+"]')").join(',')+" FROM json_each('"+JSON.stringify(list).replace(/'/g,"''")+"'))";
  for(const part of splitList(allKeys,RECONCILE_RULES.chunk))script+='DELETE FROM '+table.name+' WHERE '+where+pkIn(part)+';\n';
  for(const [setName,column] of clauses)script+='DELETE FROM '+table.name+' WHERE '+where+column+' IN '+sqlList(sets[setName])+';\n';
  for(const part of splitList(reads[table.name],PAGE_SIZE))script+=insertSql(table.name,part);
  scripts.push(script);
 }
 const revisionRows=[];
 for(const [kind,ids] of [['person',A],['film',F]])for(const id of ids)if(Object.hasOwn(fence.revisions[kind],id))revisionRows.push({kind,id,revision:fence.revisions[kind][id],updated_at:fence.at});
 let tail='DELETE FROM canonical_revision WHERE (kind=\'person\' AND id IN '+sqlList(A)+') OR (kind=\'film\' AND id IN '+sqlList(F)+');\n';
 for(const part of splitList(revisionRows,PAGE_SIZE))tail+=insertSql('canonical_revision',part);
 sqliteScript(replica.file,triggersOff(replica,scripts.join('')+tail));
 return {persons:A.length,films:F.length,records:R.length,keys:keys.size,rows:Object.fromEntries(CLOSURE.map(table=>[table.name,reads[table.name].length]))};
}
// The small tables whose writers carry no revision bump are compared whole and replaced when they differ.
async function refreshWhole({live,replica,names}){
 const changed=[];
 let script='';
 for(const name of names){
  const spec=specOf(name);
  const fromLive=[];
  await extractTable(live,spec,rows=>{fromLive.push(...rows);});
  const fromReplica=[];
  await extractTable(replica.db,spec,rows=>{fromReplica.push(...rows);});
  if(stableJson(fromLive)===stableJson(fromReplica))continue;
  changed.push(name);
  script+='DELETE FROM '+name+(spec.where?' WHERE '+spec.where:'')+';\n';
  for(const part of splitList(fromLive,PAGE_SIZE))script+=insertSql(name,part);
 }
 if(script)sqliteScript(replica.file,triggersOff(replica,script));
 return changed;
}
// Judges the movement since the fence the replica reflects and brings the replica to it. `observe` receives what was seen BEFORE it is judged; `rounds` receives one record per round as it
// happens (so a stop keeps them). Returns {fence, rounds, touched, changed}: the converged fence, the rounds, the ids touched, and whether the replica changed at all (a whole-table
// refresh counts: the caller must derive again). Throws OperatorStop with the caller's reason for a marker/authority movement or a vanished/non-increasing revision,
// `unexplained_count_movement`/`reconcile_count_mismatch` for an integrity finding and `reconcile_budget_exhausted` when following the movement has cost the whole envelope `budget`
// ({spent(), limit}: statements the operation may spend, set by the caller to what a restart would cost; exhausting it is not an integrity finding).
// `filmFollow`: `'all'` (V1 default) re-reads every Film whose revision appeared or increased; `'projection'` (O3) follows only Films whose consumed projection differs from the replica — Film-only revision growth with an equal projection is not `moved`. Person revision, authority/owner markers and count movement stay fail-closed. `budget.setPhase(name)` is optional accounting (`readFence` vs `refreshClosure`).
export async function reconcileReplica({live,replica,before,after,reason,now=()=>new Date().toISOString(),observe=()=>{},rules=RECONCILE_RULES,rounds=[],budget=null,filmFollow='all'}){
 let reflected=before,candidate=after;
 const touched={persons:new Set(),films:new Set()};
 let skewReads=0,previous=new Set();
 const startedWith=rounds.length;
 const setPhase=name=>{if(typeof budget?.setPhase==='function')budget.setPhase(name);};
 for(let round=1;;round++){
  observe('candidate',candidate);
  const diff=fenceDiff(reflected,candidate);
  const detail={round,markersMoved:diff.markersMoved,countsMoved:diff.countsMoved,movedPersons:diff.movedPersons.length,movedFilms:diff.movedFilms.length};
  if(diff.markersMoved)throw stop(reason,{...detail,authorityMoved:true,markers:diff.movedMarkers,rounds});
  if(budget&&budget.spent()>budget.limit)throw stop('reconcile_budget_exhausted',{...detail,statements:budget.spent(),limit:budget.limit,rounds});
  const covered=diff.countsMoved.filter(name=>!REFRESH_WHOLE.includes(name));
  if(covered.length&&!diff.movedPersons.length&&!diff.movedFilms.length){
   // A fence is not atomic: its counts and its revisions are read a moment apart, so a count may lead a revision (or trail one a previous round already consumed). A count movement
   // with no revision movement is explained when the replica already holds exactly that many rows; otherwise the fence is read again (the writer's bump may not be visible yet);
   // only a count that stays unexplained by both is an integrity finding (a writer without a revision bump the replica cannot see).
   const have=await tableCounts(replica.db);
   const differing=Object.fromEntries(covered.filter(name=>have[name]!==candidate.counts[name]).map(name=>[name,{live:candidate.counts[name],replica:have[name]}]));
   if(Object.keys(differing).length){
    if(++skewReads>rules.skewReads)throw stop('unexplained_count_movement',{...detail,tables:differing,rounds});
    setPhase('readFence');
    candidate=await readFence(live,{now});
    continue;
   }
  }
  const regressed=[...diff.movedPersons.filter(id=>{const a=reflected.revisions.person[id],b=candidate.revisions.person[id];return b===undefined||(a!==undefined&&b<=a);}),...diff.movedFilms.filter(id=>{const a=reflected.revisions.film[id],b=candidate.revisions.film[id];return b===undefined||(a!==undefined&&b<=a);})];
  if(regressed.length)throw stop(reason,{...detail,revisionRegressed:regressed.length,rounds});
  let followFilms=diff.movedFilms;
  if(filmFollow==='projection'&&diff.movedFilms.length){
   setPhase('readFence');
   followFilms=await filmsWithChangedProjection(live,replica.db,diff.movedFilms);
  }
  const size=diff.movedPersons.length+followFilms.length;
  setPhase('refreshClosure');
  const whole=await refreshWhole({live,replica,names:[...ALWAYS_WHOLE,...diff.countsMoved.filter(name=>REFRESH_WHOLE.includes(name)&&!ALWAYS_WHOLE.includes(name))]});
  if(!size&&!whole.length){
   // converged: what the replica holds must equal what the converged fence counted, table by table
   const have=await tableCounts(replica.db),differing={};
   for(const name of Object.keys(candidate.counts))if(have[name]!==candidate.counts[name])differing[name]={live:candidate.counts[name],replica:have[name]};
   if(Object.keys(differing).length)throw stop('reconcile_count_mismatch',{...detail,tables:differing,rounds});
   return {fence:candidate,rounds,touched:{persons:[...touched.persons].sort(),films:[...touched.films].sort()},changed:rounds.length>startedWith};
  }
  const moved=new Set([...diff.movedPersons,...followFilms]);
  const repeated=[...moved].filter(id=>previous.has(id)).length;
  const refreshed=size?await refreshClosure({live,replica,persons:diff.movedPersons,films:followFilms,fence:candidate}):{persons:0,films:0,records:0,keys:0,rows:{}};
  for(const id of diff.movedPersons)touched.persons.add(id);
  for(const id of followFilms)touched.films.add(id);
  rounds.push({round,at:now(),movedPersons:diff.movedPersons.length,movedFilms:diff.movedFilms.length,followedFilms:followFilms.length,newArrivals:moved.size-repeated,repeatedFromPreviousRound:repeated,countsMoved:diff.countsMoved,refreshed,wholeTablesReplaced:whole,statementsSpent:budget?budget.spent():null});
  previous=moved;
  reflected=candidate;
  setPhase('readFence');
  candidate=await readFence(live,{now});
 }
}

// ---- the reusable proof for a later O3 freshness check (private; bound into the report evidence) ----
// Terminal exact Film revision presence/values, the per-Film digest of the consumed projection (every Film that has any projection rows, incoming and outgoing
// redirects and both credit tables included; a Film absent from `projection` has the empty digest) and the terminal Person/marker/count fence summary. It holds no raw
// rows and no metadata, survives the replica deletion, and is bound to the report by `evidence.filmProof.sha256` (itself inside `evidenceSha256`) and to the
// projection contract by `contractSha256`.
export async function buildFilmProof({replica,fence}){
 const ids=new Set(Object.keys(fence.revisions.film));
 for(const sql of ['SELECT id AS f FROM film',"SELECT DISTINCT film_id AS f FROM film_external_id WHERE scheme IN ('tmdb','tmdb_tv')",'SELECT from_id AS f FROM film_redirect','SELECT to_film_id AS f FROM film_redirect','SELECT DISTINCT film_id AS f FROM film_person_credit','SELECT DISTINCT film_id AS f FROM film_person_credit_record'])
  for(const row of await rowsOf(replica,sql))if(typeof row.f==='string')ids.add(row.f);
 const digests=await filmProjectionDigests(replica,[...ids]);
 const projection={};
 for(const [id,digest] of [...digests].sort(([a],[b])=>(a<b?-1:a>b?1:0)))if(digest!==EMPTY_FILM_DIGEST)projection[id]=digest;
 const revisions=Object.fromEntries(Object.entries(fence.revisions.film).sort(([a],[b])=>(a<b?-1:a>b?1:0)));
 const body={contractSha256:FILM_PROJECTION_CONTRACT_SHA256,emptyProjectionDigest:EMPTY_FILM_DIGEST,fence:{at:fence.at,markersDigest:fence.markersDigest,counts:fence.counts,personRows:fence.personRows,personDigest:fence.personDigest},revisions,projection};
 return {body,sha256:sha256(stableJson(body))};
}
export const filmProofDigest=body=>sha256(stableJson(body));
export const proofSummary=proof=>({sha256:proof.sha256,contractSha256:proof.body.contractSha256,fenceAt:proof.body.fence.at,filmRevisionRows:Object.keys(proof.body.revisions).length,filmsWithProjection:Object.keys(proof.body.projection).length});
// Offline reuse (O3 evidence contract, no O3 here): from a retained report alone, decide whether what happened since V1 is only an irrelevant Film movement. The report
// must be intact (proof digest, evidence digest, projection contract), Person/marker/count state must be unchanged, Film revisions may only have appeared or increased,
// the live projection of exactly the moved Films must equal the proven digests (a Film unknown to the proof must still have an empty projection), and a confirming fence
// must equal the judged one. No replica, no raw rows, no full V1.
export async function adjudicateAgainstProof({binding,report,now=()=>new Date().toISOString()}){
 // FRESHNESS ONLY: even an eligible proof is not Controller/owner acceptance of V1 and not an O3 GO. Everything below is decided from the report alone, before any read.
 const eligibility=report?.evidence?.eligibility;
 if(!report||!report.evidence||!eligibility||eligibility.v1Passed!==true||report.passed!==true||eligibility.ok!==true||eligibility.groundingComplete!==true||eligibility.readerUnserved!==0)throw stop('film_proof_ineligible',{reportPassed:report?.passed??null,evidencePassed:eligibility?.v1Passed??null});
 if(!report.evidence||evidenceSha256(report.evidence)!==report.evidenceSha256)throw stop('film_proof_tampered');
 const proof=report.filmProof;
 if(!proof||!proof.body||typeof proof.sha256!=='string')throw stop('film_proof_missing');
 if(sha256(stableJson(proof.body))!==proof.sha256||report.evidence.filmProof?.sha256!==proof.sha256)throw stop('film_proof_tampered');
 if(proof.body.contractSha256!==FILM_PROJECTION_CONTRACT_SHA256||report.evidence.filmProof.contractSha256!==FILM_PROJECTION_CONTRACT_SHA256)throw stop('film_proof_contract_mismatch');
 const {body}=proof;
 const first=await readFence(binding,{now});
 if(first.markersDigest!==body.fence.markersDigest||stableJson(first.counts)!==stableJson(body.fence.counts)||first.personDigest!==body.fence.personDigest||first.personRows!==body.fence.personRows)throw stop('film_proof_state_moved',{markersMoved:first.markersDigest!==body.fence.markersDigest,countsMoved:Object.keys(first.counts).filter(name=>first.counts[name]!==body.fence.counts[name]),personMoved:first.personDigest!==body.fence.personDigest});
 const moved=[],invalid=[];
 for(const id of new Set([...Object.keys(body.revisions),...Object.keys(first.revisions.film)])){
  const a=Object.hasOwn(body.revisions,id)?body.revisions[id]:null,b=Object.hasOwn(first.revisions.film,id)?first.revisions.film[id]:null;
  if(a===b)continue;
  if(b===null||(a!==null&&b<=a))invalid.push(id);else moved.push(id);
 }
 if(invalid.length)throw stop('film_proof_revision_regressed',{count:invalid.length,films:invalid.sort().slice(0,50)});
 moved.sort();
 const started=now();
 const digests=await filmProjectionDigests(binding,moved);
 const changed=moved.filter(id=>digests.get(id)!==(body.projection[id]??body.emptyProjectionDigest));
 if(changed.length)throw stop('film_proof_projection_changed',{count:changed.length,films:changed.slice(0,50)});
 const again=await readFence(binding,{now});
 const second=fenceDiff(first,again);
 if(second.moved)throw stop('film_proof_moved_during_recheck',{movedPersons:second.movedPersons.length,movedFilms:second.movedFilms.length,markersMoved:second.markersMoved,countsMoved:second.countsMoved});
 return {accepted:true,movedFilms:moved.length,projectionReadStartedAt:started,confirmingFenceAt:again.at,note:'equality of the consumed projection at a boundary before the confirming scan; the freshness check of the caller stays mandatory'};
}
const fenceSummary=fence=>({at:fence.at,personRows:fence.personRows,filmRows:fence.filmRows,personDigest:fence.personDigest,filmDigest:fence.filmDigest,markersDigest:fence.markersDigest,countsDigest:fence.countsDigest});

// ---- the local replica ----
const literal=value=>{
 if(value===null||value===undefined)return 'NULL';
 if(typeof value==='number'){if(!Number.isFinite(value))throw stop('unknown_state');return String(value);}
 if(typeof value==='boolean')return value?'1':'0';
 if(typeof value==='string')return "'"+value.replace(/'/g,"''")+"'";
 throw stop('unknown_state');
};
const sqliteScript=(file,text)=>{
 const result=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=OFF;\n'+text,encoding:'utf8',maxBuffer:1<<29});
 if(result.status!==0)throw stop('replica_write_failed',{message:String(result.stderr||'').trim().slice(0,200)});
};
export function insertSql(table,rows){
 const columns=Object.keys(rows[0]);
 return 'INSERT INTO '+table+' ('+columns.join(',')+') VALUES '+rows.map(row=>'('+columns.map(column=>literal(row[column])).join(',')+')').join(',')+';\n';
}
const normalizeSql=text=>String(text??'').replace(/--[^\n]*/g,'').replace(/\s+/g,' ').replace(/\s*([(),])\s*/g,'$1').trim().toLowerCase();
export const SCHEMA_TABLES=[...EXTRACT_TABLES.map(spec=>spec.name),...SINGLETON_TABLES,'canonical_revision'];
export const schemaObjectsSql="SELECT type,name,tbl_name,sql FROM sqlite_master WHERE tbl_name IN ("+SCHEMA_TABLES.map(name=>"'"+name+"'").join(',')+") AND name NOT LIKE 'sqlite_%' ORDER BY type,name";
// Numbered SQL that creates, alters or indexes the V1/O3 Person schema objects. A later unrelated file (Predictions
// shadow tables, a schema_contract version bump) is not a Person proof input and must not invalidate an accepted V1.
export function personRelevantSql(text){
 const stripped=String(text).replace(/--[^\n]*/g,'').replace(/\/\*[\s\S]*?\*\//g,'');
 for(const name of SCHEMA_TABLES){
  if(name==='schema_contract')continue;
  const id=name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  if(new RegExp(String.raw`\b(?:CREATE|ALTER|DROP)\s+(?:TEMP(?:ORARY)?\s+)?TABLE(?:\s+IF\s+(?:NOT\s+)?EXISTS)?\s+["']?${id}["']?\b`,'i').test(stripped))return true;
  if(new RegExp(String.raw`\bON\s+["']?${id}["']?\s*(?:\s|\()`,'i').test(stripped))return true;
 }
 return false;
}
export function personRelevantMigrationFiles({root=ROOT}={}){
 const directory=path.join(root,'migrations');
 const names=fs.readdirSync(directory).filter(name=>/^\d{4}_.+\.sql$/.test(name)).sort();
 return names.filter(name=>personRelevantSql(fs.readFileSync(path.join(directory,name),'utf8'))).map(name=>path.join('migrations',name));
}
// The live definitions of every relevant table, index and trigger against the replica's (built from the repository migrations): a different definition means the
// repository checkout is not the deployed schema, and the replica would not be a faithful reader of the live data.
export function compareSchema(live,replica){
 const keyOf=row=>row.type+':'+row.name;
 const liveMap=new Map(live.map(row=>[keyOf(row),normalizeSql(row.sql)])),replicaMap=new Map(replica.map(row=>[keyOf(row),normalizeSql(row.sql)]));
 const differing=[];
 for(const key of new Set([...liveMap.keys(),...replicaMap.keys()]))if(liveMap.get(key)!==replicaMap.get(key))differing.push(key);
 return {objects:liveMap.size,matching:liveMap.size-differing.filter(key=>liveMap.has(key)).length,differing:differing.sort()};
}
export async function createReplica(dir,{migrationsDir}={}){
 const file=path.join(dir,'replica.sqlite');
 if(fs.existsSync(file))throw stop('replica_exists');
 const db=d1Standin(file);
 const applied=await (migrationsDir?applyMigrations(db,migrationsDir):applyMigrations(db));
 const triggers=await rowsOf(db,"SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name");
 return {file,db,applied,triggers};
}
// Loads the extracted rows: triggers off (their guards belong to production writers), the singleton marker rows replaced by the live ones, triggers back on after the load.
export function replicaSink(replica){
 return {
  prepare(){sqliteScript(replica.file,replica.triggers.map(item=>'DROP TRIGGER IF EXISTS '+item.name+';').join('\n')+'\n'+SINGLETON_TABLES.map(name=>'DELETE FROM '+name+';').join('\n')+'\nDELETE FROM canonical_revision;');},
  // the captured fence rows themselves (kind, id, revision as read live; updated_at is the fence time): the replica reader and the S8 manifest see the REAL revisions
  revisions(fence){
   const rows=[];
   for(const kind of ['person','film'])for(const [id,revision] of Object.entries(fence.revisions[kind]))rows.push({kind,id,revision,updated_at:fence.at});
   for(let at=0;at<rows.length;at+=PAGE_SIZE)this.rows('canonical_revision',rows.slice(at,at+PAGE_SIZE));
   return rows.length;
  },
  rows(table,rows){sqliteScript(replica.file,'BEGIN;\n'+insertSql(table,rows)+'COMMIT;');},
  finish(){sqliteScript(replica.file,replica.triggers.map(item=>item.sql+';').join('\n'));},
 };
}

// ---- the replay of the real S7 over the replica ----
export const holdersOf=membership=>{
 const sizes=new Map();
 for(const personId of Object.values(membership))sizes.set(personId,(sizes.get(personId)??0)+1);
 return {all:[...sizes.keys()].sort(),sizes};
};
const claimKey=token=>{const at=token.indexOf(':');return {scheme:token.slice(0,at),value:token.slice(at+1)};};
export const KEY_PROBE_SCOPES=Object.freeze(['competing','claims']);
export function probeKeysOf({claims,competing,scope}){
 const tokens=new Set(competing.map(item=>item.key));
 if(scope==='claims')for(const token of Object.keys(claims))tokens.add(token);
 return [...tokens].sort().map(claimKey);
}
// One holder through the real S7: the person, every alias page the first page did not hold (raw continuation rows from readPersonAliases, merged), every
// filmography page. A list the reader cannot paginate (records, external ids, former ids over their caps) stays partial and is reported, never completed.
export async function replayHolder(env,personId,{sleep,retry=false}={}){
 const call=fn=>retry?retried(fn,{sleep}):fn();
 let read;
 try{read=await call(()=>readCanonicalPerson(env,personId));}
 catch(error){if(isOverloadError(error))throw error;return {unserved:{personId,code:error?.code??error?.message??'reader_error'}};}
 if(!read.found)return {unserved:{personId,code:'reader_holder_not_found'}};
 const aliases=[...read.aliases];
 const partial={...read.partial};
 let aliasPages=1;
 let cursor=read.aliasCursor;
 while(cursor){
  let page;
  try{page=await call(()=>readPersonAliases(env,{personId,limit:FILMOGRAPHY_MAX_LIMIT,cursor}));}
  catch(error){if(isOverloadError(error))throw error;return {unserved:{personId,code:error?.code??error?.message??'reader_error',during:'aliases'}};}
  aliasPages++;
  aliases.push(...page.aliases);
  if(!page.complete&&(!page.nextCursor||page.nextCursor===cursor))return {unserved:{personId,code:'alias_cursor_stalled'}};
  cursor=page.complete?null:page.nextCursor;
 }
 partial.aliases=false;
 const films=[];
 let fcursor=null,complete=false,pages=0;
 while(!complete){
  let page;
  try{page=await call(()=>readPersonFilmography(env,{personId,limit:FILMOGRAPHY_MAX_LIMIT,...(fcursor?{cursor:fcursor}:{})}));}
  catch(error){if(isOverloadError(error))throw error;return {unserved:{personId,code:error?.code??error?.message??'reader_error',filmId:error?.filmId,during:'filmography'}};}
  pages++;
  films.push(...page.films);
  complete=page.complete===true;
  if(!complete){
   if(!page.nextCursor||page.nextCursor===fcursor)return {unserved:{personId,code:'filmography_cursor_stalled'}};
   fcursor=page.nextCursor;
  }
 }
 return {aliasPages,filmographyPages:pages,snapshot:{personId:read.id,requestedId:read.requestedId,redirected:read.redirected,recordIds:read.records.map(item=>item.recordId),formerIds:read.formerIds,partial,aliases,filmography:films,filmographyComplete:true}};
}

// ---- the grounding witnesses (deterministic, from the extracted population) ----
export const WITNESS_CLASSES=Object.freeze(['singleton','merged','multi_page_filmography','multi_page_aliases','capped_collection','former_id','native_key','bridge_key','competing_key','unknown_key']);
export const DEFAULT_WITNESSES_PER_CLASS=3;
const rank=(id)=>sha256('v1-witness\n'+id);
const byRank=ids=>[...ids].sort((a,b)=>{const x=rank(a),y=rank(b);return x<y?-1:x>y?1:a<b?-1:a>b?1:0;});
// Candidates per class from the replica snapshot; the pick is the first `perClass` by a fixed hash order (multi-page shapes: the SMALLEST filmography/alias count
// that still needs a second page, so the witness exercises the cursor with the least work). A class with no candidate is reported as a missing shape.
export function selectWitnesses({membership,filmCounts,aliasCounts,capped,redirects,claims,competing,perClass=DEFAULT_WITNESSES_PER_CLASS}){
 const {all,sizes}=holdersOf(membership);
 const has=new Set([...filmCounts.keys()]);
 const classes={};
 classes.singleton=byRank(all.filter(id=>sizes.get(id)===1&&has.has(id)));
 classes.merged=byRank(all.filter(id=>sizes.get(id)>1&&has.has(id)));
 const smallestFirst=(ids,countOf,min)=>[...ids].filter(id=>countOf(id)>=min).sort((a,b)=>countOf(a)-countOf(b)||(rank(a)<rank(b)?-1:1));
 classes.multi_page_filmography=smallestFirst(all,id=>filmCounts.get(id)??0,3);
 classes.multi_page_aliases=smallestFirst(all,id=>aliasCounts.get(id)??0,PERSON_ALIAS_CAP+1);
 classes.capped_collection=byRank(capped);
 classes.former_id=byRank(redirects.map(row=>row.fromId));
 const keyTokens=Object.keys(claims);
 classes.native_key=byRank(keyTokens.filter(token=>/^(tmdb_person|letterboxd_person):/.test(token)));
 classes.bridge_key=byRank(keyTokens.filter(token=>/^(wikidata|imdb_nm):/.test(token)));
 classes.competing_key=byRank(competing.map(item=>item.key));
 const numeric=keyTokens.filter(token=>/^tmdb_person:[0-9]+$/.test(token)).map(token=>Number(token.slice(12)));
 classes.unknown_key=numeric.length?['tmdb_person:'+(Math.max(...numeric)+1)]:[];
 const selected=[],coverage={};
 for(const name of WITNESS_CLASSES){
  const picked=classes[name].slice(0,name==='unknown_key'?1:perClass);
  coverage[name]={candidates:classes[name].length,selected:picked.length};
  for(const id of picked)selected.push({class:name,id});
 }
 return {selected,coverage,missingShapes:WITNESS_CLASSES.filter(name=>coverage[name].candidates===0)};
}
// The exact calls of one witness; identical calls are made live and on the replica and their answers compared byte for byte (stable JSON).
const limitFor=count=>Math.max(1,Math.ceil(count/3)); // at most three pages of a multi-page witness
export function groundingCalls(witness,{films=0,aliases=0}={}){
 const calls=[];
 if(['singleton','merged','multi_page_filmography','multi_page_aliases','capped_collection','former_id'].includes(witness.class)){
  const personId=witness.id;
  calls.push({name:'readCanonicalPerson',args:{personId},run:env=>readCanonicalPerson(env,personId)});
  const filmLimit=witness.class==='multi_page_filmography'?limitFor(films):FILMOGRAPHY_MAX_LIMIT;
  calls.push({name:'readPersonFilmography',paged:true,args:{personId,limit:filmLimit},run:async(env,cursor)=>readPersonFilmography(env,{personId,limit:filmLimit,...(cursor?{cursor}:{})})});
  const aliasLimit=witness.class==='multi_page_aliases'?limitFor(aliases):FILMOGRAPHY_MAX_LIMIT;
  calls.push({name:'readPersonAliases',paged:true,args:{personId,limit:aliasLimit},run:async(env,cursor)=>readPersonAliases(env,{personId,limit:aliasLimit,...(cursor?{cursor}:{})})});
 }else{
  const key=claimKey(witness.id);
  calls.push({name:'resolvePersonByKey',args:{scheme:key.scheme,value:key.value},run:env=>resolvePersonByKey(env,key)});
 }
 return calls;
}
export const GROUND_PAGE_CAP=1000;
// ---- grounding diagnostics (AIR-763): WHY a grounding call failed, never the raw provider text ----
// A failure is classified from the error chain only: a safe reader code (film_person_unavailable, person_cursor_stale ...), the transport kind and HTTP status of the
// D1 adapter error, and a closed category derived from the message by pattern. The message itself (provider text) is never copied into the shared report.
// ALLOWLISTS: only a code the S7 reader/authority layer defines and a transport kind of the D1 adapter are ever published; anything else (a provider-controlled code, an
// opaque token, a message) maps to a closed category. tests/canonical-person-v1-parity.mjs pins KNOWN_READER_CODES to the failed('...') codes of the reader modules.
export const KNOWN_READER_CODES=Object.freeze(['canonical_person_schema','film_person_baseline_not_verified','film_person_bounded','film_person_fence','film_person_held','film_person_invalid','film_person_not_open','film_person_precondition','film_person_revision_conflict','film_person_transition','film_person_unavailable','person_cursor_invalid','person_cursor_stale','person_decision_consumed','person_filmography_noncanonical','person_key_claim_conflict','person_merge_id_reused','undo_not_exact','person_merge_unproven','person_native_key_fixed','person_read_invalid','person_redirect_unresolvable']);
export const KNOWN_TRANSPORT_KINDS=Object.freeze(['statement','request','network','authorization','write_uncertain','configuration']);
const KNOWN_CODE_SET=new Set(KNOWN_READER_CODES),KNOWN_KIND_SET=new Set(KNOWN_TRANSPORT_KINDS);
export const FAILURE_CATEGORIES=Object.freeze(['absent_table','absent_column','statement_limit','sql_syntax','timeout','transient','rejected_statement','reader_error','other']);
export function classifyFailure(error){
 const chain=[];
 for(let item=error,depth=0;item&&depth<5;item=item.cause,depth++)chain.push(item);
 const code=chain.map(item=>item?.code).find(value=>typeof value==='string'&&KNOWN_CODE_SET.has(value))??null;
 const status=chain.map(item=>item?.details?.status??item?.status).find(value=>Number.isInteger(value)&&value>=100&&value<=599)??null;
 const kind=chain.map(item=>item?.kind).find(value=>typeof value==='string'&&KNOWN_KIND_SET.has(value))??null;
 const text=chain.map(item=>String(item?.message??item)).join(' ');
 let category;
 if(/no such table/i.test(text))category='absent_table';
 else if(/no such column/i.test(text))category='absent_column';
 else if(/too many (sql )?variables|too many terms|statement too long|too large|string or blob too big/i.test(text))category='statement_limit';
 else if(/syntax error/i.test(text))category='sql_syntax';
 else if(/timeout|timed out|aborted/i.test(text))category='timeout';
 else if(chain.some(item=>item?.temporary===true)||status===429||(status!==null&&status>=500)||/overload|busy|temporar/i.test(text))category='transient';
 else if(status===400)category='rejected_statement';
 else if(code)category='reader_error';
 else category='other';
 return {category,code,status,kind};
}
const errorInfo=new WeakMap(); // answer record -> classification; kept out of the answer so equality is unchanged
const answerOf=async fn=>{try{return {ok:await fn()};}catch(error){if(error?.name==='OperatorStop'||error instanceof OperatorStop)throw error;const out={error:error?.code??error?.message??'error'};errorInfo.set(out,classifyFailure(error));return out;}};
// What a shared report may say of an error: the safe reader code when there is one, else the closed category. Never provider text.
const publicError=answer=>{const info=errorInfo.get(answer);return info?(info.code??info.category):'error';};
// The shape of one successful answer: scalar header fields (name and short value only when boolean), list lengths. No row values, ids or cursors.
const listKeys=answer=>Object.keys(answer??{}).filter(key=>Array.isArray(answer[key])).sort();
const headerKeys=answer=>Object.keys(answer??{}).filter(key=>!Array.isArray(answer[key])&&key!=='nextCursor').sort();
const shapeOf=answer=>({lists:Object.fromEntries(listKeys(answer).map(key=>[key,answer[key].length])),hasNextCursor:(answer?.nextCursor??null)!==null,header:headerKeys(answer).length});
const BOUND=20;
const countDiff=(left,right)=>{const l=left.map(stableJson),r=right.map(stableJson);const rs=new Set(r),ls=new Set(l);return {onlyLive:l.filter(item=>!rs.has(item)).length,onlyReplica:r.filter(item=>!ls.has(item)).length};};
// The kind of a disagreement, decided from the two sides, in a fixed order: an error on one side beats everything (an opaque digest mismatch used to hide it).
export function mismatchDiagnosis(live,replica){
 const side=r=>({state:r.errored?'error':r.stalled?'cursor_stalled':r.finished?'complete':'incomplete',pages:r.answers.length,
  errors:r.answers.map((item,page)=>item.error===undefined?null:{page,error:publicError(item),...(errorInfo.get(item)??{})}).filter(Boolean).slice(0,BOUND)});
 const sides={live:side(live),replica:side(replica)};
 if(live.errored&&replica.errored)return {kind:'error_both_sides',...sides};
 if(live.errored)return {kind:'error_live_only',...sides};
 if(replica.errored)return {kind:'error_replica_only',...sides};
 if(!live.observed||!replica.observed)return {kind:(live.stalled||replica.stalled)?'cursor_stalled':'incomplete_traversal',...sides};
 if(live.answers.length!==replica.answers.length)return {kind:'page_count',...sides};
 const pages=[];
 let kind=null;
 live.answers.forEach((item,page)=>{
  const a=item.ok,b=replica.answers[page].ok;
  const entry={page};
  const keysA=listKeys(a),keysB=listKeys(b);
  const header=[...new Set([...headerKeys(a),...headerKeys(b)])].filter(key=>stableJson(a?.[key]??null)!==stableJson(b?.[key]??null)).sort();
  if(header.length){entry.headerFields=header.slice(0,BOUND);}
  if(stableJson(keysA)!==stableJson(keysB))entry.listFields={live:keysA,replica:keysB};
  const lists={};
  for(const key of new Set([...keysA,...keysB])){
   const x=a?.[key]??[],y=b?.[key]??[];
   if(stableJson(x)===stableJson(y))continue;
   const diff=countDiff(x,y);
   const ids=list=>list.map(row=>stableJson(row?.filmId??row?.id??row));
   const sameMembers=x.length===y.length&&!diff.onlyLive&&!diff.onlyReplica;
   const sameIds=stableJson([...ids(x)].sort())===stableJson([...ids(y)].sort());
   lists[key]={live:x.length,replica:y.length,...diff,reason:sameMembers?'order':sameIds?'row_fields':x.length!==y.length?'row_count':'row_members'};
  }
  if(Object.keys(lists).length)entry.lists=lists;
  if(stableJson(a?.nextCursor??null)!==stableJson(b?.nextCursor??null))entry.cursor={live:a?.nextCursor==null?'absent':'present',replica:b?.nextCursor==null?'absent':'present'};
  if(Object.keys(entry).length>1){
   pages.push(entry);
   if(!kind)kind=entry.listFields?'shape':Object.keys(lists).length?Object.values(lists)[0].reason:entry.cursor&&!entry.headerFields?'cursor':'header';
  }
 });
 return {kind:kind??'digest_only',...sides,pages:pages.slice(0,BOUND)};
}
// Statement accounting of the live reader. The binding is wrapped (not the transport), so every figure here is a LOGICAL statement outcome at the binding (one per
// reader statement, after the adapter's own retries); physical HTTP attempts are not observable at this layer. Two separate things are kept:
//  - EXACT aggregates that never drop anything: the total, the count per outcome, and the count per (witness class, reader call, SQL-template fingerprint, outcome);
//  - bounded per-failure DETAIL correlated to the deterministic witness ordinal (the index in the selected witness list), the page of the traversal and the reader attempt
//    (a re-run after an explicit overload), with the fingerprint and the classified outcome. The expected absence of the optional portrait table (outcome
//    'error:absent_table…') is aggregated only; every other failure keeps its detail until the bound, after which only a disclosed overflow count grows.
// A fingerprint is the SHA-256 of the whitespace-normalized SQL TEMPLATE with variable-length placeholder lists collapsed (parameters are bound, no value is in it).
export const statementFingerprint=sql=>sha256(String(sql).replace(/\s+/g,' ').trim().replace(/(SELECT \? AS film_id)( UNION ALL SELECT \? AS film_id)+/g,'$1 [xN]').replace(/IN \((\?,)+\?\)/g,'IN (?[xN])')).slice(0,12);
export function createStatementTracker({detailCap=200}={}){
 const outcomes=new Map(),phases=new Map(),detail=[];
 let at={witness:null,class:'unknown',call:'unknown',page:0,attempt:0},total=0,dropped=0;
 const record=(sql,error)=>{
  const info=error?classifyFailure(error):null;
  const outcome=info?'error:'+info.category+(info.status!==null?':http'+info.status:''):'ok';
  const fingerprint=statementFingerprint(sql);
  total++;
  outcomes.set(outcome,(outcomes.get(outcome)??0)+1);
  const key=[at.class,at.call,fingerprint,outcome].join('|');
  const entry=phases.get(key);
  if(entry)entry.count++;
  else phases.set(key,{class:at.class,call:at.call,fingerprint,verb:/^\s*with\b/i.test(sql)?'with':/^\s*select\b/i.test(sql)?'select':'other',outcome,count:1});
  if(info&&info.category!=='absent_table'){
   if(detail.length<detailCap)detail.push({witness:at.witness,class:at.class,call:at.call,page:at.page,attempt:at.attempt,fingerprint,outcome});
   else dropped++;
  }
 };
 const wrap=db=>{
  const run=async(sql,fn)=>{try{const out=await fn();record(sql,null);return out;}catch(error){record(sql,error);throw error;}};
  const statement=(sql,stmt)=>({...stmt,all:(...args)=>run(sql,()=>stmt.all(...args)),first:(...args)=>run(sql,()=>stmt.first(...args))});
  return {...db,prepare:sql=>{const inner=db.prepare(sql);return {...statement(sql,inner),bind:(...params)=>statement(sql,inner.bind(...params))};}};
 };
 const byKey=(x,y)=>(x.class+'|'+x.call+'|'+x.fingerprint+'|'+x.outcome<y.class+'|'+y.call+'|'+y.fingerprint+'|'+y.outcome?-1:1);
 return {wrap,setPhase:value=>{at={witness:null,page:0,attempt:0,...value};},
  summary:()=>({scope:'logical statement outcomes at the binding; physical HTTP attempts and transport retries are not observable here',logicalStatements:total,
   byOutcome:Object.fromEntries([...outcomes.entries()].sort(([x],[y])=>(x<y?-1:1))),statements:[...phases.values()].sort(byKey),
   failureDetail:detail,failureDetailCap:detailCap,failureDetailDropped:dropped})};
}
// Runs one call (following nextCursor pages) on an env; errors are data, but a call only counts as OBSERVED when every page answered and the traversal ended
// (no nextCursor left). A page cap reached, an error, a stalled cursor are all `observed:false`.
export async function runCall(call,env,{sleep,retry}){
 const answers=[];
 let cursor=null,finished=false,stalled=false;
 for(let page=0;page<GROUND_PAGE_CAP;page++){
  const out=await answerOf(()=>retry?retried(()=>call.run(env,cursor),{sleep}):call.run(env,cursor));
  answers.push(out);
  if(out.error){finished=true;break;}
  const next=out.ok?.nextCursor??null;
  if(!call.paged||!next){finished=true;break;}
  if(next===cursor){stalled=true;break;}
  cursor=next;
 }
 return {answers,finished,stalled,errored:answers.some(item=>item.error),observed:finished&&!stalled&&!answers.some(item=>item.error)};
}
// The phase of a grounding call for the tracker: the witness ordinal, the page of the traversal (a new cursor starts a page) and the reader attempt (the same cursor again is a re-run).
export function phasedCall(tracker,call,ordinal,witnessClass){
 let page=-1,attempt=0,last=Symbol('start');
 return {...call,run:(env,cursor)=>{const key=cursor??null;if(key!==last){page++;attempt=0;last=key;}else attempt++;tracker.setPhase({witness:ordinal,class:witnessClass,call:call.name,page,attempt});return call.run(env,cursor);}};
}
// A grounding call passes only when BOTH readers returned the same complete, successful answers. Identical errors are not agreement (they are failures with
// their own reason), and a call whose traversal did not finish is `incomplete`. The evidence separates attempted from observed. Every failure carries a structured
// `diagnosis` (side-specific state, error classification, mismatch kind and bounded counts); the exact-equality verdict is unchanged.
export async function ground({live,replica,witnesses,counts,sleep=realSleep,progress=()=>{},tracker=createStatementTracker(),ordinalBase=0,prior=new Map(),pass=1,ledger=null}){
 const failures=[],records=[],superseded=[];
 const observed={attempted:0,observed:0,pages:0,byClass:{},observedByClass:{},readerRetries:0,retained:0};
 const countedSleep=async ms=>{observed.readerRetries++;if(ledger)ledger.readerRetries++;await sleep(ms);};
 const liveTracked=tracker.wrap(live);
 for(const [index,witness] of witnesses.entries()){
  const ordinal=ordinalBase+index;
  const info=counts.get(witness.id)??{};
  for(const call of groundingCalls(witness,info)){
   const argsDigest=sha256(stableJson(call.args??null));
   const key=witness.class+'|'+witness.id+'|'+call.name+'|'+argsDigest;
   // the local answer comes first: it is the contract of this call at the CURRENT replica. A previous successful live observation is retained only when the exact same call (witness, call,
   // arguments, every page and cursor of the traversal) gives the exact same complete answer locally now; anything else is observed live again. A failed observation is never retained.
   const r=await runCall(call,{DB:replica},{sleep,retry:false});
   const replicaDigest=sha256(stableJson(r.answers));
   const before=prior.get(key);
   observed.attempted++;observed.byClass[witness.class]=(observed.byClass[witness.class]??0)+1;
    if(before&&before.ok&&r.observed&&before.argsDigest===argsDigest&&before.replicaDigest===replicaDigest&&before.livePages===r.answers.length){
    observed.retained++;observed.observed++;observed.pages+=before.livePages;observed.observedByClass[witness.class]=(observed.observedByClass[witness.class]??0)+1;
    records.push({...before,retained:true});
    continue;
   }
   if(before&&!before.ok)superseded.push({class:witness.class,id:witness.id,call:call.name,argsDigest,reason:before.reason,pass:before.pass});
   const l=await runCall(phasedCall(tracker,call,ordinal,witness.class),{DB:liveTracked},{sleep:countedSleep,retry:true});
   observed.pages+=l.answers.length;
   const base={witness:ordinal,class:witness.class,id:witness.id,call:call.name,livePages:l.answers.length,replicaPages:r.answers.length};
   let failure=null;
   if(stableJson(l.answers)!==stableJson(r.answers))failure={...base,reason:'mismatch',liveDigest:sha256(stableJson(l.answers)),replicaDigest,diagnosis:mismatchDiagnosis(l,r)};
   else if(l.errored||r.errored)failure={...base,reason:'error',liveError:l.answers.find(item=>item.error)?publicError(l.answers.find(item=>item.error)):null,replicaError:r.answers.find(item=>item.error)?publicError(r.answers.find(item=>item.error)):null,diagnosis:mismatchDiagnosis(l,r)};
   else if(!l.observed||!r.observed)failure={...base,reason:l.stalled||r.stalled?'cursor_stalled':'incomplete_traversal',diagnosis:mismatchDiagnosis(l,r)};
   const identity={key,class:witness.class,id:witness.id,call:call.name,argsDigest,pass};
   if(failure){failures.push(failure);records.push({...identity,ok:false,reason:failure.reason,diagnosisKind:failure.diagnosis?.kind??null,replicaDigest,livePages:l.answers.length});}
   else{observed.observed++;observed.observedByClass[witness.class]=(observed.observedByClass[witness.class]??0)+1;records.push({...identity,ok:true,replicaDigest,livePages:l.answers.length});}
  }
  progress({witness:witness.class});
 }
 return {observed,failures,mismatches:failures.filter(item=>item.reason==='mismatch'),statements:tracker.summary(),records,superseded};
}

// ---- the O2 state (read only; never rewritten) ----
export function loadO2State(stateDir){
 const baselinePath=path.join(stateDir,'baseline.json'),factsPath=path.join(stateDir,'facts.json');
 if(!fs.existsSync(baselinePath)||!fs.existsSync(factsPath))throw stop('o2_state_missing');
 let baselineFile,factsText;
 try{baselineFile=JSON.parse(fs.readFileSync(baselinePath,'utf8'));factsText=fs.readFileSync(factsPath,'utf8');}
 catch{throw stop('o2_state_unreadable');}
 let facts;
 try{facts=JSON.parse(factsText);}catch{throw stop('o2_state_unreadable');}
 const plan=baselineFile?.plan;
 if(!plan||plan.version!==RECONCILIATION_VERSION||typeof plan.snapshot!=='string'||!plan.manifest||!Array.isArray(plan.units))throw stop('baseline_unreadable');
 if(baselineFile.diagnostics&&baselineFile.diagnostics.missingRecords>0)throw stop('baseline_before_seed',{missingRecords:baselineFile.diagnostics.missingRecords});
 for(const key of ['records','externalIds','aliases','credits'])if(!Array.isArray(facts?.[key]))throw stop('o2_state_unreadable');
 return {baselinePlan:plan,factsBefore:facts,baselineWatermark:baselineFile.watermark??null,baselineFileSha256:sha256(fs.readFileSync(baselinePath)),factsFileSha256:sha256(factsText)};
}

// ---- the evidence binding ----
export const evidenceSha256=evidence=>sha256(stableJson(evidence));
export function verifyEvidence(report){
 return Boolean(report?.evidence)&&report.evidenceSha256===evidenceSha256(report.evidence);
}
export function defaultGitProbe(){
 const git=args=>execFileSync('git',args,{cwd:ROOT,encoding:'utf8'}).trim();
 try{
  const tree=git(['rev-parse','HEAD^{tree}']);
  const dirty=git(['status','--porcelain','--untracked-files=no','--','scripts','src','migrations','tests']);
  return {tree,commit:git(['rev-parse','HEAD']),clean:dirty===''};
 }catch{return null;}
}

// ---- the legacy population from the replica ----
export async function readLegacyInput(replica,snap){
 const locals=await rowsOf(replica,"SELECT person_id,status,source,value,provenance_json FROM person_dimension WHERE dimension='localization' ORDER BY person_id");
 const conflicts=await rowsOf(replica,"SELECT entity_id,value,source,reason FROM localization_conflict WHERE entity_kind='person' ORDER BY entity_id,value");
 const byId=new Map(snap.tables.legacyIds.map(id=>[id,{id,original:null,aliases:[],localization:null,localizationConflicts:[],roleLinks:[]}]));
 for(const row of snap.tables.legacyAliases){
  const person=byId.get(row.person_id);
  if(!person||row.kind!=='name')continue;
  if(person.original===null)person.original=row.value;else person.aliases.push({kind:'name',value:row.value});
 }
 const seen=new Set();
 for(const row of locals){
  const person=byId.get(row.person_id);
  if(!person||seen.has(row.person_id))continue;
  seen.add(row.person_id);
  if((row.status==='reviewed'||row.status==='provisional')&&row.value){
   let provenance=null;try{provenance=row.provenance_json?JSON.parse(row.provenance_json):null;}catch{provenance=null;}
   person.localization={status:row.status,value:row.value,source:row.source??null,provenance};
  }
 }
 for(const row of conflicts)byId.get(row.entity_id)?.localizationConflicts.push({value:row.value,source:row.source??null,reason:row.reason});
 return {persons:[...byId.values()],credits:snap.tables.legacyCredits.map(row=>({filmId:row.film_id,personId:row.person_id,role:row.role})),films:snap.input.films,decisions:snap.input.decisions};
}

// ---- estimate ----
// Requests one live reader call costs, measured against the real reader by the offline test (a Person above the caps costs more pages, never more per page).
export const READER_REQUESTS=Object.freeze({person:16,filmographyPage:11,aliasPage:8,key:9});
export const pagesOf=rows=>Math.floor(rows/PAGE_SIZE)+1; // keyset paging stops on a short page, so an exact multiple costs one more (empty) read
export async function estimate(binding){
 const counts={};
 for(const spec of EXTRACT_TABLES)counts[spec.name]=await countOf(binding,'SELECT COUNT(*) AS n FROM '+spec.name+(spec.where?' WHERE '+spec.where:''));
 counts.canonical_revision_person=await countOf(binding,"SELECT COUNT(*) AS n FROM canonical_revision WHERE kind='person'");
 counts.canonical_revision_film=await countOf(binding,"SELECT COUNT(*) AS n FROM canonical_revision WHERE kind='film'");
 counts.holders=await countOf(binding,'SELECT COUNT(DISTINCT person_id) AS n FROM person_record');
 counts.multiRecordHolders=await countOf(binding,'SELECT COUNT(*) AS n FROM (SELECT person_id FROM person_record GROUP BY person_id HAVING COUNT(*)>1)');
 counts.maxCreditsPerHolder=await countOf(binding,'SELECT COALESCE(MAX(c),0) AS n FROM (SELECT COUNT(*) AS c FROM film_person_credit_record GROUP BY person_id)');
 counts.maxAliasesPerHolder=await countOf(binding,'SELECT COALESCE(MAX(c),0) AS n FROM (SELECT COUNT(*) AS c FROM person_record_alias a JOIN person_record r ON r.record_id=a.record_id GROUP BY r.person_id)');
 const capturePages=EXTRACT_TABLES.reduce((sum,spec)=>sum+pagesOf(counts[spec.name]),0);
 // one fence = the schema check (2 reads) + every marker table + the paged canonical_revision rows of both kinds
 const fenceReads=2+Object.keys(MARKER_SQL).length+EXTRACT_TABLES.length+pagesOf(counts.canonical_revision_person+counts.canonical_revision_film);
 const fences=3; // before the capture, after it, after the grounding
 const singletonReads=SINGLETON_TABLES.length;
 const schemaReads=1;
 // grounding: an upper bound, not an expected value. Holder witnesses (six classes) run readCanonicalPerson plus a filmography and an alias traversal; a holder
 // witness of a multi-page class is limited to three pages, any other holder to the page count its largest possible collection needs. Key witnesses (four classes, one unknown key) run one resolution each.
 const perClass=DEFAULT_WITNESSES_PER_CLASS;
 const holderClasses=6,keyClasses=3,unknownKeys=1;
 const filmPages=Math.max(3,Math.ceil(counts.maxCreditsPerHolder/FILMOGRAPHY_MAX_LIMIT)),aliasPages=Math.max(3,Math.ceil(counts.maxAliasesPerHolder/FILMOGRAPHY_MAX_LIMIT));
 const perHolderWitness=READER_REQUESTS.person+READER_REQUESTS.filmographyPage*filmPages+READER_REQUESTS.aliasPage*aliasPages;
 const holderWitnessesMax=holderClasses*perClass,keyWitnessesMax=keyClasses*perClass+unknownKeys;
 const groundingReadsMax=holderWitnessesMax*perHolderWitness+keyWitnessesMax*READER_REQUESTS.key;
 const retryFactor=1+READ_RETRY_DELAYS.length; // one request: the first attempt plus at most this many transport retries
 const captureReads=capturePages+singletonReads+schemaReads;
 const fenceReadsTotal=fenceReads*fences;
 const productionReadsTotal=captureReads+fenceReadsTotal+groundingReadsMax;
 return {
  counts,
  capture:{tables:EXTRACT_TABLES.length,keysetPages:capturePages,rowsExtracted:EXTRACT_TABLES.reduce((sum,spec)=>sum+counts[spec.name],0),schemaObjectsRead:schemaReads,singletonReads,readsTotal:captureReads},
  fence:{readsPerFence:fenceReads,fences,readsTotal:fenceReadsTotal,filmRecheck:{note:'only when a fence sees Film revisions that appeared or increased and nothing else moved: per recheck, '+FILM_PROJECTION.length+' live statements and '+FILM_PROJECTION.length+' replica statements per chunk of '+FILM_RECHECK_CHUNK+' moved Films, plus one more full fence read ('+fenceReads+' statements); not in the totals below, bounded by the moved set, not a cap',projectionStatementsPerChunk:FILM_PROJECTION.length,fenceRereadStatements:fenceReads}},
  grounding:{witnessesPerClassDefault:perClass,holderWitnessesMax,keyWitnessesMax,requestsPerHolderWitnessMax:perHolderWitness,filmographyPagesBound:filmPages,aliasPagesBound:aliasPages,readsMax:groundingReadsMax,note:'an upper bound (every witness class populated); the exact attempted/observed call counts are reported with the run'},
  productionReadsTotal,
  // LOGICAL reads are the statements the runner issues (what `productionReadsTotal` and the run's `production.logicalStatements` count). PHYSICAL requests add the
  // retries: every request may be retried by the transport layer (up to READ_RETRY_DELAYS.length times) and a grounding reader call that meets an explicit overload
  // is re-run by the runner (up to the same bound), whose requests may in turn be transport-retried: the nested worst case is retryFactor squared for grounding.
  // This is an arithmetic worst case, not an expectation and not a cap; no retry bound is added by it.
  physicalRequests:{
   logicalTotal:productionReadsTotal,
   transportRetriesPerRequestMax:READ_RETRY_DELAYS.length,
   readerRetriesPerCallMax:READ_RETRY_DELAYS.length,
   captureAndFenceWorstCase:(captureReads+fenceReadsTotal)*retryFactor,
   groundingNestedWorstCase:groundingReadsMax*retryFactor*retryFactor,
   worstCaseTotal:(captureReads+fenceReadsTotal)*retryFactor+groundingReadsMax*retryFactor*retryFactor,
   note:'worst case only (transport retries below the binding and reader-level retries above it, nested); the run reports the observed logical statements and reader-level retries',
  },
  paced:{minIntervalMs:PACING_MIN_INTERVAL_MS,minSecondsAtPacing:Math.ceil(productionReadsTotal*PACING_MIN_INTERVAL_MS/1000)},
  replay:{holders:counts.holders,note:'local sqlite replica, no production request; cost is local CPU and disk (the replica holds the extracted rows)'},
  filmographyCreditRows:counts.film_person_credit_record,
  pacingMinIntervalMs:PACING_MIN_INTERVAL_MS,
 };
}

// ---- status ----
export async function readStatus(binding){
 const schema=await readPersonSchema({DB:binding});
 const state={schemaVerdict:schema.verdict,...(schema.verdict==='ready'?{personAuthority:{mode:schema.mode,generation:schema.generation}}:{}),operatorSha256:operatorSha256()};
 if(schema.verdict!=='ready'){state.decision='schema_not_ready';return state;}
 state.legacyPersons=await countOf(binding,'SELECT COUNT(*) AS n FROM person');
 state.shadowRecords=await countOf(binding,'SELECT COUNT(*) AS n FROM person_record');
 state.missingRecords=await countOf(binding,'SELECT COUNT(*) AS n FROM person p WHERE NOT EXISTS (SELECT 1 FROM person_record r WHERE r.record_id=p.id)');
 state.merges=await countOf(binding,'SELECT COUNT(*) AS n FROM person_merge');
 state.decision=state.missingRecords>0?'seed_incomplete':'ready_for_estimate';
 return state;
}

// ---- verify ----
export async function verify(prod,{o2,workDir,keyProbes='claims',witnessesPerClass=DEFAULT_WITNESSES_PER_CLASS,keepReplica=false,retentionDir=null,pins={},now=()=>new Date().toISOString(),sleep=realSleep,progress=()=>{},migrationsDir,reconcileRules=RECONCILE_RULES,reconcileBudget=null}={}){
 if(!KEY_PROBE_SCOPES.includes(keyProbes)||!Number.isSafeInteger(witnessesPerClass)||witnessesPerClass<0)throw stop('scope_invalid');
 const live=counted(prod);
 const startedAt=now();
 fs.mkdirSync(workDir,{recursive:true,mode:0o700});
 if(fs.readdirSync(workDir).length)throw stop('work_dir_not_empty');
 let replica,retentionStage=null;
 // what a STOP keeps even without a full report: sanitized phase/interval/accounting evidence (no rows, no values)
 const trail={phase:'schema',intervals:{runStartedAt:startedAt},fences:{},reconcile:{}};
 // observed = what the fence read BEFORE it was judged, confirming = the fence read after a Film recheck, accepted = only after the judgement succeeded
 const observer=phase=>(kind,payload)=>{
  if(kind==='candidate')trail.fences['observed'+phase]=fenceSummary(payload);
  else if(kind==='confirming')trail.fences['confirming'+phase]=fenceSummary(payload);
  else if(kind==='recheck')trail['recheck'+phase]=payload;
 };
 try{
  // 1. the replica schema and its comparison with the live definitions (production is only read)
  replica=await createReplica(workDir,{migrationsDir});
  const liveSchema=await rowsOf(live.binding,schemaObjectsSql);
  const replicaSchema=await rowsOf(replica.db,schemaObjectsSql);
  const schemaComparison=compareSchema(liveSchema,replicaSchema);
  if(schemaComparison.differing.length)throw stop('schema_definition_mismatch',{differing:schemaComparison.differing.slice(0,50),objects:schemaComparison.objects});
  // 2. the capture, bracketed by the fence
  trail.phase='fence_before';
  const fence0=await readFence(live.binding,{now});
  trail.fences.before=fenceSummary(fence0);
  trail.phase='capture';
  const sink=replicaSink(replica);
  sink.prepare();
  const revisionRowsLoaded=sink.revisions(fence0);
  const manifest={};
  const captureStart=now();
  trail.intervals.captureStartedAt=captureStart;trail.manifest=manifest;
  for(const spec of EXTRACT_TABLES){manifest[spec.name]=await extractTable(live.binding,spec,rows=>sink.rows(spec.name,rows));progress({table:spec.name,rows:manifest[spec.name].rows});}
  const singletons={};
  for(const name of SINGLETON_TABLES){
   const rows=await rowsOf(live.binding,'SELECT * FROM '+name);
   singletons[name]={rows:rows.length,sha256:sha256(stableJson(rows))};
   if(rows.length)sink.rows(name,rows);
  }
  sink.finish();
  const captureEnd=now();
  trail.intervals.captureEndedAt=captureEnd;trail.phase='fence_after_capture';
  // Provisional cost policy, not a convergence proof: following movement may spend at most twice the statements of the capture plus the first grounding pass (the latter counted once it exists; before it the envelope is twice the capture).
  // Fence reads, closure refreshes, whole-table reads and grounding calls observed again are counted and the limit is enforced at the binding BEFORE each such statement, so none beyond it is sent; exhausting it is reported as its own
  // reason (`reconcile_budget_exhausted`), never as an integrity finding. The initial capture and the first grounding pass are accounted separately.
  const captureStatements=live.counts.statements,followBase=captureStatements;
  let firstGroundingStatements=0;
  const budget={spent:()=>live.counts.statements-followBase-firstGroundingStatements,get limit(){return reconcileBudget??2*(captureStatements+firstGroundingStatements);}};
  // The envelope is enforced at the binding before each following statement. The first grounding pass is not part of it (it is accounted separately: it defines the envelope), so the guard is off while it runs.
  let armed=true;
  live.counts.guard=()=>{if(armed&&budget.spent()+1>budget.limit)throw stop('reconcile_budget_exhausted',{statements:budget.spent(),limit:budget.limit,enforcedAt:'binding'});};
  const keepStop=async fn=>{try{return await fn();}catch(error){throw live.counts.guardStop??error;}};
  const settle=async(phase,reason,before)=>keepStop(async()=>{
   const rounds=trail.reconcile[phase]??=[];
   return reconcileReplica({live:live.binding,replica,before,after:await readFence(live.binding,{now}),reason,now,observe:observer(phase),rules:reconcileRules,rounds,budget});
  });
  const adjudged1=await settle('AfterCapture','snapshot_moved_during_capture',fence0);
  const fence1=adjudged1.fence;
  let reflected=fence1;
  const reconcileLog={afterCapture:adjudged1.rounds,afterGrounding:[]};
  trail.fences.afterCapture=fenceSummary(fence1);trail.phase='analysis';
  const captured=counted(replica.db);
  const derive=async()=>{
  // 3. the replica's own view of the captured facts: its revisions must be the captured fence rows (the reader and the S8 manifest see the REAL revisions,
  // never synthetic zeros) and every Person must have one; then everything the grounding needs is derived from these captured facts, BEFORE the live phase
  const snap=await readSnapshot(captured.binding,{now});
  if(snap.diagnostics.missingRecords>0)throw stop('seed_incomplete',{missingRecords:snap.diagnostics.missingRecords});
  const replicaPersonRevisions=Object.fromEntries(snap.revRows.map(row=>[row.id,row.revision]));
  if(stableJson(replicaPersonRevisions)!==stableJson(Object.fromEntries(Object.entries(reflected.revisions.person).sort(([x],[y])=>(x<y?-1:x>y?1:0)))))throw stop('replica_revisions_disagree');
  // SPARSE revision contract (the one the writers and O2 already use: canonical-mutations.js REVISION is COALESCE(revision,0), BUMP inserts 1, O2 buildInput and the
  // shadow reader map a missing row to 0). A Person without a physical row is revision 0, not an error; no row is ever created and nothing is backfilled. The raw fence
  // above keeps presence exactly (a missing row is not a physical zero), and buildInput's effective map uses 0 ONLY where the captured row is absent.
  const personsWithoutRow=(await rowsOf(captured.binding,"SELECT COUNT(*) AS n FROM person p WHERE NOT EXISTS (SELECT 1 FROM canonical_revision r WHERE r.kind='person' AND r.id=p.id)"))[0].n;
  // A typed legacy key a shadowed record lacks would make the plan and the writers judge different evidence: a real gap stops the run (as O2 does); the counts are reported either way.
  const typedLegacy={keysUnshadowed:snap.diagnostics.typedLegacyKeysUnshadowed,missingForShadowed:snap.diagnostics.typedLegacyMissingForShadowed,recordExternalIds:await countOf(captured.binding,'SELECT COUNT(*) AS n FROM person_record_external_id')};
  if(typedLegacy.missingForShadowed.keys>0)throw stop('typed_legacy_gap_for_shadowed',typedLegacy.missingForShadowed);
  // Monotonicity against the saved O2 baseline: a still-existing holder's previously known positive revision must not silently disappear or decrease. Holders that
  // retired since (merged away, split) legitimately leave the holder set and are only counted; no revision row is required for every record.
  const baselineRevisions=o2.baselinePlan.manifest?.revisions??o2.baselinePlan.revisions??{};
  const effective=snap.revisions;
  const regressed=[];let retiredBaselineHolders=0,baselinePositive=0;
  for(const [id,value] of Object.entries(baselineRevisions)){
   if(!(value>0))continue;
   baselinePositive++;
   if(!Object.hasOwn(effective,id)){retiredBaselineHolders++;continue;}
   if((effective[id]??0)<value)regressed.push({id,baseline:value,current:effective[id]??0});
  }
  if(regressed.length)throw stop('baseline_revision_regressed',{count:regressed.length,sample:regressed.slice(0,50)});
  const redirects=(await rowsOf(captured.binding,'SELECT from_id,to_person_id FROM person_redirect ORDER BY from_id')).map(row=>({fromId:row.from_id,toId:row.to_person_id}));
  const cohort=holdersOf(snap.membership);
  const competing=deriveClaims(snap.input,snap.membership).competing;
  const filmCounts=new Map(),aliasCounts=new Map(),capped=[];
  {
   const perHolder=new Map();
   for(const credit of snap.input.credits){const holder=snap.membership[credit.personId]??credit.personId;if(!perHolder.has(holder))perHolder.set(holder,new Set());perHolder.get(holder).add(credit.filmId);}
   for(const [holder,films] of perHolder)filmCounts.set(holder,films.size);
   for(const row of await rowsOf(captured.binding,'SELECT r.person_id AS person_id,COUNT(*) AS n FROM person_record_alias a JOIN person_record r ON r.record_id=a.record_id GROUP BY r.person_id'))aliasCounts.set(row.person_id,row.n);
   const keyCounts=new Map(await rowsOf(captured.binding,'SELECT r.person_id AS person_id,COUNT(*) AS n FROM person_record_external_id e JOIN person_record r ON r.record_id=e.record_id GROUP BY r.person_id').then(rows=>rows.map(row=>[row.person_id,row.n])));
   const formerCounts=new Map();
   for(const row of redirects)formerCounts.set(row.toId,(formerCounts.get(row.toId)??0)+1);
   for(const id of cohort.all)if(cohort.sizes.get(id)>PERSON_RECORD_CAP||(keyCounts.get(id)??0)>PERSON_KEY_CAP||(formerCounts.get(id)??0)>PERSON_REDIRECT_CAP||(aliasCounts.get(id)??0)>PERSON_ALIAS_CAP)capped.push(id);
  }
  const plan=selectWitnesses({membership:snap.membership,filmCounts,aliasCounts,capped,redirects,claims:snap.storedClaims,competing,perClass:witnessesPerClass});
  const countsOf=new Map();
  for(const id of cohort.all)countsOf.set(id,{films:filmCounts.get(id)??0,aliases:aliasCounts.get(id)??0});
  for(const row of redirects)countsOf.set(row.fromId,countsOf.get(row.toId)??{});
  return {snap,personsWithoutRow,typedLegacy,baselinePositive,retiredBaselineHolders,redirects,cohort,competing,plan,countsOf};
  };
  let {snap,personsWithoutRow,typedLegacy,baselinePositive,retiredBaselineHolders,redirects,cohort,competing,plan,countsOf}=await derive();
  // 4. live grounding, then the closing fence: the live interval holds no offline CPU work (the replay comes after)
  const groundingStart=now();
  trail.intervals.groundingStartedAt=groundingStart;trail.phase='grounding';
  // The live grounding, then the closing fence: what moved while the live reads ran is followed, not rejected. The replica is refreshed (closure of the moved entities, whole small tables),
  // everything derived from it is derived again, and every grounding call is judged against the refreshed replica: a call whose complete local answer is exactly what it was keeps its
  // successful live observation, any other call (and any call that failed) is observed live again. The loop ends when a refresh interval saw no change.
  const tracker=createStatementTracker();
  const emptyGrounding=()=>({observed:{attempted:0,observed:0,pages:0,byClass:{},observedByClass:{},readerRetries:0,retained:0},failures:[],mismatches:[],statements:{scope:'none',logicalStatements:0,byOutcome:{},statements:[],failureDetail:[],failureDetailCap:0,failureDetailDropped:0},records:[],superseded:[]});
  let priorCalls=new Map();
  const superseded=[],passes=[],ledger={readerRetries:0,attempted:0};
  const groundPlan=async()=>{
   const before=live.counts.statements;
   const out=witnessesPerClass>0?await keepStop(()=>ground({live:live.binding,replica:captured.binding,witnesses:plan.selected,counts:countsOf,sleep,progress,tracker,prior:priorCalls,pass:passes.length+1,ledger})):emptyGrounding();
   ledger.attempted+=out.observed.attempted-out.observed.retained;
   // a prior failed observation whose call is no longer in the cohort is still accounted (sanitized: identity, reason, pass), never silently dropped
   const nowKeys=new Set(out.records.map(record=>record.key));
   for(const [key,record] of priorCalls)if(!record.ok&&!nowKeys.has(key))superseded.push({class:record.class,id:record.id,call:record.call,argsDigest:record.argsDigest,reason:record.reason,pass:record.pass,leftCohort:true});
   priorCalls=new Map(out.records.map(record=>[record.key,record]));
   superseded.push(...out.superseded);
   passes.push({pass:passes.length+1,calls:out.observed.attempted,retained:out.observed.retained,liveStatements:live.counts.statements-before,failures:out.failures.length});
   return out;
  };
  armed=false;
  let grounded=await groundPlan();
  armed=true;
  firstGroundingStatements=passes[0].liveStatements;
  let adjudged2;
  for(;;){
   adjudged2=await settle('AfterGrounding','snapshot_moved_during_grounding',reflected);
   reflected=adjudged2.fence;
   reconcileLog.afterGrounding=trail.reconcile.AfterGrounding;
   if(!adjudged2.changed)break;
   ({snap,personsWithoutRow,typedLegacy,baselinePositive,retiredBaselineHolders,redirects,cohort,competing,plan,countsOf}=await derive());
   grounded=await groundPlan();
  }
  const fence2=adjudged2.fence;
  trail.fences.afterGrounding=fenceSummary(fence2);trail.phase='replay';
  const groundingEnd=now();
  // 5. the offline replay and comparison over the replica
  const legacyInput=await readLegacyInput(captured.binding,snap);
  const factsAfter=await readFacts(captured.binding);
  const digest={digest:await snapshotDigest(snap.input),membershipDigest:await membershipDigest(snap.input,snap.membership)};
  const env={DB:captured.binding};
  const persons=[],unserved=[];
  let aliasPages=0,filmographyPages=0;
  for(const [index,personId] of cohort.all.entries()){
   const out=await replayHolder(env,personId);
   if(out.unserved)unserved.push(out.unserved);else{persons.push(out.snapshot);aliasPages+=out.aliasPages;filmographyPages+=out.filmographyPages;}
   if((index+1)%2000===0)progress({replayed:index+1,of:cohort.all.length});
  }
  const probes=[];let skippedKeys=0;
  for(const key of probeKeysOf({claims:snap.storedClaims,competing,scope:keyProbes})){
   if(!validKey(key.scheme,key.value)){skippedKeys++;continue;}
   probes.push(await resolvePersonByKey(env,key));
  }
  const report=await compareParity({input:snap.input,membership:snap.membership,storedClaims:snap.storedClaims,legacyInput,facts:{before:o2.factsBefore,after:factsAfter},redirects,reader:{persons,keys:probes},snapshot:digest,baseline:o2.baselinePlan,revisions:snap.revisions});
  const holderRevisions=snap.revisions;
  const moved=report.manifest?.movedPersons??null;
  // 5. the report
  // the final V1 eligibility is decided HERE, before the evidence is built, so it is inside the hashed evidence (a flipped outer verdict then disagrees with it)
  const groundingComplete=witnessesPerClass>0&&grounded.observed.attempted>0&&grounded.observed.observed===grounded.observed.attempted&&grounded.failures.length===0;
  const okFinal=report.ok&&grounded.failures.length===0;
  const passedFinal=report.passed&&unserved.length===0&&groundingComplete;
  // a reusable Film proof exists only for a PASSING V1; a diagnostic or failed run carries none (a freshness result must never stand in for V1 acceptance)
  const filmProof=passedFinal?await buildFilmProof({replica:replica.db,fence:fence2}):null;
  const limitations={partialRecords:persons.filter(item=>item.partial.records).length,partialExternalIds:persons.filter(item=>item.partial.externalIds).length,partialFormerIds:persons.filter(item=>item.partial.formerIds).length,unserved:unserved.length,keysSkippedInvalid:skippedKeys};
  // TERMINAL evidence: the replica is not the initial capture any more once it followed movement, so its per-table rows and digests are recomputed from the replica as it stands for the replay
  const terminal={};
  for(const spec of EXTRACT_TABLES)terminal[spec.name]=await extractTable(replica.db,spec,()=>{});
  // PASS-only retention: staged only when every existing eligibility check passed; `retention` inside the evidence binds the manifest BODY digest (the envelope is written after the report is persisted)
  let retention=retentionDir?{requested:true,status:'not_published',reason:'not_passed'}:null;
  if(retentionDir&&passedFinal&&okFinal){
   retentionStage=await stageRetention({dir:retentionDir,replica,fence:fence2,pins,o2,groundedRecordsSha256:sha256(stableJson(grounded.records)),schemaDigest:schemaObjectsDigest(await rowsOf(replica.db,schemaObjectsSql)),migrations:await migrationsIdentity(migrationsDir)});
   retention={requested:true,status:'staged',contract:RETAINED_CONTRACT,manifestBodySha256:retentionStage.bodySha256,fileSha256:retentionStage.body.file.sha256,bytes:retentionStage.body.file.bytes};
  }
  const evidence={
   reportVersion:REPORT_VERSION,harnessVersion:PARITY_VERSION,
   ...(retention?{retention}:{}),
   pins:{operatorSha256:operatorSha256(),tree:pins.tree??null,commit:pins.commit??null,migrationsIdentity:await migrationsIdentity(migrationsDir),schemaVersion:replica.applied.version},
   o2:{baselineSnapshot:o2.baselinePlan.snapshot,baselineFileSha256:o2.baselineFileSha256,factsFileSha256:o2.factsFileSha256},
   schema:schemaComparison,
   captureManifest:manifest,tables:terminal,singletons,
   snapshot:digest,
   fences:{before:fenceSummary(fence0),afterCapture:fenceSummary(fence1),afterGrounding:fenceSummary(fence2),reconcile:{contract:'baseline + causal delta: bulk capture, then only the closure of entities whose revision moved is re-read; row counts of the refreshed replica must equal the converged fence; markers/schema movement and unexplained counts stop',rules:reconcileRules,afterCapture:reconcileLog.afterCapture,afterGrounding:trail.reconcile.AfterGrounding??[],groundingPasses:passes,regroundingPasses:passes.length-1,statementsFollowing:budget.spent(),statementBudget:budget.limit,supersededFailures:superseded}},
   intervals:{runStartedAt:startedAt,captureStartedAt:captureStart,captureEndedAt:captureEnd,groundingStartedAt:groundingStart,groundingEndedAt:groundingEnd},
   witnesses:{perClass:witnessesPerClass,coverage:plan.coverage,missingShapes:plan.missingShapes},
   revisions:{contract:'sparse: a missing row is revision 0 (writers REVISION COALESCE, BUMP inserts 1); raw fence compares presence exactly',loadedAtCapture:revisionRowsLoaded,capturePersonRows:fence0.personRows,captureFilmRows:fence0.filmRows,personRows:fence2.personRows,filmRows:fence2.filmRows,personsWithoutRow,holdersWithoutRow:Object.keys(holderRevisions).filter(id=>!Object.hasOwn(fence2.revisions.person,id)).length,holdersCompared:Object.keys(holderRevisions).length,baselinePositive,baselineRetiredHolders:retiredBaselineHolders,
    baselineManifest:{movedPersons:moved?moved.length:null,unchangedHolders:moved?Object.keys(holderRevisions).filter(id=>!moved.includes(id)).length:null,movedPersonsDigest:moved?sha256(stableJson(moved)):null}},
   grounding:{finalCalls:grounded.observed.attempted,retainedCalls:grounded.observed.retained,attempted:grounded.observed.attempted,observed:grounded.observed.observed,failures:grounded.failures.length,readerRetries:grounded.observed.readerRetries,cumulative:{livePassesRun:passes.length,liveCallsAttempted:ledger.attempted,readerRetries:ledger.readerRetries,note:'actual live work over every grounding pass (the tracker spans all passes); finalCalls/observed above are terminal required-call coverage'},records:{count:grounded.records.length,sha256:sha256(stableJson(grounded.records)),items:grounded.records.map(({key,class:c,id,call,argsDigest,ok,pass,retained,replicaDigest,livePages,reason})=>({key,class:c,id,call,argsDigest,ok,pass,retained:retained===true,replicaDigest,livePages,reason:reason??null}))},failureKinds:grounded.failures.reduce((acc,item)=>{const kind=item.diagnosis?.kind??item.reason;acc[kind]=(acc[kind]??0)+1;return acc;},{}),liveStatements:grounded.statements},
   typedLegacy,
   eligibility:{v1Passed:passedFinal,ok:okFinal,parityPassed:report.passed,readerUnserved:unserved.length,groundingComplete,witnessesPerClass,keyProbes},
   filmProof:filmProof?proofSummary(filmProof):null,
  };
  const result={
   operation:'verify',writes:false,writeState:'none',operatorSha256:operatorSha256(),harnessVersion:PARITY_VERSION,reportVersion:REPORT_VERSION,
   ok:okFinal,
   passed:passedFinal,
   replay:{source:'offline_replay',holders:cohort.all.length,aliasPages,filmographyPages,keyProbes:probes.length,keyProbeScope:keyProbes,statements:captured.counts.statements,rowsRead:captured.counts.rows,note:'the real S7 reader over a local replica of the extracted rows; every holder and every probed key'},
   liveObservation:{source:'live_observation',scope:'contract witnesses only, not a census',witnessHolders:plan.selected.filter(item=>!/_key$/.test(item.class)).length,witnessKeys:plan.selected.filter(item=>/_key$/.test(item.class)).length,attempted:grounded.observed.attempted,observed:grounded.observed.observed,pages:grounded.observed.pages,byClass:grounded.observed.byClass,observedByClass:grounded.observed.observedByClass,failures:grounded.failures,mismatches:grounded.mismatches,missingShapes:plan.missingShapes,complete:groundingComplete},
   production:{logicalStatements:live.counts.statements,statements:live.counts.statements,rowsRead:live.counts.rows,writes:0,readerRetries:ledger.readerRetries,physicalRequests:'not observable at the binding: transport retries (up to '+READ_RETRY_DELAYS.length+' per request) happen below it; run with a request-counting fetch wrapper to measure physical requests'},
   consistency:{guarantee:'baseline + causal delta: the replica was captured in bulk against a baseline fence and then followed every movement the existing revision fences named (the dependency closure of each moved Person/Film re-read from live, small bump-less tables re-read whole), until a refresh interval saw no covered movement; its per-table row counts equal the live counts of the converged fence; authority/owner markers and schema were equal throughout; each retained live grounding observation was kept only because the exact complete local answer of its call is unchanged at the terminal replica. The converged state is a boundary after the last refresh reads and before the confirming fence scan, not a global snapshot',captureInterval:[captureStart,captureEnd],groundingInterval:[groundingStart,groundingEnd],o3Rechecks:'the three fence summaries, the terminal per-table digests and the snapshot/membership digests in evidence; how O3 consumes the terminal state after ongoing changes is the decision recorded in the AIR-763 evidence (not implemented here)'},
   replica:{file:keepReplica?replica.file:null,kept:keepReplica,deleted:!keepReplica,migrationsApplied:replica.applied.files},
   typedLegacy,limitations,readerUnserved:unserved,
   baseline:{manifest:report.manifest,watermark:o2.baselineWatermark},
   snapshot:report.snapshot,diagnostics:snap.diagnostics,
   summary:report.summary,groups:report.groups,credits:report.credits,claims:report.claims,facts:report.facts,validation:report.validation,reader:report.reader,candidates:report.candidates,issues:report.issues,ownerSamePending:report.ownerSamePending,findings:report.findings,
   evidence,evidenceSha256:evidenceSha256(evidence),
   ...(filmProof?{filmProof}:{}),
  };
  // not enumerable: never part of the report bytes; the caller publishes it after the report is persisted, or discards it
  if(retentionStage)Object.defineProperty(result,'retentionStage',{value:retentionStage,enumerable:false});
  return result;
 }catch(error){
  discardRetention(retentionStage);
  // the sanitized STOP evidence: where it stopped, the intervals, the fences read so far, the per-table manifest, the logical statements and rows read, and that the work files are removed
  if(error&&typeof error==='object'&&error.name==='OperatorStop')error.stopEvidence={
   operation:'verify',outcome:'stopped',reason:error.reason,phase:trail.phase,runStartedAt:startedAt,stoppedAt:now(),intervals:trail.intervals,fences:trail.fences,
   reconcile:trail.reconcile??null,tables:trail.manifest??null,
   o2:{baselineSnapshot:o2.baselinePlan.snapshot,baselineFileSha256:o2.baselineFileSha256,factsFileSha256:o2.factsFileSha256,note:'only read'},
   pins:{operatorSha256:operatorSha256(),tree:pins.tree??null,commit:pins.commit??null},
   production:{logicalStatements:live.counts.statements,rowsRead:live.counts.rows,writes:0},replica:{kept:keepReplica,deletedAfterStop:!keepReplica},
  };
  throw error;
 }finally{
  if(!keepReplica)fs.rmSync(workDir,{recursive:true,force:true});
 }
}

export async function execute(command,{binding,params={},now=()=>new Date().toISOString(),sleep=realSleep,progress,gitProbe=defaultGitProbe,migrationsDir,physical=null,limits,maxLogical}={}){
 if(command==='status')return {operation:'status',writes:false,writeState:'none',...await readStatus(binding)};
 if(command==='estimate')return {operation:'estimate',writes:false,writeState:'none',operatorSha256:operatorSha256(),...await estimate(binding)};
 if(command==='verify'){
  if(params.operatorSha256!==operatorSha256())throw stop('operator_sha256_mismatch');
  const probe=gitProbe();
  if(!probe||probe.tree!==params.tree)throw stop('tree_mismatch',{expected:params.tree,actual:probe?.tree??null});
  if(!probe.clean)throw stop('worktree_not_clean');
  if(params.retentionDir)enforceRetentionBoundary({retentionDir:params.retentionDir,workDir:params.workDir,stateDir:params.stateDir,reportFile:params.reportFile});
  const o2=loadO2State(params.stateDir);
  return verify(binding,{o2,workDir:params.workDir,keyProbes:params.keyProbes,witnessesPerClass:params.witnessesPerClass,keepReplica:params.keepReplica,retentionDir:params.retentionDir??null,pins:{tree:probe.tree,commit:probe.commit},now,sleep,progress,migrationsDir,reconcileBudget:params.reconcileBudget??null});
 }
 if(command==='diagnose'){
  if(params.operatorSha256!==operatorSha256())throw stop('operator_sha256_mismatch');
  const probe=gitProbe();
  if(!probe||probe.tree!==params.tree)throw stop('tree_mismatch',{expected:params.tree,actual:probe?.tree??null});
  if(!probe.clean)throw stop('worktree_not_clean');
  return diagnoseFilmography(binding,{personId:params.personId,workDir:params.workDir,capsuleFile:params.capsuleFile??null,pins:{tree:probe.tree,commit:probe.commit},now,sleep,migrationsDir,physical,...(limits?{limits}:{}),...(maxLogical!==undefined?{maxLogical}:{})});
 }
 throw stop('unknown_command');
}

// ---- the narrowly scoped filmography diagnostic (AIR-763): ONE reader call, ONE Person, decided against an independent projection ----
// Purpose: after a grounding failure of readPersonFilmography whose cause the report could not show, decide what a re-observation of that single call would show. It reads
// ONLY the consumed scope of one Person: the redirect chain (the reader's own rule, no cycle, no truncation), the member records, every credit row of the target
// (film_person_credit_record, the only table the reader's Film statements read) and the film_redirect rows of the credited Films. A private local replica holds exactly those rows.
// The IDENTICAL grounding call (same reader, limit and cursor traversal as the failing witness) runs on the live binding and on the replica, and both are compared with a
// projection computed straight from the captured rows. The consumed projection is READ TWICE (before and after the live call) and compared table by table, and a scoped
// revision/marker/count fence is read before, after the first projection and after the live call: a covered change, even one without a revision bump, is a STOP, never a
// misdiagnosed reader disagreement. It is read-only on production (the same strict transport as --verify), writes nothing and decides nothing about history: a call that no
// longer reproduces is 'non_reproduction', never a historical cause.
export const DIAGNOSTIC_ID='v1-filmography-diagnostic-2';
export const DIAGNOSTIC_VERDICTS=Object.freeze(['non_reproduction','live_transport_error','live_reader_error','replica_error','reader_error_both_sides','errors_differ','expected_error_reproduced','expected_error_not_reproduced','inconclusive_traversal','projection_disagreement','capture_or_replica_discrepancy','live_reader_mismatch','three_way_disagreement']);
const SCOPE_CHUNK=500;
export const SCOPE_LIMITS=Object.freeze({creditRecords:20000,films:10000});
const chunksOf=count=>Math.ceil(count/SCOPE_CHUNK);
const SCHEMA_READS=2,AUTHORITY_READS=2,GATE_READS=SCHEMA_READS+AUTHORITY_READS,MARKER_READS=Object.keys(MARKER_SQL).length; // AUTHORITY_READS is bound marker + schema_contract (AIR-903); sqlite_master inventory is only on no-such-table
const MAX_HOPS=9; // resolvePersonId reads at most maxDepth(8)+1 redirect rows
// The exact LOGICAL statement count of each phase as a function of the scope shape, and the bounds derived from it. These are ENFORCED before a request is sent (see
// budgetedBinding and physicalGuard), not only reported. tests/canonical-person-v1-parity.mjs measures a real run equal to the formula.
export function diagnosticEnvelope({hops,records,creditRecords,films,fencePersons,pageFilms}){
 const projection=(hops+1)+pagesOf(records)+pagesOf(creditRecords)+chunksOf(films);
 const fence=SCHEMA_READS+MARKER_READS+chunksOf(fencePersons)+chunksOf(films)+2;
 const phases={
  discovery:1,
  fenceBefore:SCHEMA_READS+MARKER_READS+1,
  projectionFirst:projection+2+SINGLETON_TABLES.length,
  fenceAfterProjection:fence,
  live:pageFilms.reduce((sum,count)=>sum+GATE_READS+(hops+1)+1+ROLES.length+(count>0?2:0),0),
  projectionSecond:projection,
  fenceAfterLive:fence,
 };
 const logical=Object.values(phases).reduce((a,b)=>a+b,0);
 const retries=READ_RETRY_DELAYS.length;
 const fixed=logical-phases.live;
 return {phases,logicalStatements:logical,
  // transport retries happen below the binding (up to 'retries' per request); the live reader is re-run on an explicit overload (up to 'retries'), whose requests may in turn be retried
  logicalWorstCase:fixed+phases.live*(1+retries),
  physicalWorstCase:fixed*(1+retries)+phases.live*(1+retries)*(1+retries),
  pacingFloorMs:logical*PACING_MIN_INTERVAL_MS};
}
const upperPageFilms=(films,limit)=>Array.from({length:Math.floor(films/limit)+1},()=>limit);
// The statement guard: a LOGICAL statement over the bound is refused BEFORE it is sent (never "after the fact"). Counting is at issue, like counted().
export function budgetedBinding(binding,state){
 const admit=()=>{if(state.count+1>state.bound)throw stop('diagnostic_budget_exceeded',{statements:state.count,bound:state.bound});state.count++;};
 return {...binding,prepare:sql=>{const inner=binding.prepare(sql);const wrap=stmt=>({...stmt,all:(...a)=>{admit();return stmt.all(...a);},first:(...a)=>{admit();return stmt.first(...a);}});return {...wrap(inner),bind:(...p)=>wrap(inner.bind(...p))};}};
}
// The PHYSICAL guard sits under the pacing/retry layer, so every network attempt (including the describe GET, the schema/scope discovery and every transport retry) is counted
// and one over the reserved bound is refused before it is sent. Retries are reported separately from logical statements.
export function createPhysicalGuard({limit=Infinity}={}){
 const state={requests:0,limit,baseline:null};
 return {state,
  reserve(extra){if(state.baseline===null)state.baseline=state.requests;state.limit=state.baseline+extra;},
  wrap:fetchImpl=>async(url,init)=>{if(state.requests+1>state.limit)throw stop('diagnostic_physical_budget_exceeded',{requests:state.requests,limit:state.limit});state.requests++;return fetchImpl(url,init);}};
}
async function scopedPages(binding,table,pk,where,params,{maxPages,onPage}){
 const tuple='('+pk.join(',')+')',marks='('+pk.map(()=>'?').join(',')+')';
 let cursor=null,pages=0;const rows=[];
 for(;;){
  if(pages>=maxPages)throw stop('snapshot_moved_during_diagnostic',{phase:'projection',table,reason:'more_pages_than_counted'});
  const page=await rowsOf(binding,'SELECT * FROM '+table+' WHERE '+where+(cursor?' AND '+tuple+'>'+marks:'')+' ORDER BY '+pk.join(',')+' LIMIT '+PAGE_SIZE,[...params,...(cursor??[])]);
  pages++;
  for(const row of page)rows.push(row);
  if(onPage&&page.length)await onPage(page);
  if(page.length<PAGE_SIZE)break;
  const last=page[page.length-1];
  const next=pk.map(column=>last[column]);
  if(next.some(value=>value==null)||(cursor&&stableJson(next)===stableJson(cursor)))throw stop('unknown_state');
  cursor=next;
 }
 return rows;
}
const digestOfRows=rows=>sha256(stableJson(rows));
// The consumed projection of one Person, read in the reader's own terms. 'counts' (first pass only) bound the paging BEFORE any page is read.
async function readProjection(binding,personId,{first,limits,onRows,state,beforePages}){
 const chain=[],seen=new Set();
 let current=personId,resolved=false;
 for(let depth=0;depth<MAX_HOPS;depth++){
  if(seen.has(current))throw stop('person_redirect_unresolvable',{reason:'cycle'});
  seen.add(current);
  const rows=await rowsOf(binding,'SELECT * FROM person_redirect WHERE from_id=?',[current]);
  if(!rows.length){resolved=true;break;}
  chain.push(rows[0]);current=rows[0].to_person_id;
 }
 if(!resolved)throw stop('person_redirect_unresolvable',{reason:'truncated'});
 const target=current;
 let counts=null;
 if(first){
  const count=async sql=>{const rows=await rowsOf(binding,sql,[target]);const n=rows[0]?.n;if(rows.length!==1||!Number.isSafeInteger(n)||n<0)throw stop('unknown_state');return n;};
  counts={records:await count('SELECT COUNT(*) AS n FROM person_record WHERE person_id=?'),creditRecords:await count('SELECT COUNT(*) AS n FROM film_person_credit_record WHERE person_id=?')};
  if(counts.creditRecords>limits.creditRecords)throw stop('diagnostic_scope_too_large',{creditRecords:counts.creditRecords,limit:limits.creditRecords});
  beforePages({hops:chain.length,counts});
 }
 const pagesFor=n=>pagesOf(n)+1; // one page of slack: a grown table is refused rather than read without bound
 const members=await scopedPages(binding,'person_record',['record_id'],'person_id=?',[target],{maxPages:first?pagesFor(counts.records):Infinity,onPage:rows=>onRows?.('person_record',rows)});
 const creditRecords=await scopedPages(binding,'film_person_credit_record',['film_id','record_id','role','source','source_ordinal'],'person_id=?',[target],{maxPages:first?pagesFor(counts.creditRecords):Infinity,onPage:rows=>onRows?.('film_person_credit_record',rows)});
 const filmIds=[...new Set(creditRecords.map(row=>row.film_id))].sort();
 if(filmIds.length>limits.films)throw stop('diagnostic_scope_too_large',{films:filmIds.length,limit:limits.films});
 const filmRedirects=[];
 for(let at=0;at<filmIds.length;at+=SCOPE_CHUNK){
  const part=filmIds.slice(at,at+SCOPE_CHUNK);
  for(const row of await rowsOf(binding,'SELECT * FROM film_redirect WHERE from_id IN ('+part.map(()=>'?').join(',')+') ORDER BY from_id',part))filmRedirects.push(row);
 }
 if(onRows){if(chain.length)onRows('person_redirect',chain);if(filmRedirects.length)onRows('film_redirect',filmRedirects);}
 const persons=[...new Set([personId,...chain.map(row=>row.to_person_id),target,...members.map(row=>row.record_id)])].sort();
 return {chain,target,members,creditRecords,filmIds,filmRedirects,persons,counts,digests:{chain:digestOfRows(chain),members:digestOfRows(members),creditRecords:digestOfRows(creditRecords),filmRedirects:digestOfRows(filmRedirects)}};
}
async function readScopedFence(binding,{persons,films,target,now}){
 const schema=await readPersonSchema({DB:binding});
 if(schema.verdict!=='ready')throw stop('schema_not_ready',{verdict:schema.verdict});
 const {markers,markersDigest}=await loadMarkers(binding);
 const revisions={person:{},film:{}};
 const read=async(kind,ids)=>{
  for(let at=0;at<ids.length;at+=SCOPE_CHUNK){
   const part=ids.slice(at,at+SCOPE_CHUNK);
   for(const row of await rowsOf(binding,'SELECT kind,id,revision FROM canonical_revision WHERE kind=? AND id IN ('+part.map(()=>'?').join(',')+') ORDER BY id',[kind,...part]))revisions[kind][row.id]=row.revision;
  }
 };
 await read('person',persons);
 await read('film',films);
 let counts=null;
 if(target!==null){
  const count=async sql=>{const rows=await rowsOf(binding,sql,[target]);const n=rows[0]?.n;if(rows.length!==1||!Number.isSafeInteger(n)||n<0)throw stop('unknown_state');return n;};
  counts={records:await count('SELECT COUNT(*) AS n FROM person_record WHERE person_id=?'),creditRecords:await count('SELECT COUNT(*) AS n FROM film_person_credit_record WHERE person_id=?')};
 }
 const digestOf=map=>sha256(stableJson(Object.entries(map).sort(([a],[b])=>(a<b?-1:a>b?1:0))));
 return {at:now(),markers,markersDigest,counts,revisions,personDigest:digestOf(revisions.person),filmDigest:digestOf(revisions.film),personRows:Object.keys(revisions.person).length,filmRows:Object.keys(revisions.film).length};
}
const scopedSummary=fence=>({at:fence.at,markersDigest:fence.markersDigest,personRows:fence.personRows,personDigest:fence.personDigest,filmRows:fence.filmRows,filmDigest:fence.filmDigest,counts:fence.counts});
// what each side says about the Films, flattened over every page (null when the traversal did not complete without error)
const filmsOf=run=>run.errored?null:run.answers.flatMap(item=>(item.ok?.films??[]).map(film=>({filmId:film.filmId,roles:film.roles})));
// The independent projection: straight from the captured credit rows (film_person_credit_record of the target Person), never through the reader. Films ascending, every role in
// ROLES order; a credited Film that is retired (has a film_redirect row) makes the reader's documented fail-closed error the expectation.
export function expectedFilmography({creditRecords,redirectedFilms}){
 const roles=new Map();
 for(const row of creditRecords){if(!roles.has(row.film_id))roles.set(row.film_id,new Set());roles.get(row.film_id).add(row.role);}
 const films=[...roles.keys()].sort((a,b)=>(a<b?-1:a>b?1:0)).map(filmId=>({filmId,roles:ROLES.filter(role=>roles.get(filmId).has(role))}));
 return {films,expectError:films.some(film=>redirectedFilms.has(film.filmId))?'person_filmography_noncanonical':null};
}
const diffFilms=(left,right)=>{
 const l=new Map(left.map(film=>[film.filmId,stableJson(film.roles)])),r=new Map(right.map(film=>[film.filmId,stableJson(film.roles)]));
 return {live:left.length,other:right.length,onlyFirst:[...l.keys()].filter(id=>!r.has(id)).length,onlySecond:[...r.keys()].filter(id=>!l.has(id)).length,rolesDiffer:[...l.keys()].filter(id=>r.has(id)&&l.get(id)!==r.get(id)).length,orderDiffers:stableJson(left.map(f=>f.filmId))!==stableJson(right.map(f=>f.filmId))&&!left.some(f=>!r.has(f.filmId))&&left.length===right.length};
};
const transportCause=info=>info!==null&&(info.kind!==null||info.status!==null||['timeout','transient','statement_limit','rejected_statement'].includes(info.category));
// The verdict, from the two runs and the independent expectation. Exact equality; nothing here turns a difference into agreement, an incomplete traversal into a comparison,
// or a wrapped transport failure into a reader error. The side diagnostics are kept in the result.
export function diagnoseVerdict({live,replica,expected}){
 const errOf=run=>{const answer=run.answers.find(item=>item.error!==undefined);return answer?{public:publicError(answer),info:errorInfo.get(answer)??null}:null;};
 const le=errOf(live),re=errOf(replica);
 const stateOf=run=>run.errored?'error':run.stalled?'cursor_stalled':run.finished?'complete':'incomplete';
 const sides={live:{state:stateOf(live),pages:live.answers.length,error:le?{error:le.public,...(le.info??{})}:null},replica:{state:stateOf(replica),pages:replica.answers.length,error:re?{error:re.public,...(re.info??{})}:null}};
 const done=verdict=>({verdict,expectedError:expected.expectError,sides});
 if(le&&re){
  if(expected.expectError&&le.info?.code===expected.expectError&&re.info?.code===expected.expectError)return done('expected_error_reproduced');
  return done(le.public===re.public?'reader_error_both_sides':'errors_differ');
 }
 if(le)return done(((le.info?.code??null)===null||transportCause(le.info))?'live_transport_error':'live_reader_error');
 if(re)return done('replica_error');
 if(!live.observed||!replica.observed)return done('inconclusive_traversal');
 const lf=filmsOf(live),rf=filmsOf(replica);
 const sameLR=stableJson(live.answers)===stableJson(replica.answers);
 if(expected.expectError&&sameLR)return done('expected_error_not_reproduced');
 const liveIsExpected=stableJson(lf)===stableJson(expected.films),replicaIsExpected=stableJson(rf)===stableJson(expected.films);
 if(sameLR)return done(liveIsExpected?'non_reproduction':'projection_disagreement');
 if(!replicaIsExpected)return done(liveIsExpected?'capture_or_replica_discrepancy':'three_way_disagreement');
 return done('live_reader_mismatch');
}
export async function diagnoseFilmography(prod,{personId,workDir,capsuleFile=null,witnessClass='former_id',pins={},now=()=>new Date().toISOString(),sleep=realSleep,migrationsDir,physical=null,limits=SCOPE_LIMITS,maxLogical=Infinity}={}){
 if(typeof personId!=='string'||!/^person:[a-z_]+\/[^\s]{1,250}$/.test(personId))throw stop('scope_invalid');
 const live=counted(prod);
 const budget={count:0,bound:0};
 const binding=budgetedBinding(live.binding,budget);
 const startedAt=now();
 fs.mkdirSync(workDir,{recursive:true,mode:0o700});
 if(fs.readdirSync(workDir).length)throw stop('work_dir_not_empty');
 const trail={phase:'schema',startedAt,statementsByPhase:{},fences:{}};
 let last=0;
 const mark=name=>{trail.statementsByPhase[name]=budget.count-last;last=budget.count;trail.phase=name;};
 // before anything is read: the bound of the discovery (schema, the redirect chain, the first fence, the counts); tightened as soon as the counted scope is known
 const retries=READ_RETRY_DELAYS.length;
 const discoveryBound=1+SCHEMA_READS+MARKER_READS+1+MAX_HOPS+2;
 const setBound=(logical,physicalWorst)=>{budget.bound=Math.min(maxLogical,logical);if(physical)physical.reserve(physicalWorst);};
 setBound(discoveryBound,discoveryBound*(1+retries));
 try{
  const replica=await createReplica(workDir,{migrationsDir});
  const schemaComparison=compareSchema(await rowsOf(binding,schemaObjectsSql),await rowsOf(replica.db,schemaObjectsSql));
  if(schemaComparison.differing.length)throw stop('schema_definition_mismatch',{differing:schemaComparison.differing.slice(0,50),objects:schemaComparison.objects});
  mark('discovery');
  const fenceBefore=await readScopedFence(binding,{persons:[personId],films:[],target:null,now});
  mark('fenceBefore');trail.fences.before=scopedSummary(fenceBefore);
  const sink=replicaSink(replica);
  sink.prepare();
  let shape=null;
  const tighten=({hops,counts})=>{
   // the counted scope bounds everything that follows: films cannot exceed the credit rows, pages follow the existing limit and the runner's bounded retries
   const upper=diagnosticEnvelope({hops,records:counts.records,creditRecords:counts.creditRecords,films:Math.min(limits.films,counts.creditRecords),fencePersons:hops+1+counts.records,pageFilms:upperPageFilms(Math.min(limits.films,counts.creditRecords),FILMOGRAPHY_MAX_LIMIT)});
   setBound(upper.logicalWorstCase,upper.physicalWorstCase);
  };
  const first=await readProjection(binding,personId,{first:true,limits,state:budget,onRows:(table,rows)=>sink.rows(table,rows),beforePages:tighten});
  const singletons={};
  for(const name of SINGLETON_TABLES){const rows=await rowsOf(binding,'SELECT * FROM '+name);singletons[name]=rows.length;if(rows.length)sink.rows(name,rows);}
  mark('projectionFirst');
  const fenceA=await readScopedFence(binding,{persons:first.persons,films:first.filmIds,target:first.target,now});
  mark('fenceAfterProjection');trail.fences.afterProjection=scopedSummary(fenceA);
  const same=(a,b,keys)=>keys.every(key=>stableJson(a[key])===stableJson(b[key]));
  if(!same(fenceBefore,fenceA,['markers'])||fenceBefore.revisions.person[personId]!==fenceA.revisions.person[personId])throw stop('snapshot_moved_during_diagnostic',{phase:'projection'});
  sink.revisions({at:fenceA.at,revisions:fenceA.revisions});
  sink.finish();
  shape={hops:first.chain.length,records:first.members.length,creditRecords:first.creditRecords.length,films:first.filmIds.length,fencePersons:first.persons.length};
  // the exact scope is known: from here on the bound is the exact envelope's worst case
  const exactPages=Math.floor(shape.films/FILMOGRAPHY_MAX_LIMIT)+1;
  const exact=diagnosticEnvelope({...shape,pageFilms:Array.from({length:exactPages},()=>FILMOGRAPHY_MAX_LIMIT)});
  setBound(exact.logicalWorstCase,exact.physicalWorstCase);
  // THE identical grounding call on both sides (same reader, limit and cursor traversal as the failing witness), with the same phase tracking as the full grounding
  const call=groundingCalls({class:witnessClass,id:personId},{}).find(item=>item.name==='readPersonFilmography');
  const tracker=createStatementTracker();
  const liveTracked=tracker.wrap(binding);
  const liveRun=await runCall(phasedCall(tracker,call,0,witnessClass),{DB:liveTracked},{sleep,retry:true});
  mark('live');
  const replicaRun=await runCall(call,{DB:replica.db},{sleep,retry:false});
  const second=await readProjection(binding,personId,{first:false,limits,state:budget});
  mark('projectionSecond');
  const fenceB=await readScopedFence(binding,{persons:first.persons,films:first.filmIds,target:first.target,now});
  mark('fenceAfterLive');trail.fences.afterLive=scopedSummary(fenceB);
  const movedTables=Object.keys(first.digests).filter(name=>first.digests[name]!==second.digests[name]);
  if(movedTables.length||second.target!==first.target)throw stop('snapshot_moved_during_diagnostic',{phase:'live',tables:movedTables,target:second.target===first.target});
  if(!same(fenceA,fenceB,['markers','counts','revisions']))throw stop('snapshot_moved_during_diagnostic',{phase:'live',fence:true});
  const expected=expectedFilmography({creditRecords:first.creditRecords,redirectedFilms:new Set(first.filmRedirects.map(row=>row.from_id))});
  const decided=diagnoseVerdict({live:liveRun,replica:replicaRun,expected});
  const pageFilms=liveRun.answers.map(item=>item.ok?.films?.length??0);
  const envelope=diagnosticEnvelope({...shape,pageFilms});
  const lf=filmsOf(liveRun),rf=filmsOf(replicaRun);
  const comparison={
   liveVsReplica:lf&&rf?diffFilms(lf,rf):null,
   liveVsExpected:lf?diffFilms(lf,expected.films):null,
   replicaVsExpected:rf?diffFilms(rf,expected.films):null,
   answersEqual:stableJson(liveRun.answers)===stableJson(replicaRun.answers),
   mismatch:stableJson(liveRun.answers)===stableJson(replicaRun.answers)?null:mismatchDiagnosis(liveRun,replicaRun),
  };
  const sideOf=(run,films)=>({state:run.errored?'error':run.stalled?'cursor_stalled':run.finished?'complete':'incomplete',pages:run.answers.length,films:films?films.length:null,answerDigest:sha256(stableJson(run.answers))});
  const capsule={diagnostic:DIAGNOSTIC_ID,personId,live:lf,replica:rf,expected:expected.films,liveAnswerDigest:sha256(stableJson(liveRun.answers)),replicaAnswerDigest:sha256(stableJson(replicaRun.answers))};
  let capsuleWritten=false;
  if(capsuleFile){fs.mkdirSync(path.dirname(capsuleFile),{recursive:true});fs.writeFileSync(capsuleFile,JSON.stringify(capsule),{flag:'wx',mode:0o600});capsuleWritten=true;}
  const evidence={
   diagnostic:DIAGNOSTIC_ID,pins,personId,call:{name:call.name,class:witnessClass,limit:FILMOGRAPHY_MAX_LIMIT,paged:true},
   shape,singletons,schema:{objects:schemaComparison.objects,matching:schemaComparison.matching},
   verdict:decided.verdict,expectedError:decided.expectedError,diagnostics:decided.sides,
   sides:{live:sideOf(liveRun,lf),replica:sideOf(replicaRun,rf),expected:{films:expected.films.length}},comparison,
   consumedProjection:{first:first.digests,second:second.digests,contract:'the redirect chain, the member records, every credit row of the target and the film_redirect rows of the credited Films, read before and after the live call and compared table by table'},
   fences:{before:scopedSummary(fenceBefore),afterProjection:scopedSummary(fenceA),afterLive:scopedSummary(fenceB),contract:'equal markers and requested-Person revision before and after the first projection; equal markers, scoped counts and Person (requested, chain, member records) and credited-Film revisions after the first projection and after the live call'},
   accounting:{logicalStatements:budget.count,byPhase:trail.statementsByPhase,rowsReturned:live.counts.rows,writes:0,envelope,bound:budget.bound,
    physicalRequests:physical?{requests:physical.state.requests,limit:physical.state.limit,transportRetriesObserved:Math.max(0,physical.state.requests-1-budget.count),note:'includes the describe GET; retries are the requests above the logical statements'}:'not_observed',
    liveStatements:tracker.summary()},
   capsule:{written:capsuleWritten},
   limits:['the verdict describes the CURRENT state only; a call that no longer reproduces says nothing about the historical failure','the independent projection reads the same captured rows, so it cannot detect a wrong capture of a row it never read','the projection and fence equalities are compared at three points, not held continuously (an ABA change between reads is not detectable)'],
  };
  return {operation:'diagnose_filmography',writes:false,writeState:'none',operatorSha256:operatorSha256(),...evidence,evidenceSha256:evidenceSha256(evidence),replica:{deleted:true}};
 }catch(error){
  if(error&&typeof error==='object'&&error.name==='OperatorStop'&&!error.stopEvidence)error.stopEvidence={phase:trail.phase,statementsByPhase:trail.statementsByPhase,fences:trail.fences,logicalStatements:budget.count,bound:budget.bound,replicaRemoved:true};
  throw error;
 }finally{
  fs.rmSync(workDir,{recursive:true,force:true});
 }
}

// ---- PASS-only retention of the terminal replica (ADR 0253) ----
// An explicit mode (`--retain-pass-replica <fresh private dir>`); the default cleanup and `--keep-replica` are unchanged. Only a run that passes every existing eligibility check stages an artifact, and it is
// published only after the report (with its `evidenceSha256`) is persisted. The binding is acyclic: finalized closed SQLite -> file hash -> canonical manifest BODY (no evidence digest) -> `manifestBodySha256`
// inside the hashed evidence -> `evidenceSha256` -> the manifest ENVELOPE (body + both digests), written last. The envelope is renamed into place after the replica, so a missing `manifest.json` means
// "incomplete" and nothing is consumable. Private proof inputs (the file, the full terminal fences) live only in the artifact; the shared summaries carry digests and counts, never rows or paths.
export const RETAINED_CONTRACT='canonical-person-v1-retained-replica/1';
export const RETAINED_NAMES=Object.freeze({replica:'replica.sqlite',manifest:'manifest.json',partial:'manifest.json.partial',staging:'.staging'});
const retentionStop=(reason,details={})=>stop(reason,details);
export function validateRetentionDir(dir){
 const abs=path.resolve(dir);
 if(abs===ROOT||abs.startsWith(ROOT+path.sep))throw retentionStop('retention_dir_in_repository');
 let probe=path.parse(abs).root;
 for(const part of abs.slice(probe.length).split(path.sep).filter(Boolean)){
  probe=path.join(probe,part);
  let info=null;
  try{info=fs.lstatSync(probe);}catch(error){if(error?.code==='ENOENT')break;throw retentionStop('retention_dir_unreadable');}
  if(info.isSymbolicLink())throw retentionStop('retention_dir_symlink');
 }
 if(fs.existsSync(abs))throw retentionStop('retention_dir_exists');
 const parent=path.dirname(abs);
 let parentInfo=null;try{parentInfo=fs.lstatSync(parent);}catch{throw retentionStop('retention_parent_missing');}
 if(!parentInfo.isDirectory())throw retentionStop('retention_parent_missing');
 return abs;
}
// Real-path helpers shared by the producer entry point and the consumer. A path is "private and plain" when no existing component is a symlink; overlap is judged on real paths
// (the deepest existing ancestor resolved, the rest appended), so a symlink alias of another input cannot bypass the boundary.
export function assertNoSymlinkComponents(abs,reason){
 let probe=path.parse(abs).root;
 for(const part of abs.slice(probe.length).split(path.sep).filter(Boolean)){
  probe=path.join(probe,part);
  let info=null;
  try{info=fs.lstatSync(probe);}catch(error){if(error?.code==='ENOENT')return;throw stop(reason,{step:'unreadable'});}
  if(info.isSymbolicLink())throw stop(reason,{step:'symlink'});
 }
}
export function realish(target){
 let current=path.resolve(target);const rest=[];
 for(;;){
  try{return path.join(fs.realpathSync(current),...rest.reverse());}
  catch(error){
   if(error?.code!=='ENOENT')throw stop('retention_dir_invalid',{step:'unreadable'});
   const parent=path.dirname(current);
   if(parent===current)return path.resolve(target);
   rest.push(path.basename(current));current=parent;
  }
 }
}
export const pathsOverlap=(a,b)=>{const x=realish(a),y=realish(b);return x===y||x.startsWith(y+path.sep)||y.startsWith(x+path.sep);};
export const insideRepository=target=>{const real=realish(target),root=realish(ROOT);return real===root||real.startsWith(root+path.sep);};
// The retention entry point (not only the lexical argument check): the directory must be fresh and plain, outside the repository and must not overlap, by real path, the work directory, the O2 state or the report file.
export function enforceRetentionBoundary({retentionDir,workDir,stateDir,reportFile}){
 validateRetentionDir(retentionDir);
 if(insideRepository(retentionDir))throw stop('retention_dir_in_repository');
 // the other private outputs (capture work directory, report file) are resolved by REAL path too: a symlink alias into the repository, the O2 state or each other is refused before any capture or write
 for(const [step,other] of [['work',workDir],['report',reportFile]])if(other&&insideRepository(other))throw stop('retention_dir_invalid',{step:step+'_in_repository'});
 if(workDir&&reportFile&&pathsOverlap(workDir,reportFile))throw stop('retention_dir_invalid',{step:'work_report_overlap'});
 for(const [step,other] of [['work',workDir],['report',reportFile]])if(other&&stateDir&&pathsOverlap(stateDir,other))throw stop('retention_dir_invalid',{step:step+'_state_overlap'});
 for(const other of [workDir,stateDir,reportFile])if(other&&pathsOverlap(retentionDir,other))throw stop('retention_dir_invalid',{step:'overlap'});
}
export const schemaObjectsDigest=rows=>sha256(stableJson(rows.map(row=>({type:row.type,name:row.name,sql:row.sql??null}))));
export function discardRetention(stage){
 if(stage?.dir&&stage.created)fs.rmSync(stage.dir,{recursive:true,force:true});
 if(stage)stage.discarded=true;
}
// Stages the artifact inside a directory this run creates (exclusive, 0700); any failure removes that directory, so no partial artifact survives.
export async function stageRetention({dir,replica,fence,pins,o2,groundedRecordsSha256,schemaDigest,migrations}){
 const stage={dir,created:false,published:false};
 try{
  fs.mkdirSync(dir,{mode:0o700});stage.created=true;
  const staging=path.join(dir,RETAINED_NAMES.staging);fs.mkdirSync(staging,{mode:0o700});
  const staged=path.join(staging,RETAINED_NAMES.replica);
  const quoted=staged.replace(/'/g,"''");
  const copied=sqliteSync(['-bail',replica.file],{input:"VACUUM INTO '"+quoted+"';\n",encoding:'utf8',maxBuffer:1<<24});
  if(copied.status!==0)throw retentionStop('retention_finalize_failed',{step:'vacuum'});
  const settled=sqliteSync(['-bail',staged],{input:'PRAGMA journal_mode=DELETE;\nPRAGMA integrity_check;\n',encoding:'utf8',maxBuffer:1<<24});
  if(settled.status!==0||!/(^|\n)ok\s*$/.test(String(settled.stdout)))throw retentionStop('retention_finalize_failed',{step:'integrity'});
  if(fs.readdirSync(staging).some(name=>name!==RETAINED_NAMES.replica))throw retentionStop('retention_finalize_failed',{step:'sidecar'});
  fs.chmodSync(staged,0o400);
  const bytes=fs.readFileSync(staged);
  const body={format:RETAINED_CONTRACT,file:{name:RETAINED_NAMES.replica,sha256:sha256(bytes),bytes:bytes.length},fence,
   schema:{objectsSha256:schemaDigest,migrationsApplied:replica.applied.files,version:replica.applied.version,migrationsIdentity:migrations},
   pins:{operatorSha256:operatorSha256(),tree:pins.tree??null,commit:pins.commit??null},
   o2:{baselineFileSha256:o2.baselineFileSha256,factsFileSha256:o2.factsFileSha256,baselineWatermark:o2.baselineWatermark},
   groundedWitnessRecordsSha256:groundedRecordsSha256,
   scope:{target:PRODUCTION_DATABASE_NAME,tables:EXTRACT_TABLES.map(spec=>spec.name),harnessVersion:PARITY_VERSION,reportVersion:REPORT_VERSION}};
  Object.assign(stage,{staging,staged,body,bodySha256:sha256(stableJson(body))});
  return stage;
 }catch(error){
  discardRetention(stage);
  throw error?.name==='OperatorStop'?error:retentionStop('retention_failed',{step:'stage',code:String(error?.code??'error')});
 }
}
// Called only after the report file is persisted. Writes the envelope, moves the replica into place, then renames the envelope last.
export function publishRetention(stage,result){
 try{
  if(!stage||stage.published||stage.discarded||!result?.passed||!result?.ok||result.evidence?.retention?.manifestBodySha256!==stage.bodySha256||result.evidenceSha256!==evidenceSha256(result.evidence))throw retentionStop('retention_not_eligible');
  const envelope={format:RETAINED_CONTRACT,body:stage.body,manifestBodySha256:stage.bodySha256,evidenceSha256:result.evidenceSha256};
  const partial=path.join(stage.dir,RETAINED_NAMES.partial);
  const fd=fs.openSync(partial,'wx',0o400);
  try{fs.writeFileSync(fd,JSON.stringify(envelope));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  fs.renameSync(stage.staged,path.join(stage.dir,RETAINED_NAMES.replica));
  fs.rmdirSync(stage.staging);
  fs.renameSync(partial,path.join(stage.dir,RETAINED_NAMES.manifest));
  stage.published=true;
  return {published:true,manifestBodySha256:stage.bodySha256,fileSha256:stage.body.file.sha256};
 }catch(error){
  discardRetention(stage);
  throw error?.name==='OperatorStop'?error:retentionStop('retention_failed',{step:'publish',code:String(error?.code??'error')});
 }
}

// ---- arguments ----
const OPTIONS={'--target':'target','--operator-sha256':'operatorSha256','--tree':'tree','--state-dir':'stateDir','--work-dir':'workDir','--key-probes':'keyProbes','--witnesses-per-class':'witnessesPerClass','--report-file':'reportFile','--retain-pass-replica':'retentionDir','--person-id':'personId','--capsule-file':'capsuleFile'};
const FLAGS={'--keep-replica':'keepReplica'};
const COMMANDS=['--status','--estimate','--verify','--diagnose-filmography'];
export function parseArgs(argv){
 const usage=()=>{throw new OperatorStop('usage',2);};
 const args=argv.slice(2);
 const commands=args.filter(arg=>COMMANDS.includes(arg));
 if(commands.length>1)usage();
 const parsed={};
 for(let index=0;index<args.length;index++){
  const arg=args[index];
  if(COMMANDS.includes(arg))continue;
  if(FLAGS[arg]){if(parsed[FLAGS[arg]])usage();parsed[FLAGS[arg]]=true;continue;}
  if(!OPTIONS[arg])usage();
  const next=args[index+1];
  if(next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)usage();
  parsed[OPTIONS[arg]]=next;index++;
 }
 const command=commands[0]?commands[0].slice(2):'status';
 if(parsed.target===undefined){
  if(command!=='status')throw new OperatorStop('target_required',2);
  return {report:{configured:false,writes:false,writeState:'none'}};
 }
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 const verify=command==='verify',diagnose=command==='diagnose-filmography';
 const verifyOnly=['operatorSha256','tree','stateDir','workDir','keyProbes','witnessesPerClass','reportFile','keepReplica','retentionDir','personId','capsuleFile'];
 if(!verify&&!diagnose&&verifyOnly.some(name=>parsed[name]!==undefined))usage();
 if(diagnose){
  if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||'')||!/^[0-9a-f]{40}$/.test(parsed.tree||'')||!parsed.workDir)usage();
  if(!/^person:[a-z_]+\/[^\s]{1,250}$/.test(parsed.personId||''))usage();
  if(['stateDir','keyProbes','witnessesPerClass','keepReplica','retentionDir'].some(name=>parsed[name]!==undefined))usage();
  const work=path.resolve(parsed.workDir),repo=ROOT,inside=(child,parent)=>child===parent||child.startsWith(parent+path.sep);
  if(inside(work,repo)||inside(repo,work))throw new OperatorStop('work_dir_invalid',2);
  const out={};
  for(const [name,reason] of [['reportFile','report_file'],['capsuleFile','capsule_file']]){
   if(parsed[name]===undefined)continue;
   const file=path.resolve(parsed[name]);
   if(inside(file,repo))throw new OperatorStop(reason+'_in_repository',2);
   if(inside(file,work))throw new OperatorStop(reason+'_in_work_dir',2);
   out[name]=file;
  }
  if(out.reportFile&&out.reportFile===out.capsuleFile)usage();
  return {command:'diagnose',params:{operatorSha256:parsed.operatorSha256,tree:parsed.tree,workDir:work,personId:parsed.personId,...out}};
 }
 const params={};
 if(verify){
  if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))usage();
  if(!/^[0-9a-f]{40}$/.test(parsed.tree||''))usage();
  if(!parsed.stateDir||!parsed.workDir)usage();
  if(parsed.keyProbes!==undefined&&!KEY_PROBE_SCOPES.includes(parsed.keyProbes))usage();
  if(parsed.witnessesPerClass!==undefined&&!/^\d{1,3}$/.test(parsed.witnessesPerClass))usage();
  const state=path.resolve(parsed.stateDir),work=path.resolve(parsed.workDir),repo=ROOT;
  const inside=(child,parent)=>child===parent||child.startsWith(parent+path.sep);
  if(inside(work,repo)||inside(repo,work)||inside(work,state)||inside(state,work))throw new OperatorStop('work_dir_invalid',2);
  if(parsed.reportFile!==undefined){
   const file=path.resolve(parsed.reportFile);
   if(inside(file,state))throw new OperatorStop('report_file_in_state_dir',2);
   if(inside(file,repo))throw new OperatorStop('report_file_in_repository',2);
   params.reportFile=file;
  }
  if(parsed.retentionDir!==undefined){
   // retention is explicit and separate from --keep-replica; the report must be persisted before anything is published, so a report file is required
   if(parsed.keepReplica===true||parsed.reportFile===undefined)usage();
   const dir=validateRetentionDir(parsed.retentionDir);
   if(inside(dir,state)||inside(state,dir)||inside(dir,work)||inside(work,dir)||inside(dir,params.reportFile)||inside(params.reportFile,dir))throw new OperatorStop('retention_dir_invalid',2);
   params.retentionDir=dir;
  }
  Object.assign(params,{operatorSha256:parsed.operatorSha256,tree:parsed.tree,stateDir:parsed.stateDir,workDir:work,keyProbes:parsed.keyProbes??'claims',witnessesPerClass:parsed.witnessesPerClass===undefined?DEFAULT_WITNESSES_PER_CLASS:Number(parsed.witnessesPerClass),keepReplica:parsed.keepReplica===true});
 }
 return {command,params};
}

export async function runCanonicalPersonV1Parity({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null}={}){
 let parsedFile=null;
 try{
  const parsed=parseArgs(argv);
  parsedFile=parsed.params?.reportFile??null;
  if(parsed.report)return {exit:0,result:parsed.report};
  let binding,physical=deps?.physical??null;
  if(deps)({binding}=deps);
  else{
   const target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw stop('account_mismatch');
   // chain (outer to inner): read-only guard -> zero-written-rows accounting for SELECT -> pacing + bounded read retry -> network
   if(parsed.command==='diagnose')physical=createPhysicalGuard();
   const guarded=readOnlyFetch(accountedFetch(pacedFetch(physical?physical.wrap(fetchImpl):fetchImpl)));
   const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:guarded,retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw stop('target_identity_mismatch');
   binding=exactBinding(createPublishedBinding(trackProductionWrites(adapter,{writeState:'none'})),adapter);
  }
  const result=await execute(parsed.command,{binding,params:parsed.params,now:deps?.now,sleep:deps?.sleep,progress:deps?.progress,gitProbe:deps?.gitProbe??defaultGitProbe,migrationsDir:deps?.migrationsDir,physical,limits:deps?.limits,maxLogical:deps?.maxLogical});
  const stage=result?.retentionStage??null;
  try{
   if(parsed.params?.reportFile){
    fs.mkdirSync(path.dirname(parsed.params.reportFile),{recursive:true});
    fs.writeFileSync(parsed.params.reportFile,JSON.stringify(result),{flag:'wx',mode:0o600});
   }
  }catch(reportError){
   discardRetention(stage);
   throw reportError;
  }
  // a published artifact exists only after the report is persisted; any failure removes it and the run ends with a distinct reason (the report already says only "staged")
  if(stage){const retained=publishRetention(stage,result);return {exit:0,result:{...result,retention:{published:true,manifestBodySha256:retained.manifestBodySha256,fileSha256:retained.fileSha256}}};}
  return {exit:0,result};
 }catch(error){
  const stopError=normalize(error);
  const stopEvidence=error?.stopEvidence??stopError.stopEvidence;
  const result={reason:stopError.reason,writes:false,writeState:'none',...(stopError.details&&Object.keys(stopError.details).length?{details:stopError.details}:{}),...(stopEvidence?{stopEvidence}:{})};
  // the STOP record is kept in the report file too (when one was given), so a stop leaves its sanitized evidence without a full report. A failure to write it never
  // replaces the original stop and is disclosed; an existing file is never overwritten ('wx'), and `reportFile.written` is only true when the bytes were written.
  if(stopEvidence&&parsedFile){
   try{fs.mkdirSync(path.dirname(parsedFile),{recursive:true});fs.writeFileSync(parsedFile,JSON.stringify(result),{flag:'wx',mode:0o600});result.reportFile={written:true};}
   catch(writeError){result.reportFile={written:false,error:String(writeError?.code??writeError?.message??'write_failed')};}
  }
  return {exit:stopError.exit,result};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runCanonicalPersonV1Parity({deps:null});
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
