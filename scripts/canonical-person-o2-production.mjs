#!/usr/bin/env node
// Owner-only operator of Canonical Person O2 (AIR-762, ADR 0236 decision 11 step 4, ADR 0242): the bounded historical
// reconciliation — seed the 0058 shadow 1:1 from the legacy authority, run the S3 plan (src/domain/canonical-person-
// reconciliation.js) through the S2 writers (mergePersons/splitPerson), catch up the causal delta, and validate.
// DORMANT until the owner's operation-specific GO: merging this file authorizes no production write. Every write
// command requires --confirm <command>, --at <ISO time> and --operator-sha256 <SHA-256 of this exact file> (printed
// by --status), so the GO names the exact bytes. Modeled on scripts/canonical-person-0058-production.mjs.
//
//   --status     strictly read-only: target identity, schema/authority/markers, legacy and shadow counts, the seed
//                gap, ledger and claim counts, operatorSha256 and the next decision. Never writes.
//   --preflight  strictly read-only: ONE consistent snapshot (authority + owner generation + every Person revision read
//                before and after; a moved snapshot is retried, then refused), the full S3 plan over legacy ∪ shadow
//                facts, classifications, competing claims and validation-SQL counts. With --state-dir it also saves
//                baseline.json (plan + watermark) and facts.json (record-keyed shadow facts) LOCALLY for the later
//                delta/validation; it writes nothing to D1.
//   --seed       the only bulk materialization: idempotent keyset batches. Pass 1 selects only records with no
//                person_record yet (indexed NOT EXISTS), pass 2 repairs any fact gap a probe finds on already
//                admitted records. Each batch is ONE D1 batch using the S4 statements themselves
//                (admitStatements: a missing record joins its native sibling's holder or becomes its own Person;
//                legacyFactsStatements: name aliases; mirrorStatement: legacy-source credits, suppressed where a
//                named source already holds the credit; redirects; native claims), fenced on the canonical Person
//                authority (legacy, generation read) and the Film/Person marker. Then typed legacy keys a record
//                still lacks are written through writeRecordEvidence (the S1 writer) with the S4 shadowRecordOf
//                mapping — the ONE definitions, no second identity logic. A failed batch stops the run
//                (seed_write_uncertain) unless it was an explicit D1 overload rejection: an atomic, idempotent
//                seed batch (only) retries with bounded backoff. Every statement is idempotent, so a rerun resumes.
//   --run        resumable passes: fresh consistent snapshot, causal delta against the saved baseline, otherwise the
//                full recomputed plan; each plan's ready batches are drained in order (ready units are pairwise
//                disjoint in Persons; every writer call re-reads live revisions and fences its neighbourhood)
//                before the next snapshot. A writer precondition/revision refusal recomputes the plan; a second
//                refusal of the same unit, or any other writer refusal, stops. Ends when the full plan is
//                complete, then validates at a fresh watermark (claims parity, validation SQL, lossless facts vs
//                the baseline facts). No authority mode changes, no Film pause, no flag/Task change — writers are
//                fenced per command on their own.
//   --validate   strictly read-only: the final-watermark validation of --run as a standalone readback.
//
// Rollback is the append-only ledger (person_merge/person_merge_member): a merge is undone by a splitPerson that
// reverts it (its own approved operation); code rollback does not revert D1. See docs/runbooks/canonical-person-
// reconciliation.md. This operator never flips the authority marker and never enforces claims beyond the writers' own.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,readBookmark,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';
import {claimsOfList,holderSql,nativeKeyOf,readPersonSchema,stableJson,validKey} from '../src/canonical-person-key.js';
import {admitStatements,incomingRowsOf,legacyFactsStatements,mirrorStatement,recordSourceOf,redirectStatement,shadowRecordOf,sourceSql} from '../src/canonical-person-shadow.js';
import {readOwnerPersonSnapshot} from '../src/canonical-person-owner.js';
import {writeRecordEvidence} from '../src/canonical-person-store.js';
import {mergePersons,splitPerson} from '../src/canonical-person-membership.js';
import {fenced} from '../src/canonical-mutations.js';
import {planReconciliation,planDelta,nextBatch,cursorOf,mergeInput,splitInput,validateReconciliation,deriveClaims,claimMapOf,RECONCILIATION_VERSION,RECONCILIATION_VALIDATION_SQL,RECONCILIATION_COUNT_SQL} from '../src/domain/canonical-person-reconciliation.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const OPERATOR_PATH=path.join(ROOT,'scripts/canonical-person-o2-production.mjs');
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const operatorSha256=(bytes=fs.readFileSync(OPERATOR_PATH))=>sha256(bytes);
const PAGE_SIZE=2000;
const SNAPSHOT_TRIES=3;
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const stop=(reason,details={})=>new OperatorStop(reason,3,details);

// ---- transport pacing and bounded overload retry (operator-local; the shared adapter is NOT changed) ----
// Proven live 07.12.2026: D1 rejects request bursts with "overloaded ... within a 10 second window" (seed stopped
// at record 3000/57803). This wrapper sits only in this operator's fetch chain, under accountedFetch: every request
// start is paced to a minimum interval, and READ requests (GETs and SELECT bodies) retry transient failures — a
// network throw, HTTP 429/5xx, or an `overloaded` message even at HTTP 200 — with bounded exponential backoff.
// Write requests are NEVER retried at this layer: an ambiguous write outcome stays a stop for readback. The one
// deliberate exception is the seed batch call layer below (atomic, idempotent statements; explicit overload only);
// merge/split writer commits are never retried automatically. The shared adapter keeps retries:0 for all else.
export const PACING_MIN_INTERVAL_MS=75;
export const READ_RETRY_DELAYS=Object.freeze([500,1000,2000,4000,8000,16000,16000,16000]);
export const SEED_BATCH_RETRY_DELAYS=Object.freeze([1000,2000,4000,8000,16000]);
const realSleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const OVERLOAD_RE=/overloaded|too many resources consumed/i;
export const isOverloadError=error=>{
 // Writers wrap transport failures (e.g. failed('film_person_unavailable', cause)): unwrap the cause chain so an
 // overload rejection is still recognized as such, never masking a different underlying error. On the write path
 // the adapter presents the same D1 overload refusal as a `write_uncertain` D1Error carrying the HTTP status in
 // `details.status` (429/500/502/503/504; the generic envelope above has no "overloaded" text): that presentation
 // is the seed batch's explicit overload too. (D1Error stores the status in details, never on .status itself.)
 const statusOf=value=>value?.details?.status??value?.status;
 for(let current=error,depth=0;current&&depth<6;depth++,current=current.cause){
  if(OVERLOAD_RE.test(String(current?.message??current??''))||statusOf(current)===429||statusOf(current)===503)return true;
  if(current?.kind==='write_uncertain'&&[429,500,502,503,504].includes(statusOf(current)))return true;
 }
 return false;
};
function readRequestOf(init){
 if(!init?.body||typeof init.body!=='string')return true; // GET (describe/bookmark): nothing to mutate
 try{
  const parsed=JSON.parse(init.body);
  return Boolean(parsed&&typeof parsed.sql==='string'&&/^\s*select\b/i.test(parsed.sql)&&!parsed.batch);
 }catch{return false;}
}
export function pacedFetch(fetchImpl,{sleep=realSleep,minIntervalMs=PACING_MIN_INTERVAL_MS}={}){
 let lastStart=0;
 let chain=Promise.resolve();
 const pace=()=>{
  const turn=chain.then(async()=>{
   const wait=Math.max(0,lastStart+minIntervalMs-Date.now());
   if(wait>0)await sleep(wait);
   lastStart=Date.now();
  });
  chain=turn.catch(()=>{});
  return turn;
 };
 return async(url,init)=>{
  const isRead=readRequestOf(init);
  let attempt=0;
  for(;;){
   await pace();
   let response;
   try{response=await fetchImpl(url,init);}
   catch(error){
    if(isRead&&attempt<READ_RETRY_DELAYS.length){await sleep(READ_RETRY_DELAYS[attempt++]);continue;}
    throw error;
   }
   if(!isRead||attempt>=READ_RETRY_DELAYS.length)return response;
   const status=response?.status??0;
   let overloaded=false;
   try{overloaded=OVERLOAD_RE.test(await response.clone().text());}catch{}
   if(status===429||status>=500||overloaded){await sleep(READ_RETRY_DELAYS[attempt++]);continue;}
   return response;
  }
 };
}
// One bounded retry loop for the seed batch call and the seed evidence writer only: both send atomic batches of
// proven-idempotent statements, so re-sending the identical batch after an explicit overload rejection is safe
// even in the worst case (a committed batch replays as a no-op). Any other error propagates unchanged.
async function withOverloadRetry(fn,{sleep=realSleep}={}){
 let attempt=0;
 for(;;){
  try{return await fn();}
  catch(error){
   if(isOverloadError(error)&&attempt<SEED_BATCH_RETRY_DELAYS.length){await sleep(SEED_BATCH_RETRY_DELAYS[attempt++]);continue;}
   throw error;
  }
 }
}

// ---- strict reads over a binding (exact in production through exactBinding; a malformed answer is never empty data) ----
const rowsOf=async(binding,sql,params=[])=>{
 const out=await binding.prepare(sql).bind(...params).all();
 if(!Array.isArray(out?.results))throw stop('unknown_state');
 return out.results;
};
const oneOf=async(binding,sql,params=[])=>{
 const out=await binding.prepare(sql).bind(...params).all();
 if(!Array.isArray(out?.results))throw stop('unknown_state');
 if(out.results.length>1)throw stop('not_singleton');
 return out.results[0]??null;
};
// A count/version/generation/revision is validated BEFORE any coercion: null or a string is unreadable, never zero.
const num=value=>{if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)throw stop('unknown_state');return value;};

// Keyset paging over one ordered table: `build(cursor)` -> [sql, params], `next(row)` -> the next cursor (must advance).
async function readPaged(binding,build,next,initial){
 const out=[];let cursor=initial;
 for(;;){
  const [sql,params]=build(cursor);
  const rows=await rowsOf(binding,sql,params);
  out.push(...rows);
  if(rows.length<PAGE_SIZE)break;
  const advanced=next(rows[rows.length-1]);
  if(advanced===null||stableJson(advanced)===stableJson(cursor))throw stop('unknown_state');
  cursor=advanced;
 }
 return out;
}
// The writer's verified-Film definition, mirrored in JS over the same rows the writer's filmFence judges (membership
// writers): no trusted+conflicting tmdb/tmdb_tv row, and either exactly one distinct trusted tmdb/tmdb_tv key or none
// with a tmdb:/tmdb_tv: canonical identity. A snapshot that judged verified any other way would plan merges the writer
// then refuses, so the mirror is exact, not approximate.
function verifiedFilms(films,tmdbRows){
 const trusted=new Map(),conflictingTrusted=new Set();
 for(const row of tmdbRows){
  if(row.trusted!==1)continue;
  if(row.conflicting===1)conflictingTrusted.add(row.film_id);
  if(!trusted.has(row.film_id))trusted.set(row.film_id,new Set());
  trusted.get(row.film_id).add(row.scheme+':'+row.value);
 }
 const canonical=/^(tmdb|tmdb_tv):[0-9]+$/;
 return films.map(film=>{
  const held=trusted.get(film.id);
  const verified=!conflictingTrusted.has(film.id)&&((held?.size??0)===1||((held?.size??0)===0&&canonical.test(film.canonical_identity??'')));
  return {id:film.id,verified};
 });
}

// ---- one consistent snapshot ----
// Authority (mode+generation), the Film/Person marker, the owner-review generation and the revision of every Person
// are read before AND after the evidence tables; any move discards the attempt (a standing writer bumps the holder
// revision of everything it changes, and a new Person appears in the manifest), so the plan stands on one state.
async function readSnapshotOnce(binding,{now}){
 const schema=await readPersonSchema({DB:binding});
 if(schema.verdict!=='ready')throw stop('schema_not_ready',{verdict:schema.verdict});
 const filmMarker1=await oneOf(binding,'SELECT mode,cutover,generation FROM film_person_authority WHERE id=1');
 if(!filmMarker1)throw stop('unknown_state');
 const filmGeneration=num(filmMarker1.generation);
 let owners;
 try{owners=await readOwnerPersonSnapshot({DB:binding});}
 catch(error){throw stop('owner_authority_unavailable',{code:error?.code??'error'});}
 const readRevisions=()=>readPaged(binding,cursor=>["SELECT id,revision FROM canonical_revision WHERE kind='person' AND id>? ORDER BY id LIMIT "+PAGE_SIZE,[cursor]],row=>row.id,'')
  .then(rows=>rows.map(row=>({id:row.id,revision:num(row.revision)})));
 const revisionsOf=rows=>Object.fromEntries(rows.map(row=>[row.id,row.revision]));
 const digestOf=rows=>sha256(stableJson(rows.map(row=>[row.id,row.revision])));
 const revBefore=await readRevisions();
 const legacyIds=(await readPaged(binding,cursor=>['SELECT id FROM person WHERE id>? ORDER BY id LIMIT '+PAGE_SIZE,[cursor]],row=>row.id,'')).map(row=>row.id);
 const shadowRecords=await readPaged(binding,cursor=>['SELECT record_id,person_id,source FROM person_record WHERE record_id>? ORDER BY record_id LIMIT '+PAGE_SIZE,[cursor]],row=>row.record_id,'');
 const shadowEvidence=await readPaged(binding,cursor=>['SELECT record_id,scheme,value,trusted,conflicting,obtained FROM person_record_external_id WHERE (record_id,scheme,value)>(?,?,?) ORDER BY record_id,scheme,value LIMIT '+PAGE_SIZE,[cursor[0],cursor[1],cursor[2]]],row=>[row.record_id,row.scheme,row.value],['','','']);
 const legacyEvidence=await readPaged(binding,cursor=>['SELECT person_id,scheme,value,trusted,conflicting,provenance_json FROM person_external_id WHERE (person_id,scheme,value)>(?,?,?) ORDER BY person_id,scheme,value LIMIT '+PAGE_SIZE,[cursor[0],cursor[1],cursor[2]]],row=>[row.person_id,row.scheme,row.value],['','','']);
 const shadowAliases=await readPaged(binding,cursor=>["SELECT record_id,kind,value,source FROM person_record_alias WHERE kind='name' AND (record_id,kind,value,source)>(?,?,?,?) ORDER BY record_id,kind,value,source LIMIT "+PAGE_SIZE,[cursor[0],cursor[1],cursor[2],cursor[3]]],row=>[row.record_id,row.kind,row.value,row.source],['name','','','']);
 const legacyAliases=await readPaged(binding,cursor=>["SELECT person_id,kind,value FROM person_alias WHERE kind='name' AND (person_id,kind,value)>(?,?,?) ORDER BY person_id,kind,value LIMIT "+PAGE_SIZE,[cursor[0],cursor[1],cursor[2]]],row=>[row.person_id,row.kind,row.value],['name','','']);
 const shadowCredits=await readPaged(binding,cursor=>['SELECT DISTINCT film_id,record_id,role FROM film_person_credit_record WHERE (film_id,record_id,role)>(?,?,?) ORDER BY film_id,record_id,role LIMIT '+PAGE_SIZE,[cursor[0],cursor[1],cursor[2]]],row=>[row.film_id,row.record_id,row.role],['','','']);
 const legacyCredits=await readPaged(binding,cursor=>['SELECT film_id,person_id,role FROM film_person_credit WHERE (film_id,person_id,role)>(?,?,?) ORDER BY film_id,person_id,role LIMIT '+PAGE_SIZE,[cursor[0],cursor[1],cursor[2]]],row=>[row.film_id,row.person_id,row.role],['','','']);
 const films=await readPaged(binding,cursor=>['SELECT id,canonical_identity FROM film WHERE id>? ORDER BY id LIMIT '+PAGE_SIZE,[cursor]],row=>row.id,'');
 const filmTmdb=await readPaged(binding,cursor=>["SELECT film_id,scheme,value,trusted,conflicting FROM film_external_id WHERE scheme IN ('tmdb','tmdb_tv') AND (film_id,scheme,value)>(?,?,?) ORDER BY film_id,scheme,value LIMIT "+PAGE_SIZE,[cursor[0],cursor[1],cursor[2]]],row=>[row.film_id,row.scheme,row.value],['','','']);
 const claimRows=await readPaged(binding,cursor=>['SELECT scheme,value,person_id FROM person_key_claim WHERE (scheme,value)>(?,?) ORDER BY scheme,value LIMIT '+PAGE_SIZE,[cursor[0],cursor[1]]],row=>[row.scheme,row.value],['','']);
 const revAfter=await readRevisions();
 const schema2=await readPersonSchema({DB:binding});
 const filmMarker2=await oneOf(binding,'SELECT mode,cutover,generation FROM film_person_authority WHERE id=1');
 const ownerMarker2=await oneOf(binding,'SELECT generation,writes FROM owner_review_authority WHERE id=1');
 const stable=schema2.verdict==='ready'&&schema2.mode===schema.mode&&schema2.generation===schema.generation
  &&digestOf(revAfter)===digestOf(revBefore)
  &&filmMarker2&&filmMarker2.mode===filmMarker1.mode&&filmMarker2.cutover===filmMarker1.cutover&&num(filmMarker2.generation)===filmGeneration
  &&ownerMarker2&&num(ownerMarker2.generation)===owners.generation;
 if(!stable)return null;
 const revisions=revisionsOf(revAfter);
 const watermark={at:now(),authority:{mode:schema.mode,generation:schema.generation},filmPerson:{mode:filmMarker1.mode,cutover:filmMarker1.cutover,generation:filmGeneration},ownerGeneration:owners.generation,revisionsDigest:digestOf(revAfter)};
 return {schema,filmMarker:{mode:filmMarker1.mode,cutover:filmMarker1.cutover,generation:filmGeneration},owners,watermark,revisions,revRows:revAfter,
  tables:{legacyIds,shadowRecords,shadowEvidence,legacyEvidence,shadowAliases,legacyAliases,shadowCredits,legacyCredits,films,filmTmdb,claimRows}};
}

export async function readSnapshot(binding,{now=()=>new Date().toISOString()}={}){
 for(let attempt=0;attempt<SNAPSHOT_TRIES;attempt++){
  const snap=await readSnapshotOnce(binding,{now});
  if(snap)return {...snap,...buildInput(snap)};
 }
 throw stop('snapshot_unstable',{tries:SNAPSHOT_TRIES});
}

// Build the plan input from one snapshot's tables. Shadowed records contribute their shadow facts (the S4 writers'
// truth); a record with no shadow row yet contributes its legacy facts (typed through the S4 incomingRowsOf mapping)
// and the 1:1 baseline membership (its own id) — exactly the facts --seed will write, so the preflight plan is the plan
// the passes will execute. A shadow record with no legacy Person is corruption, never silently dropped.
export function buildInput(snap){
 const {legacyIds,shadowRecords,shadowEvidence,legacyEvidence,shadowAliases,legacyAliases,shadowCredits,legacyCredits,films,filmTmdb,claimRows}=snap.tables;
 const legacySet=new Set(legacyIds);
 const holderOf=new Map();
 for(const row of shadowRecords){
  if(!legacySet.has(row.record_id))throw stop('shadow_record_without_legacy',{recordId:row.record_id});
  holderOf.set(row.record_id,row.person_id);
 }
 const groupBy=(rows,keyOf)=>{const map=new Map();for(const row of rows){const key=keyOf(row);if(!map.has(key))map.set(key,[]);map.get(key).push(row);}return map;};
 const shadowAliasOf=groupBy(shadowAliases,row=>row.record_id),legacyAliasOf=groupBy(legacyAliases,row=>row.person_id);
 const shadowEvidenceOf=groupBy(shadowEvidence,row=>row.record_id),legacyEvidenceOf=groupBy(legacyEvidence,row=>row.person_id);
 const shadowCreditOf=groupBy(shadowCredits,row=>row.record_id),legacyCreditOf=groupBy(legacyCredits,row=>row.person_id);
 const parseLegacy=row=>{
  let provenance=null;
  try{provenance=row.provenance_json?JSON.parse(row.provenance_json):null;}catch{provenance=null;}
  return {scheme:row.scheme,value:row.value,trusted:row.trusted===1,conflicting:row.conflicting===1,provenance};
 };
 const typedLegacy=id=>incomingRowsOf(id,{externalIds:(legacyEvidenceOf.get(id)??[]).map(parseLegacy)});
 const persons=[],externalIds=[],credits=[],membership={};
 let missingRecords=0,typedLegacyKeysUnshadowed=0,typedMissingShadowedKeys=0,typedMissingShadowedRecords=0;
 for(const id of legacyIds){
  const shadowed=holderOf.has(id);
  if(!shadowed)missingRecords++;
  membership[id]=shadowed?holderOf.get(id):id;
  const aliases=shadowed?(shadowAliasOf.get(id)??[]):(legacyAliasOf.get(id)??[]);
  persons.push({id,original:null,aliases:aliases.map(row=>({kind:'name',value:row.value})),localization:null});
  if(shadowed){
   for(const row of shadowEvidenceOf.get(id)??[])externalIds.push({recordId:id,scheme:row.scheme,value:row.value,trusted:row.trusted===1,conflicting:row.conflicting===1,obtained:row.obtained});
   const have=new Set((shadowEvidenceOf.get(id)??[]).map(row=>row.scheme+'\n'+row.value));
   const missing=typedLegacy(id).filter(row=>!have.has(row.scheme+'\n'+row.value));
   if(missing.length){typedMissingShadowedRecords++;typedMissingShadowedKeys+=missing.length;}
  }else{
   const typed=typedLegacy(id);
   typedLegacyKeysUnshadowed+=typed.length;
   externalIds.push(...typed);
  }
  const ownCredits=shadowed?(shadowCreditOf.get(id)??[]):(legacyCreditOf.get(id)??[]);
  for(const row of ownCredits)credits.push({filmId:row.film_id,personId:id,role:row.role});
 }
 const decisions=[];const seenPair=new Set();
 for(const [from,links] of snap.owners.out){
  for(const link of links){
   const pair=[from,link.id].sort();
   const token=pair.join('\n');
   if(seenPair.has(token))continue;
   seenPair.add(token);
   decisions.push({personIds:pair,verdict:'same',at:link.at??null});
  }
 }
 const holders=[...new Set(Object.values(membership))].sort();
 const revisions=Object.fromEntries(holders.map(id=>[id,snap.revisions[id]??0]));
 return {
  input:{persons,externalIds,credits,films:verifiedFilms(films,filmTmdb),decisions},
  membership,revisions,storedClaims:claimMapOf(claimRows),
  diagnostics:{records:legacyIds.length,shadowed:legacyIds.length-missingRecords,missingRecords,typedLegacyKeysUnshadowed,typedLegacyMissingForShadowed:{records:typedMissingShadowedRecords,keys:typedMissingShadowedKeys},ownerSameDecisions:decisions.length},
 };
}

// The record-keyed shadow facts of compareFacts, in the exact shapes the offline proof compares (no person_id: that is
// membership, which merge/split legitimately moves).
export async function readFacts(binding){
 return {
  records:await readPaged(binding,cursor=>['SELECT record_id,source FROM person_record WHERE record_id>? ORDER BY record_id LIMIT '+PAGE_SIZE,[cursor]],row=>row.record_id,''),
  externalIds:await readPaged(binding,cursor=>['SELECT record_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json FROM person_record_external_id WHERE (record_id,scheme,value)>(?,?,?) ORDER BY record_id,scheme,value LIMIT '+PAGE_SIZE,[cursor[0],cursor[1],cursor[2]]],row=>[row.record_id,row.scheme,row.value],['','','']),
  aliases:await readPaged(binding,cursor=>['SELECT record_id,kind,value,source FROM person_record_alias WHERE (record_id,kind,value,source)>(?,?,?,?) ORDER BY record_id,kind,value,source LIMIT '+PAGE_SIZE,[cursor[0],cursor[1],cursor[2],cursor[3]]],row=>[row.record_id,row.kind,row.value,row.source],['','','','']),
  credits:await readPaged(binding,cursor=>['SELECT film_id,record_id,role,source,source_ordinal FROM film_person_credit_record WHERE (film_id,record_id,role,source,source_ordinal)>(?,?,?,?,?) ORDER BY film_id,record_id,role,source,source_ordinal LIMIT '+PAGE_SIZE,[cursor[0],cursor[1],cursor[2],cursor[3],cursor[4]]],row=>[row.film_id,row.record_id,row.role,row.source,row.source_ordinal],['','','','',0]),
 };
}

// ---- status ----
export async function readStatus(binding){
 const schema=await readPersonSchema({DB:binding});
 const count=async(sql,params=[])=>{const row=await oneOf(binding,sql,params);return row?num(row.n):null;};
 const filmMarker=await oneOf(binding,'SELECT mode,cutover,generation FROM film_person_authority WHERE id=1').catch(()=>null);
 const state={schemaVerdict:schema.verdict,
  ...(schema.verdict==='ready'?{personAuthority:{mode:schema.mode,generation:schema.generation}}:{}),
  filmPersonMarker:filmMarker?{mode:filmMarker.mode,cutover:filmMarker.cutover,generation:num(filmMarker.generation)}:null,
  operatorSha256:operatorSha256()};
 if(schema.verdict!=='ready'){state.decision='schema_not_ready';return state;}
 const legacyPersons=await count('SELECT COUNT(*) AS n FROM person');
 const shadowRecords=await count('SELECT COUNT(*) AS n FROM person_record');
 const missingRecords=await count('SELECT COUNT(*) AS n FROM person p WHERE NOT EXISTS (SELECT 1 FROM person_record r WHERE r.record_id=p.id)');
 const claims=await count('SELECT COUNT(*) AS n FROM person_key_claim');
 const merges=await count('SELECT COUNT(*) AS n FROM person_merge');
 state.legacyPersons=legacyPersons;state.shadowRecords=shadowRecords;state.missingRecords=missingRecords;state.claims=claims;state.merges=merges;
 state.decision=schema.mode!=='legacy'?'authority_not_legacy':missingRecords===0?'ready_for_passes':'ready_for_preflight';
 return state;
}

// ---- seed ----
// ONE batch for a keyset chunk of legacy ids, built only from the exported S4 statement builders (the same SQL the
// standing writers append), fenced in-batch on the authority generation/mode and the Film/Person marker generation
// read before the loop: a flip between the read and any batch rolls that batch back whole.
export function seedStatements(ids,{at,personGeneration,filmGeneration}){
 const json=JSON.stringify(ids);
 const memberP='p.id IN (SELECT value FROM json_each(?))';
 const memberR='r.record_id IN (SELECT value FROM json_each(?))';
 const nativeKeys=[];
 for(const id of ids){const key=nativeKeyOf(id);if(key&&validKey(key.scheme,key.value))nativeKeys.push([key.scheme,key.value]);}
 return [
  [fenced.assertSql('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND mode=? AND generation=?)'),['legacy',personGeneration]],
  [fenced.assertSql('EXISTS (SELECT 1 FROM film_person_authority WHERE id=1 AND mode=? AND cutover=? AND generation=?)'),['d1','open',filmGeneration]],
  ...admitStatements(memberP,[json],at),
  ...legacyFactsStatements(memberP,[json],at),
  redirectStatement(memberR,[json],at),
  mirrorStatement('1=1',' AND l.person_id IN (SELECT value FROM json_each(?))',[json],at),
  ...claimsOfList(nativeKeys,[]),
 ];
}

async function writeBatch(binding,statements,ctx,{reason,retryOverload=false,sleep=realSleep}){
 const run=()=>binding.batch(statements.map(([sql,params])=>binding.prepare(sql).bind(...params)));
 ctx.track('unknown');
 try{
  if(retryOverload)await withOverloadRetry(run,{sleep});
  else await run();
 }
 catch(error){
  if(error instanceof OperatorStop)throw error;
  throw stop(reason,{code:error?.code??'error'});
 }
 ctx.track('committed');
}

async function liveRevisions(binding,ids){
 if(!ids.length)return {};
 const rows=await rowsOf(binding,"SELECT v.value AS id,COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=v.value),0) AS revision FROM json_each(?) v",[JSON.stringify(ids)]);
 return Object.fromEntries(rows.map(row=>[row.id,num(row.revision)]));
}

export async function runSeed(binding,{at,batchSize=500,ctx={track:()=>{}},sleep=realSleep}){
 const schema=await readPersonSchema({DB:binding});
 if(schema.verdict!=='ready')throw stop('schema_not_ready',{verdict:schema.verdict});
 if(schema.mode!=='legacy')throw stop('authority_not_legacy',{mode:schema.mode,generation:schema.generation});
 const filmMarker=await oneOf(binding,'SELECT mode,cutover,generation FROM film_person_authority WHERE id=1');
 if(!filmMarker||filmMarker.mode!=='d1'||filmMarker.cutover!=='open')throw stop('film_person_marker_unexpected');
 const filmGeneration=num(filmMarker.generation);
 const batches=[],repairs=[];
 const seedBatch=async ids=>{await writeBatch(binding,seedStatements(ids,{at,personGeneration:schema.generation,filmGeneration}),ctx,{reason:'seed_write_uncertain',retryOverload:true,sleep});};
 // Pass 1: only records with no person_record yet (indexed NOT EXISTS on the record primary key), in legacy id
 // order. A resume therefore does not re-pay no-op batches over the seeded prefix; the final completeness
 // count below still proves every legacy person ends seeded, whatever order the passes ran in.
 let cursor='';
 for(;;){
  const rows=await rowsOf(binding,'SELECT p.id FROM person p WHERE p.id>? AND NOT EXISTS (SELECT 1 FROM person_record r WHERE r.record_id=p.id) ORDER BY p.id LIMIT ?',[cursor,batchSize]);
  if(!rows.length)break;
  const ids=rows.map(row=>row.id);
  await seedBatch(ids);
  batches.push({first:ids[0],last:ids[ids.length-1],records:ids.length});
  cursor=ids[ids.length-1];
  if(rows.length<batchSize)break;
 }
 // Pass 2 (repair): a record admitted by a standing writer may hold a person_record whose legacy aliases or
 // credits were never mirrored, or miss a redirect or a claim. One probe per batch counts exactly the rows
 // the repair statements would insert or re-derive (the same length/JSON bounds and source derivation as
 // legacyFactsStatements, the same any-source suppression as mirrorStatement, the shared holderSql for
 // claims); a complete batch skips the write entirely, a gapped batch runs the same idempotent statements,
 // so partially filled facts keep their repair semantics and are never excluded by pass 1.
 cursor='';
 for(;;){
  const rows=await rowsOf(binding,'SELECT id FROM person WHERE id>? ORDER BY id LIMIT ?',[cursor,batchSize]);
  if(!rows.length)break;
  const ids=rows.map(row=>row.id);
  const json=JSON.stringify(ids);
  const probe=await oneOf(binding,
   "SELECT "+
   "(SELECT COUNT(*) FROM person_alias a JOIN person_record r ON r.record_id=a.person_id WHERE a.person_id IN (SELECT value FROM json_each(?)) AND length(a.value) BETWEEN 1 AND 300 AND length(a.kind) BETWEEN 1 AND 64 AND json_valid(COALESCE(a.provenance_json,'null')) AND NOT EXISTS (SELECT 1 FROM person_record_alias s WHERE s.record_id=a.person_id AND s.kind=a.kind AND s.value=a.value AND s.source=COALESCE(NULLIF(json_extract(a.provenance_json,'$.source'),''),"+sourceSql('a.person_id')+"))) AS aliasGap,"+
   "(SELECT COUNT(*) FROM film_person_credit l JOIN person_record r ON r.record_id=l.person_id WHERE l.person_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.film_id=l.film_id AND c.record_id=l.person_id AND c.role=l.role)) AS creditGap,"+
   "(SELECT COUNT(*) FROM person_record r WHERE r.record_id IN (SELECT value FROM json_each(?)) AND r.person_id<>r.record_id AND NOT EXISTS (SELECT 1 FROM person_redirect d WHERE d.from_id=r.record_id)) AS redirectGap,"+
   "(SELECT COUNT(*) FROM (SELECT 'tmdb_person' AS scheme,substr(record_id,19) AS value FROM person_record WHERE record_id IN (SELECT value FROM json_each(?)) AND record_id GLOB 'person:tmdb_actor/*' UNION SELECT 'tmdb_person',substr(record_id,22) FROM person_record WHERE record_id IN (SELECT value FROM json_each(?)) AND record_id GLOB 'person:tmdb_director/*' UNION SELECT 'letterboxd_person',substr(record_id,14) FROM person_record WHERE record_id IN (SELECT value FROM json_each(?)) AND record_id GLOB 'person:actor/*' UNION SELECT 'letterboxd_person',substr(record_id,17) FROM person_record WHERE record_id IN (SELECT value FROM json_each(?)) AND record_id GLOB 'person:director/*') k WHERE "+holderSql('k')+" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM person_key_claim c WHERE c.scheme=k.scheme AND c.value=k.value AND c.person_id="+holderSql('k')+")) AS claimGap",
   [json,json,json,json,json,json,json]);
  const gaps={alias:num(probe?.aliasGap),credit:num(probe?.creditGap),redirect:num(probe?.redirectGap),claim:num(probe?.claimGap)};
  if(gaps.alias+gaps.credit+gaps.redirect+gaps.claim>0){
   await seedBatch(ids);
   repairs.push({first:ids[0],last:ids[ids.length-1],records:ids.length,...gaps});
  }
  cursor=ids[ids.length-1];
  if(rows.length<batchSize)break;
 }
 // Typed legacy evidence the record/alias/credit seeding does not carry: written record by record through the S1
 // writer (writeRecordEvidence) with the S4 shadowRecordOf mapping, only where a typed key is still missing. In the
 // common case (no mappable legacy keys) this loop reads and writes nothing.
 let evidenceRecords=0;const evidenceBatches=[];
 cursor='';
 for(;;){
  const rows=await rowsOf(binding,'SELECT id FROM person WHERE id>? ORDER BY id LIMIT ?',[cursor,batchSize]);
  if(!rows.length)break;
  const ids=rows.map(row=>row.id);
  const json=JSON.stringify(ids);
  const legacyRows=await rowsOf(binding,'SELECT person_id,scheme,value,trusted,conflicting,provenance_json FROM person_external_id WHERE person_id IN (SELECT value FROM json_each(?)) ORDER BY person_id,scheme,value',[json]);
  const holders=Object.fromEntries((await rowsOf(binding,'SELECT record_id,person_id FROM person_record WHERE record_id IN (SELECT value FROM json_each(?))',[json])).map(row=>[row.record_id,row.person_id]));
  const existing=new Set((await rowsOf(binding,'SELECT record_id,scheme,value FROM person_record_external_id WHERE record_id IN (SELECT value FROM json_each(?))',[json])).map(row=>row.record_id+'\n'+row.scheme+'\n'+row.value));
  const byRecord=new Map();
  for(const row of legacyRows){if(!byRecord.has(row.person_id))byRecord.set(row.person_id,[]);byRecord.get(row.person_id).push(row);}
  for(const id of ids){
   const holder=holders[id];
   if(!holder)throw stop('seed_incomplete',{recordId:id});
   const items=(byRecord.get(id)??[]).map(row=>{
    let provenance=null;try{provenance=row.provenance_json?JSON.parse(row.provenance_json):null;}catch{provenance=null;}
    return {scheme:row.scheme,value:row.value,trusted:row.trusted===1,conflicting:row.conflicting===1,provenance};
   });
   const typed=shadowRecordOf(id,{externalIds:items,aliases:[]},at).externalIds.filter(item=>!existing.has(id+'\n'+item.scheme+'\n'+item.value));
   if(!typed.length)continue;
   ctx.track('unknown');
   try{
    // The evidence writer sends one atomic, replay-proven batch per record, so an explicit overload rejection
    // retries identically here; any other failure (including a revision conflict) keeps the stop above.
    await withOverloadRetry(async()=>{
     const revs=await liveRevisions(binding,[holder]);
     await writeRecordEvidence({DB:binding},{personId:holder,expectedRevision:revs[holder]??0,at,records:[{recordId:id,source:recordSourceOf(id),externalIds:typed}]});
    },{sleep});
   }catch(error){
    if(error instanceof OperatorStop)throw error;
    throw stop('evidence_seed_failed',{recordId:id,code:error?.code??'error'});
   }
   ctx.track('committed');
   evidenceRecords++;
  }
  evidenceBatches.push({first:ids[0],last:ids[ids.length-1],records:ids.length});
  cursor=ids[ids.length-1];
  if(rows.length<batchSize)break;
 }
 const missing=await oneOf(binding,'SELECT COUNT(*) AS n FROM person p WHERE NOT EXISTS (SELECT 1 FROM person_record r WHERE r.record_id=p.id)');
 if(!missing||num(missing.n)!==0)throw stop('seed_incomplete',{missing:missing?num(missing.n):null});
 return {seededBatches:batches,repairedBatches:repairs,evidenceBatches,evidenceRecordsWritten:evidenceRecords,missingAfter:0};
}

// ---- passes (run) ----
const blockerSummary=plan=>({
 totals:plan.totals,
 continuation:plan.units.filter(unit=>unit.status==='continuation_required').slice(0,20).map(unit=>({unitId:unit.unitId,kind:unit.kind,humanId:unit.humanId??null,personId:unit.personId??null,exceeds:unit.exceeds})),
 pendingOwnerSame:plan.units.filter(unit=>unit.status==='pending_owner_same').slice(0,20).map(unit=>unit.unitId),
 blockedBySplit:plan.units.filter(unit=>unit.status==='blocked_by_split').slice(0,20).map(unit=>unit.unitId),
 unproven:plan.units.filter(unit=>unit.status==='unproven').slice(0,20).map(unit=>unit.unitId),
 candidatesByReason:Object.entries(plan.candidates.reduce((acc,item)=>{acc[item.reason]=(acc[item.reason]??0)+1;return acc;},{})).sort(),
});

function loadBaselinePlan(value){
 if(!value||typeof value!=='object'||value.version!==RECONCILIATION_VERSION||typeof value.snapshot!=='string'||!value.manifest||!Array.isArray(value.units))throw stop('baseline_unreadable');
 return value;
}

export async function runPasses(binding,{at,maxPasses=Infinity,baselinePlan=null,factsBefore=null,now=()=>new Date().toISOString(),ctx={track:()=>{}},onBaseline=null}){
 let baseline=baselinePlan?loadBaselinePlan(baselinePlan):null;
 let facts=factsBefore??null;
 const applied=[];const refusals=new Map();
 for(let pass=0;pass<maxPasses;pass++){
  const snap=await readSnapshot(binding,{now});
  if(snap.diagnostics.missingRecords>0)throw stop('seed_incomplete',{missingRecords:snap.diagnostics.missingRecords});
  if(snap.diagnostics.typedLegacyMissingForShadowed.keys>0)throw stop('typed_legacy_gap_for_shadowed',snap.diagnostics.typedLegacyMissingForShadowed);
  if(!facts)facts=await readFacts(binding);
  const full=await planReconciliation(snap.input,{membership:snap.membership,watermark:snap.watermark,revisions:snap.revisions});
  if(!baseline&&onBaseline)await onBaseline(full,facts);
  // Drain EVERY ready batch of one immutable plan before re-snapshotting. Ready units of a plan are pairwise
  // disjoint in Persons (one split unit per Person; a merge over a splitting Person is blocked_by_split, not
  // ready; chained steps appear only in the next plan), and each writer call re-reads live revisions and fences
  // its whole neighbourhood in its own batch — so applying the plan's remaining batches cannot interfere, and
  // any concurrent change surfaces as a normal writer refusal leading to the recompute below. Measured live
  // 08.12.2026 at roughly 24 minutes per 20-unit pass under per-batch re-snapshots (40 merges in 48 minutes):
  // draining cuts snapshot re-reads from per-batch to per-drain.
  let source=full,via='full';
  if(baseline&&baseline.snapshot!==snap.snapshot){
   const delta=await planDelta(baseline,snap.input,{membership:snap.membership,revisions:snap.revisions});
   if(nextBatch(delta).length){source=delta;via='delta';}
  }
  let cursor=null,appliedThisCycle=0,recompute=false;
  for(;;){
   const batch=nextBatch(source,cursor);
   if(!batch.length)break;
   for(const unit of batch){
    const personIds=unit.kind==='merge'?unit.personIds:[unit.personId];
    const revs=await liveRevisions(binding,personIds);
    ctx.track('unknown');
    try{
     const result=unit.kind==='merge'
      ?await mergePersons({DB:binding},mergeInput(unit,{revisions:revs,at}))
      :await splitPerson({DB:binding},splitInput(unit,{revision:revs[unit.personId],at}));
     ctx.track('committed');
     applied.push({unitId:unit.unitId,kind:unit.kind,already:result.already===true,via});
     appliedThisCycle++;
     refusals.delete(unit.unitId);
    }catch(error){
     const code=error?.code??error?.reason??'error';
     if(code==='film_person_precondition'||code==='film_person_revision_conflict'){
      const seen=(refusals.get(unit.unitId)??0)+1;
      refusals.set(unit.unitId,seen);
      if(seen>=2)throw stop('writer_refused_repeatedly',{unitId:unit.unitId,code});
      recompute=true;
      break;
     }
     throw stop('writer_refused',{unitId:unit.unitId,kind:unit.kind,code});
    }
   }
   if(recompute)break;
   cursor=cursorOf(source,batch[batch.length-1]);
  }
  if(!appliedThisCycle&&!recompute){
   return {done:full.complete,complete:full.complete,passes:pass,applied,via,blockers:blockerSummary(full),snapshot:snap.snapshot,facts};
  }
  baseline=full;
 }
 return {done:false,reason:'max_passes',complete:false,applied,blockers:null,facts};
}

// ---- validation ----
function summarizeChecks(validation){
 return validation.checks.map(check=>{
  let detail=check.detail;
  if(detail&&typeof detail==='object'&&('lost' in detail||'added' in detail)){
   detail={lost:detail.lost.length,altered:detail.altered.length,added:detail.added.length,rejected:detail.rejected.length,
    lostSample:detail.lost.slice(0,20),alteredSample:detail.altered.slice(0,20)};
  }
  return {name:check.name,ok:check.ok,detail:detail??null};
 });
}

export async function runValidation(binding,{factsBefore=null,now=()=>new Date().toISOString()}={}){
 const snap=await readSnapshot(binding,{now});
 const factsAfter=factsBefore?await readFacts(binding):null;
 const validation=await validateReconciliation(snap.input,snap.membership,{storedClaims:snap.storedClaims,facts:factsBefore?{before:factsBefore,after:factsAfter}:null});
 const violations={};
 for(const [name,sql] of Object.entries(RECONCILIATION_VALIDATION_SQL)){
  const row=await oneOf(binding,sql);
  violations[name]=row?num(row.n):null;
 }
 const competing=deriveClaims(snap.input,snap.membership).competing;
 const checks=summarizeChecks(validation);
 const ok=validation.ok&&validation.complete&&Object.values(violations).every(n=>n===0);
 return {ok,complete:validation.complete,checks,violations,competingClaims:competing.length,diagnostics:snap.diagnostics,snapshot:snap.snapshot,totals:validation.plan,factsComparison:factsBefore?'compared':'skipped'};
}

// ---- operator state files (local, outside D1; the controller's machine owns them) ----
function statePaths(stateDir){
 return {baseline:path.join(stateDir,'baseline.json'),facts:path.join(stateDir,'facts.json')};
}
function saveState(stateDir,name,value){
 const target=path.join(stateDir,name);
 fs.mkdirSync(stateDir,{recursive:true});
 const tmp=target+'.tmp';
 fs.writeFileSync(tmp,JSON.stringify(value));
 fs.renameSync(tmp,target);
}
function loadState(stateDir){
 const paths=statePaths(stateDir);
 const read=name=>fs.existsSync(paths[name])?JSON.parse(fs.readFileSync(paths[name],'utf8')):null;
 const baselineFile=read('baseline');
 return {baselinePlan:baselineFile?loadBaselinePlan(baselineFile.plan):null,baselineDiagnostics:baselineFile?.diagnostics??null,factsBefore:read('facts')};
}

// ---- execute (the testable core, like the 0058 operator) ----
export async function execute(command,{binding,ctx={track:()=>{}},params={},now=()=>new Date().toISOString(),sleep=realSleep}={}){
 const stateDir=params.stateDir??null;
 if(command==='status'){
  return {operation:'status',writes:false,writeState:'none',...await readStatus(binding)};
 }
 if(command==='validate'){
  let factsBefore=null;
  if(stateDir)factsBefore=loadState(stateDir).factsBefore;
  const out=await runValidation(binding,{factsBefore,now});
  if(!out.ok)throw stop('validation_failed',{failed:out.checks.filter(check=>!check.ok).map(check=>check.name),violations:out.violations,complete:out.complete,totals:out.totals});
  return {operation:'validate',writes:false,writeState:'none',...out};
 }
 if(command==='preflight'){
  const snap=await readSnapshot(binding,{now});
  const plan=await planReconciliation(snap.input,{membership:snap.membership,watermark:snap.watermark,revisions:snap.revisions});
  const counts={};
  for(const [name,sql] of Object.entries(RECONCILIATION_COUNT_SQL)){const row=await oneOf(binding,sql);counts[name]=row?num(row.n):null;}
  const violations={};
  for(const [name,sql] of Object.entries(RECONCILIATION_VALIDATION_SQL)){const row=await oneOf(binding,sql);violations[name]=row?num(row.n):null;}
  const competing=deriveClaims(snap.input,snap.membership).competing;
  let savedFiles=[];
  if(stateDir){
   const facts=await readFacts(binding);
   saveState(stateDir,'baseline.json',{version:RECONCILIATION_VERSION,savedAt:now(),watermark:snap.watermark,diagnostics:snap.diagnostics,plan});
   saveState(stateDir,'facts.json',facts);
   savedFiles=[path.join(stateDir,'baseline.json'),path.join(stateDir,'facts.json')];
  }
  return {operation:'preflight',writes:false,writeState:'none',operatorSha256:operatorSha256(),watermark:snap.watermark,snapshot:snap.snapshot,planSnapshot:plan.snapshot,planMembership:plan.membership,
   diagnostics:snap.diagnostics,totals:plan.totals,complete:plan.complete,counts,violations,
   competingClaims:competing.length,
   blockers:blockerSummary(plan),savedFiles:savedFiles.length?savedFiles:undefined};
 }
 // write commands: the exact-file pin is checked before any read or write
 if(params.operatorSha256!==operatorSha256())throw stop('operator_sha256_mismatch');
 if(command==='seed'){
  const out=await runSeed(binding,{at:params.at,batchSize:params.batchSize??500,ctx,sleep});
  return {operation:'seed',writes:true,writeState:'committed',operatorSha256:operatorSha256(),...out};
 }
 if(command==='run'){
  let baselinePlan=null,factsBefore=null;
  if(stateDir){
   const loaded=loadState(stateDir);
   baselinePlan=loaded.baselinePlan;factsBefore=loaded.factsBefore;
   // A baseline saved before seeding carries empty shadow facts; using it would make the lossless comparison vacuous.
   // The seeded baseline is saved by the post-seed preflight (or by this run's first snapshot), never before.
   if(loaded.baselineDiagnostics&&loaded.baselineDiagnostics.missingRecords>0)throw stop('baseline_before_seed',{missingRecords:loaded.baselineDiagnostics.missingRecords});
  }
  const onBaseline=stateDir?async(plan,facts)=>{
   saveState(stateDir,'baseline.json',{version:RECONCILIATION_VERSION,savedAt:now(),watermark:plan.watermark,diagnostics:{missingRecords:0},plan});
   saveState(stateDir,'facts.json',facts);
  }:null;
  const out=await runPasses(binding,{at:params.at,maxPasses:params.maxPasses??Infinity,baselinePlan,factsBefore,now,ctx,onBaseline});
  const result={operation:'run',writes:out.applied.length>0,writeState:out.applied.length?'committed':'none',operatorSha256:operatorSha256(),
   done:out.done,complete:out.complete,reason:out.reason??null,passes:out.passes??null,applied:out.applied,blockers:out.blockers};
  if(out.done){
   const validation=await runValidation(binding,{factsBefore:out.facts,now});
   result.validation={ok:validation.ok,complete:validation.complete,checks:validation.checks,violations:validation.violations,competingClaims:validation.competingClaims,totals:validation.totals,factsComparison:validation.factsComparison};
   if(!validation.ok)throw stop('validation_failed',{failed:validation.checks.filter(check=>!check.ok).map(check=>check.name),violations:validation.violations,applied:out.applied.length});
  }
  return result;
 }
 throw stop('unknown_command');
}

// ---- arguments ----
const OPTIONS={'--target':'target','--confirm':'confirm','--operator-sha256':'operatorSha256','--at':'at','--batch-size':'batchSize','--max-passes':'maxPasses','--state-dir':'stateDir'};
const COMMANDS=['--status','--preflight','--seed','--run','--validate'];
export function parseArgs(argv){
 const usage=()=>{throw new OperatorStop('usage',2);};
 const args=argv.slice(2);
 const commands=args.filter(arg=>COMMANDS.includes(arg));
 if(commands.length>1)usage();
 const parsed={};
 for(let index=0;index<args.length;index++){
  const arg=args[index];
  if(COMMANDS.includes(arg))continue;
  if(!OPTIONS[arg])usage();
  const next=args[index+1];
  if(next===undefined||next.startsWith('--')||parsed[OPTIONS[arg]]!==undefined)usage();
  parsed[OPTIONS[arg]]=next;index++;
 }
 const command=commands[0]?commands[0].slice(2):'status';
 const write=command==='seed'||command==='run';
 if(parsed.target===undefined){
  if(command!=='status')throw new OperatorStop('target_required',2);
  return {report:{configured:false,writes:false,writeState:'none'}};
 }
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 if(!write&&(parsed.confirm!==undefined||parsed.operatorSha256!==undefined||parsed.at!==undefined||parsed.batchSize!==undefined||parsed.maxPasses!==undefined))usage();
 if(parsed.batchSize!==undefined&&(!/^\d+$/.test(parsed.batchSize)||Number(parsed.batchSize)<1||Number(parsed.batchSize)>5000))usage();
 if(parsed.maxPasses!==undefined&&(!/^\d+$/.test(parsed.maxPasses)||Number(parsed.maxPasses)<1))usage();
 const params={...(parsed.stateDir?{stateDir:parsed.stateDir}:{})};
 if(write){
  if(parsed.confirm!==command)throw new OperatorStop('confirm',2);
  if(!/^[0-9a-f]{64}$/.test(parsed.operatorSha256||''))usage();
  if(!ISO.test(parsed.at||'')||parsed.at.length>32)usage();
  params.operatorSha256=parsed.operatorSha256;params.at=parsed.at;
  if(parsed.batchSize!==undefined)params.batchSize=Number(parsed.batchSize);
  if(parsed.maxPasses!==undefined)params.maxPasses=Number(parsed.maxPasses);
 }
 return {command,params};
}

export async function runCanonicalPersonO2Production({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null}={}){
 const ctx={writeState:'none',bookmark:null,track(state){ctx.writeState=state;}};
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  let binding,target=null;
  if(deps)({binding}=deps);
  else{
   target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw stop('account_mismatch');
   // The shared adapter keeps retries:0; pacing and the bounded READ retry live only in this operator's fetch
   // chain (pacedFetch, under accountedFetch). Write requests are paced but never retried at this layer.
   const paced=pacedFetch(fetchImpl,{sleep:deps?.sleep});
   const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:accountedFetch(paced),retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw stop('target_identity_mismatch');
   binding=exactBinding(createPublishedBinding(trackProductionWrites(adapter,{writeState:'none'})),adapter);
   if(parsed.command==='seed'||parsed.command==='run')ctx.bookmark=await readBookmark(target,paced);
  }
  const result=await execute(parsed.command,{binding,ctx,params:parsed.params,now:deps?.now,sleep:deps?.sleep});
  let after=null;
  if((parsed.command==='seed'||parsed.command==='run')&&target)try{after=await readBookmark(target,paced);}catch{after=null;}
  return {exit:0,result:{...result,...(ctx.bookmark?{bookmarkBefore:ctx.bookmark}:{}),...(after?{bookmarkAfter:after}:{})}};
 }catch(error){
  const stopError=normalize(error);
  const writeState=ctx.writeState==='committed'||ctx.writeState==='unknown'?ctx.writeState:'none';
  return {exit:stopError.exit,result:{reason:stopError.reason,writeState,writes:writeState==='committed'?true:writeState==='unknown'?null:false,...(writeState!=='none'?{retry:false}:{}),...(stopError.details&&Object.keys(stopError.details).length?{details:stopError.details}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runCanonicalPersonO2Production();
 if(result.reason)process.stderr.write(result.reason+'\n');
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
