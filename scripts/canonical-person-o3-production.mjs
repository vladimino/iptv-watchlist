#!/usr/bin/env node
// Owner-only operator of Canonical Person O3 (AIR-764, ADR 0236 decision 11 steps 6-7, ADR 0242, ADR 0253): the atomic authority
// transition. O3 flips ONE marker, canonical_person_authority.mode legacy -> canonical (generation +1), creates no claim (ADR 0242:
// claims are already a derived shadow) and pauses no writer. DORMANT until the owner's operation-specific GO: merging this file
// authorizes no production read or write. Every command except --status names --operator-sha256 (this exact file) and --proof-sha256 (the
// SQL and proof-input files this run executes: the operator import graph and the Person-relevant numbered SQL, not the whole migration
// chain). A later unrelated numbered migration does not change that digest and does not invalidate an accepted V1. A write also needs
// --confirm <command> and --at <ISO time>.
//
//   --status     strictly read-only: the authority marker, the operator pin, the proof-input pin and the consumer readiness registry.
//   --preflight  strictly read-only on production, within the approved --statement-budget (logical statements, enforced at the binding):
//                verifies the retained V1 artifact against the Controller-accepted evidence anchor, binds the supplied O2 state to the
//                manifest (both file digests and the baseline watermark), copies the artifact to a private working copy, follows the
//                causal delta (refreshWorkingCopy; schema_contract.version is recorded, not an invalidation pin). Film-only revision
//                growth is judged by the V1 consumed-projection recheck (the same digests as adjudicateAgainstProof), not as `moved`.
//                Person revision, authority/owner markers and count movement stay fail-closed. Revalidates the whole copy (O2 validation
//                and the S8 legacy/shadow checks), replays the real S7 reader and resolves every key of the delta closure (old AND new
//                side of each refresh, every touched key) against S8, and live-grounds a V1-style witness sample of that closure
//                (`selectWitnesses`, default 3 per class) with complete observation, keeping
//                prior successful observations across rounds when the local answer is unchanged. A covered fence that moved meanwhile is
//                followed again (bounded rounds). A STOP carries stopEvidence (phase, round, movedPersons/movedFilms, statements by
//                readFence vs refreshClosure vs ground). It writes a plan naming the validated watermark: the Person/Film revision
//                fingerprint, the markers, the per-table counts and the authority generation, bound to the operator digest and the
//                proof-input digest.
//   --cutover    ONE D1 batch: CAS on the authority (legacy, the planned generation), on the validated revision fingerprint (count and sum
//                per kind: every revision writer only inserts 1 or increments, none deletes or lowers a row, so equal count+sum means no
//                revision moved; pinned by the test over the writer inventory), on every other marker and every captured table count, then
//                the mode flip. A writer that committed after the validated watermark fails the batch whole: nothing is written, the
//                result is o3_cas_failed and the next step is a new --preflight, never a retry of the same plan. The post-commit readback
//                (mode/generation, fingerprint, claims) is an observation under natural writers, not part of the atomic proof.
//   --rollback   ONE D1 batch: canonical -> legacy (generation +1) under a CAS on the generation it names, its own owner-approved operation.
//                The runtime writers keep the legacy rows and the shadow in the same batch, so their post-switch writes stay visible to the
//                legacy readers; the shadow-only writers stay dormant (see CONSUMERS).
//
// Every in-flight writer batch asserts the authority mode/generation it read, so a batch planned before the flip fails closed after it
// and re-reads; no blanket writer pause and no Film pause. Code rollback does not revert D1. See
// docs/runbooks/canonical-person-reconciliation.md.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createD1Adapter} from './d1-adapter.mjs';
import {createPublishedBinding,normalize,OperatorStop,PRODUCTION_ACCOUNT_ID,PRODUCTION_DATABASE_ID,PRODUCTION_DATABASE_NAME,productionTarget,trackProductionWrites} from './published-epg-production.mjs';
import {accountedFetch,exactBinding} from './identity-evidence-writer-production.mjs';
import {pacedFetch,readFacts,readSnapshot,runValidation} from './canonical-person-o2-production.mjs';
import {DEFAULT_WITNESSES_PER_CLASS,EXTRACT_TABLES,counted,coveredFenceMoved,fenceDiff,filmsWithChangedProjection,ground,holdersOf,loadO2State,personRelevantMigrationFiles,readFence,readLegacyInput,readOnlyFetch,replayHolder,selectWitnesses} from './canonical-person-v1-parity.mjs';
import {RetainedRefusal,currentCompatibility,discardWorkingCopy,openWorkingCopy,refreshWorkingCopy} from './canonical-person-v1-retained.mjs';
import {d1Standin} from '../tests/d1-standin.mjs';
import {nativeKeyOf,stableJson,validKey} from '../src/canonical-person-key.js';
import {fenced} from '../src/canonical-mutations.js';
import {PERSON_ALIAS_CAP,PERSON_KEY_CAP,PERSON_RECORD_CAP,PERSON_REDIRECT_CAP,resolvePersonByKey} from '../src/canonical-person-reader.js';
import {claimMapOf,deriveClaims,membershipDigest,RECONCILIATION_CLAIMS_SQL,snapshotDigest} from '../src/domain/canonical-person-reconciliation.js';
import {compareParity} from '../src/domain/canonical-person-parity.js';

const ROOT=path.resolve(fileURLToPath(new URL('..',import.meta.url)));
export const OPERATOR_PATH=path.join(ROOT,'scripts/canonical-person-o3-production.mjs');
const sha256=value=>createHash('sha256').update(value).digest('hex');
export const operatorSha256=(bytes=fs.readFileSync(OPERATOR_PATH))=>sha256(bytes);
export const O3_CONTRACT='canonical-person-o3-plan/2';
const LOCAL_FROM=/\b(?:import|export)\b[^;]*?\bfrom\s+['"]([^'"]+)['"]/g;
const LOCAL_SIDE=/\bimport\s+['"]([^'"]+)['"]/g;
const LOCAL_DYNAMIC=/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
function localSpecs(text){
 const specs=[];
 for(const match of text.matchAll(LOCAL_FROM))specs.push(match[1]);
 for(const match of text.matchAll(LOCAL_SIDE))specs.push(match[1]);
 for(const match of text.matchAll(LOCAL_DYNAMIC))specs.push(match[1]);
 return specs.filter(spec=>spec.startsWith('.'));
}
function resolveLocal(fromRel,spec){
 const resolved=path.normalize(path.join(path.dirname(fromRel),spec));
 if(resolved.startsWith('..'))throw stop('proof_input_unreadable',{path:resolved});
 return resolved;
}
// The files this operator actually executes: its local import graph, plus the numbered SQL that defines the V1/O3 Person
// schema objects. Unrelated later files in the numbered chain are outside the digest.
export function proofInputFiles({root=ROOT}={}){
 const seen=new Set(),queue=['scripts/canonical-person-o3-production.mjs'];
 while(queue.length){
  const rel=queue.shift();
  if(seen.has(rel))continue;
  const abs=path.join(root,rel);
  let text;
  try{text=fs.readFileSync(abs,'utf8');}catch{throw stop('proof_input_unreadable',{path:rel});}
  seen.add(rel);
  for(const spec of localSpecs(text))queue.push(resolveLocal(rel,spec));
 }
 let relevant;
 try{relevant=personRelevantMigrationFiles({root});}
 catch{throw stop('proof_input_unreadable',{path:'migrations'});}
 if(!relevant.length)throw stop('proof_input_unreadable',{path:'migrations'});
 for(const rel of relevant)seen.add(rel);
 return [...seen].sort();
}
export function proofSha256({root=ROOT,files=proofInputFiles({root})}={}){
 const hash=createHash('sha256');
 for(const rel of files){
  let bytes;
  try{bytes=fs.readFileSync(path.join(root,rel));}catch{throw stop('proof_input_unreadable',{path:rel});}
  hash.update(rel+'\0'+sha256(bytes)+'\0');
 }
 return hash.digest('hex');
}
export const DEFAULT_MAX_ROUNDS=3;
const stop=(reason,details)=>new OperatorStop(reason,1,details);
const HEX64=/^[0-9a-f]{64}$/,HEX40=/^[0-9a-f]{40}$/,ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const rowsOf=async(binding,text,params=[])=>(await binding.prepare(text).bind(...params).all()).results;

// ---- consumer readiness: what the flip activates, and whether it is wired to act on it ----
// The mode is read by the Person writers (each batch asserts the mode/generation it read) and by the 0058 second-owner triggers. A consumer that
// should switch with the authority but does not read it would leave the legacy answer in place after O3; the cutover refuses until every entry is
// ready. tests/canonical-person-o3-production.mjs pins this registry against the code (a newly wired reader must update it).
export const CONSUMERS=Object.freeze([
 Object.freeze({id:'person_writers',kind:'writer',ready:true,basis:'the runtime Person/credit writers (mutatePerson, mutateFilm, mergeFilms, recordPersonState of src/canonical-mutations.js and src/canonical-person-state.js) write the legacy rows and the shadow in ONE batch that asserts the authority mode/generation it read, so a post-switch write is visible to the legacy readers after a rollback'}),
 Object.freeze({id:'shadow_only_writers_dormant',kind:'writer',ready:true,basis:'the shadow-only writers (writeRecordEvidence, mergePersons, splitPerson, rejectKeyRow, reverseKeyRowRejection) have no legacy projection; in the Worker they are reachable through the Person Enrichment lane, the owner commands and the AIR-1013 name link of the C1 credits step (ADR 0276, canonical Person mode only), so a return to legacy authority does not carry what they wrote; the exact GO confirms the lane scope and these callers live'}),
 Object.freeze({id:'claim_enforcement',kind:'schema',ready:true,basis:'migration 0058 second-owner and duplicate-native triggers are gated on mode=canonical; claims already exist as the derived shadow, none is created at the flip'}),
 Object.freeze({id:'person_reader',kind:'reader',ready:true,basis:'ADR 0236 decisions 9 and 11.6: the canonical Person readers switch at O3 (Finds actor/director filter, watchlist grid behind redirects). src/canonical-person-reader.js (S7) is imported by src/canonical-catalog-reader.js and src/person-enrichment-lane.js. The retained D1 Person identity route (catalog-d1.js via CanonicalCatalogReader.canonicalPersonRead) branches on canonical_person_authority.mode before any S7 call: canonical mode reads the holder, members, name, keys and filmography through readCanonicalPerson and a traversed readPersonFilmography; a retired Film on that filmography falls back to the distinct-Film seek and is reported as retired_film_withheld. Legacy mode keeps the current identity neighborhood and reads no shadow row. Wired by mode as well: the shared credit selection CREDIT_SELECTION_SQL (Film page, FilmAggregate; effective credits in the decision 1 order, names through the shared policy); admin people dictionaries (PEOPLE_SQL; the inactive canonical arm reads no shadow row); GET /api/programme and GET /api/watchlist embedded cast; Finds actor and director filters; prediction model input; similar overlap. Migration 0080 (film_person_credit_record_by_rank) is applied. The S7 retired-Film credit invariant is proven: a real mergeFilms then readPersonFilmography serves the survivor once in both roles and leaves no retired credit (tests/canonical-person-writers-shadow.mjs); a credit left on a retired id still fails closed (tests/canonical-person-reader.mjs). The readiness boolean is not the serving switch: GET routes follow canonical_person_authority mode. The production-shaped peak-memory gate is closed on the owner criterion that the sampled accounted floor is below 128 MB; the maximum peakAccountedMiB on the 19 Dec 2026 matrix is 125.3 and all 13 cells are below 128. That sampled floor is not the in-request isolate peak, and committed heap was above 128. G8 independent acceptance PASS is recorded for the Predictions credits contract; canonical prediction reads no longer fail-close every Film as canonical_signature_unresolved. person_reader is ready. This registry does not flip canonical_person_authority and does not authorize cutover.'}),
]);
export function consumerReadiness(consumers=CONSUMERS){
 const blockers=consumers.filter(item=>item.ready!==true).map(item=>({id:item.id,kind:item.kind,basis:item.basis}));
 return {ready:blockers.length===0,consumers:consumers.map(({id,kind,ready})=>({id,kind,ready:ready===true})),blockers};
}

// ---- the validated watermark and its SQL CAS ----
export async function readAuthority(binding){
 const rows=await rowsOf(binding,'SELECT mode,generation FROM canonical_person_authority WHERE id=1');
 if(rows.length!==1)throw stop('o3_authority_unreadable');
 return {mode:rows[0].mode,generation:Number(rows[0].generation)};
}
export function fingerprintOf(fence){
 const of=map=>{let n=0,s=0;for(const value of Object.values(map)){n++;s+=value;}if(!Number.isSafeInteger(s))throw stop('o3_fingerprint_overflow');return {n,s};};
 return {person:of(fence.revisions.person),film:of(fence.revisions.film)};
}
const FINGERPRINT_SQL="SELECT kind,COUNT(*) AS n,COALESCE(SUM(revision),0) AS s FROM canonical_revision WHERE kind IN ('person','film') GROUP BY kind";
export async function readFingerprint(binding){
 const out={person:{n:0,s:0},film:{n:0,s:0}};
 for(const row of await rowsOf(binding,FINGERPRINT_SQL))out[row.kind]={n:Number(row.n),s:Number(row.s)};
 return out;
}
const countSql=spec=>'(SELECT COUNT(*) FROM '+spec.name+(spec.where?' WHERE '+spec.where:'')+')=?';
// Every marker except the one O3 changes, compared with what the plan validated (row equality of the exact marker rows the fence reads).
function markerAssertions(markers){
 const out=[];
 const fpa=markers.filmPerson?.[0],fpb=markers.filmBaseline?.[0],own=markers.owner?.[0],sc=markers.schemaContract?.[0];
 if(!fpa||!fpb||!own||!sc)throw stop('o3_plan_markers_incomplete');
 out.push(["EXISTS (SELECT 1 FROM film_person_authority WHERE id=1 AND mode IS ? AND cutover IS ? AND generation IS ?)",[fpa.mode,fpa.cutover,fpa.generation]]);
 out.push(["EXISTS (SELECT 1 FROM film_person_baseline WHERE id=1 AND state IS ? AND reference IS ? AND updated_at IS ?)",[fpb.state,fpb.reference,fpb.updated_at]]);
 out.push(["EXISTS (SELECT 1 FROM owner_review_authority WHERE id=1 AND mode IS ? AND generation IS ? AND writes IS ?)",[own.mode,own.generation,own.writes]]);
 out.push(["EXISTS (SELECT 1 FROM schema_contract WHERE id=1 AND version IS ?)",[sc.version]]);
 return out;
}
export function cutoverStatements(plan,{at}){
 const v=plan.validated,g=plan.authority.generation;
 const conditions=[
  ["EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND mode='legacy' AND generation=?)",[g]],
  ["(SELECT COUNT(*) FROM canonical_revision WHERE kind='person')=? AND (SELECT COALESCE(SUM(revision),0) FROM canonical_revision WHERE kind='person')=?",[v.fingerprint.person.n,v.fingerprint.person.s]],
  ["(SELECT COUNT(*) FROM canonical_revision WHERE kind='film')=? AND (SELECT COALESCE(SUM(revision),0) FROM canonical_revision WHERE kind='film')=?",[v.fingerprint.film.n,v.fingerprint.film.s]],
  ...markerAssertions(v.markers),
  ...EXTRACT_TABLES.map(spec=>[countSql(spec),[v.counts[spec.name]]]),
 ];
 return [
  ...conditions.map(([condition,params])=>[fenced.assertSql(condition),params]),
  ["UPDATE canonical_person_authority SET mode='canonical',generation=generation+1,updated_at=? WHERE id=1 AND mode='legacy' AND generation=?",[at,g]],
  [fenced.assertSql('changes()=1'),[]],
 ];
}
export function rollbackStatements({expectedGeneration,at}){
 return [
  [fenced.assertSql("EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND mode='canonical' AND generation=?)"),[expectedGeneration]],
  ["UPDATE canonical_person_authority SET mode='legacy',generation=generation+1,updated_at=? WHERE id=1 AND mode='canonical' AND generation=?",[at,expectedGeneration]],
  [fenced.assertSql('changes()=1'),[]],
 ];
}

// ---- the delta closure: the OLD side (the copy before a refresh) and the NEW side (after it) ----
// A moved Person/Film reaches: its holder (through redirects), the holders of the records whose id it is or that it holds, every holder credited on a moved Film (both credit
// tables) and every key of every record those holders hold (native, evidence, claim). Read on both sides, so a credit removed from a Film, a record that left a holder or a
// retired holder still names what it affected; then every key whose claim changed anywhere, and every holder that now holds evidence of a touched key (a competing or
// unclaimed key whose state moved without any claim before or after included).
const listParam=values=>JSON.stringify([...values]);
const IN_LIST='(SELECT value FROM json_each(?))';
async function holderIndex(db){
 const holderIds=new Set((await rowsOf(db,'SELECT DISTINCT person_id FROM person_record')).map(row=>row.person_id));
 const redirect=new Map((await rowsOf(db,'SELECT from_id,to_person_id FROM person_redirect')).map(row=>[row.from_id,row.to_person_id]));
 return id=>{let current=id;for(let hop=0;hop<9&&!holderIds.has(current)&&redirect.has(current);hop++)current=redirect.get(current);return holderIds.has(current)?current:null;};
}
export async function closureOf(db,{persons,films}){
 const P=listParam(new Set(persons)),F=listParam(new Set(films));
 const holderOf=await holderIndex(db);
 const ids=new Set(),keys=new Set();
 for(const id of persons)ids.add(id);
 for(const row of await rowsOf(db,'SELECT person_id FROM person_record WHERE record_id IN '+IN_LIST+' OR person_id IN '+IN_LIST,[P,P]))ids.add(row.person_id);
 for(const row of await rowsOf(db,'SELECT DISTINCT r.person_id AS person_id FROM film_person_credit_record c JOIN person_record r ON r.record_id=c.record_id WHERE c.film_id IN '+IN_LIST,[F]))ids.add(row.person_id);
 for(const row of await rowsOf(db,'SELECT DISTINCT person_id FROM film_person_credit WHERE film_id IN '+IN_LIST,[F]))ids.add(row.person_id);
 const holders=new Set([...ids].map(holderOf).filter(Boolean));
 const H=listParam(holders);
 for(const row of await rowsOf(db,'SELECT record_id FROM person_record WHERE person_id IN '+IN_LIST,[H])){const key=nativeKeyOf(row.record_id);if(key)keys.add(key.scheme+':'+key.value);}
 for(const row of await rowsOf(db,'SELECT e.scheme,e.value FROM person_record_external_id e JOIN person_record r ON r.record_id=e.record_id WHERE r.person_id IN '+IN_LIST,[H]))keys.add(row.scheme+':'+row.value);
 for(const row of await rowsOf(db,'SELECT scheme,value FROM person_key_claim WHERE person_id IN '+IN_LIST,[H]))keys.add(row.scheme+':'+row.value);
 return {ids:new Set([...ids,...holders]),keys};
}
// The accumulated closure mapped onto the CURRENT copy: holders that exist now (a retired id follows its redirect), the retired ids nothing holds, and the keys.
export async function currentClosure(db,acc,claimsBefore){
 const holderOf=await holderIndex(db);
 const keys=new Set(acc.keys);
 const claimsAfter=claimMapOf(await rowsOf(db,RECONCILIATION_CLAIMS_SQL));
 const ids=new Set(acc.ids);
 for(const token of new Set([...Object.keys(claimsBefore),...Object.keys(claimsAfter)])){
  if(claimsBefore[token]===claimsAfter[token])continue;
  keys.add(token);
  for(const id of [claimsBefore[token],claimsAfter[token]])if(id)ids.add(id);
 }
 const holders=new Set(),retired=[];
 for(const id of ids){const holder=holderOf(id);if(holder)holders.add(holder);else retired.push(id);}
 for(const row of await rowsOf(db,"SELECT DISTINCT r.person_id AS person_id FROM person_record_external_id e JOIN person_record r ON r.record_id=e.record_id WHERE (e.scheme||':'||e.value) IN "+IN_LIST,[listParam(keys)]))holders.add(row.person_id);
 for(const row of await rowsOf(db,'SELECT record_id,person_id FROM person_record'))if(keys.has((nativeKeyOf(row.record_id)??{}).scheme+':'+(nativeKeyOf(row.record_id)??{}).value))holders.add(row.person_id);
 const formerIds=(await rowsOf(db,'SELECT from_id,to_person_id FROM person_redirect WHERE to_person_id IN '+IN_LIST+' ORDER BY from_id',[listParam(holders)])).map(row=>({fromId:row.from_id,toId:row.to_person_id}));
 return {holders:[...holders].sort(),keys:[...keys].sort(),retired:retired.sort(),formerIds};
}
async function holderCounts(db,holders){
 const counts=new Map();
 for(const id of holders){
  const [films]=await rowsOf(db,'SELECT COUNT(DISTINCT c.film_id) AS n FROM film_person_credit_record c JOIN person_record r ON r.record_id=c.record_id WHERE r.person_id=?',[id]);
  const [aliases]=await rowsOf(db,'SELECT COUNT(*) AS n FROM person_record_alias a JOIN person_record r ON r.record_id=a.record_id WHERE r.person_id=?',[id]);
  counts.set(id,{films:Number(films.n),aliases:Number(aliases.n)});
 }
 return counts;
}
const tokenKey=token=>{const at=token.indexOf(':');return {scheme:token.slice(0,at),value:token.slice(at+1)};};
const closureIsEmpty=closure=>closure.holders.length===0&&closure.formerIds.length===0&&closure.keys.length===0;
// Live grounding of O3 is the V1 sample rule, not a census of the closure. The candidate pool is restricted to the
// current closure (holders, their former ids, valid keys). Missing shapes are reported and not invented beyond
// `selectWitnesses` itself. An empty closure keeps the retained V1 grounding; a non-empty closure with no selected
// witness cannot pass.
export async function selectClosureWitnesses(db,closure,{now=()=>new Date().toISOString(),perClass=DEFAULT_WITNESSES_PER_CLASS}={}){
 if(closureIsEmpty(closure))return {selected:[],coverage:{},missingShapes:[],perClass};
 const snap=await readSnapshot(db,{now});
 const holderSet=new Set(closure.holders);
 const keySet=new Set(closure.keys.filter(token=>{const key=tokenKey(token);return validKey(key.scheme,key.value);}));
 const membership={};
 for(const [recordId,holder] of Object.entries(snap.membership))if(holderSet.has(holder))membership[recordId]=holder;
 const filmCounts=new Map(),aliasCounts=new Map(),keyCounts=new Map(),capped=[];
 const perHolder=new Map();
 for(const credit of snap.input.credits){
  const holder=snap.membership[credit.personId]??credit.personId;
  if(!holderSet.has(holder))continue;
  if(!perHolder.has(holder))perHolder.set(holder,new Set());
  perHolder.get(holder).add(credit.filmId);
 }
 for(const [holder,films] of perHolder)filmCounts.set(holder,films.size);
 for(const person of snap.input.persons){
  const holder=snap.membership[person.id]??person.id;
  if(!holderSet.has(holder))continue;
  aliasCounts.set(holder,(aliasCounts.get(holder)??0)+(person.aliases?.length??0));
 }
 for(const row of snap.input.externalIds){
  const holder=snap.membership[row.recordId]??row.recordId;
  if(!holderSet.has(holder))continue;
  keyCounts.set(holder,(keyCounts.get(holder)??0)+1);
 }
 const redirects=closure.formerIds.map(row=>({fromId:row.fromId,toId:row.toId}));
 const formerCounts=new Map();
 for(const row of redirects)formerCounts.set(row.toId,(formerCounts.get(row.toId)??0)+1);
 const cohort=holdersOf(membership);
 for(const id of cohort.all)if(cohort.sizes.get(id)>PERSON_RECORD_CAP||(keyCounts.get(id)??0)>PERSON_KEY_CAP||(formerCounts.get(id)??0)>PERSON_REDIRECT_CAP||(aliasCounts.get(id)??0)>PERSON_ALIAS_CAP)capped.push(id);
 const claims={};
 for(const [token,holder] of Object.entries(snap.storedClaims))if(keySet.has(token))claims[token]=holder;
 const competing=deriveClaims(snap.input,snap.membership).competing.filter(item=>keySet.has(item.key));
 const plan=selectWitnesses({membership,filmCounts,aliasCounts,capped,redirects,claims,competing,perClass});
 const allowed=new Set([...closure.holders,...redirects.map(row=>row.fromId),...keySet]);
 const selected=plan.selected.filter(witness=>witness.class==='unknown_key'||allowed.has(witness.id));
 return {selected,coverage:plan.coverage,missingShapes:plan.missingShapes,perClass};
}

// ---- the scoped S8 comparison: the whole working copy for every non-reader check, the reader on the closure ----
// The legacy/shadow checks of compareParity (grouping, credits, aliases, redirects, claims parity, lossless facts against the O2 facts) run over the whole copy (local, no
// production request). The reader is replayed for every closure holder (complete traversal; a cut page is incomplete) and every closure key is resolved; holders outside the
// closure keep the retained V1 proof, so their missing reader coverage is the only finding excused. Anything else incomplete, a loss or a regression refuses.
async function scopedParity({db,o2,closure,replay,resolveKey,now}){
 const snap=await readSnapshot(db,{now});
 const legacyInput=await readLegacyInput(db,snap);
 const factsAfter=await readFacts(db);
 const redirects=(await rowsOf(db,'SELECT from_id,to_person_id FROM person_redirect ORDER BY from_id')).map(row=>({fromId:row.from_id,toId:row.to_person_id}));
 const env={DB:db};
 const persons=[],unserved=[];
 for(const id of closure.holders){const out=await replay(env,id);if(out.unserved)unserved.push(out.unserved);else persons.push(out.snapshot);}
 if(unserved.length)throw stop('o3_reader_unserved',{count:unserved.length,sample:unserved.slice(0,20)});
 const probes=[],expectedKeys=[];
 for(const token of closure.keys){const key=tokenKey(token);if(validKey(key.scheme,key.value)){expectedKeys.push(token);probes.push(await resolveKey(env,key));}}
 const report=await compareParity({input:snap.input,membership:snap.membership,storedClaims:snap.storedClaims,legacyInput,facts:{before:o2.factsBefore,after:factsAfter},redirects,reader:{persons,keys:probes,expectedKeys},
  snapshot:{digest:await snapshotDigest(snap.input),membershipDigest:await membershipDigest(snap.input,snap.membership)},baseline:o2.baselinePlan,revisions:snap.revisions});
 const scope=new Set(closure.holders);
 const excused=finding=>finding.kind==='reader_coverage_missing'&&!scope.has(finding.personId);
 // Owner decision 2026-12-14: a missing or historically changed fact is a gap for the existing seed, not an O3 stop. A wrong reader answer, a structural mismatch and an incomplete reader stay blocking.
 const completeness=report.findings.filter(finding=>!o3FindingBlocks(finding)&&(finding.kind==='validation_failed'||O3_COMPLETENESS_KINDS.has(finding.kind)));
 const blocking=report.findings.filter(finding=>o3FindingBlocks(finding)&&!excused(finding));
 const structuralFailed=report.findings.filter(finding=>finding.kind==='validation_failed'&&o3CheckBlocks(finding.check,finding.detail)).map(finding=>finding.check);
 const passed=report.complete===true&&report.legacy.supplied&&report.snapshot.match===true&&structuralFailed.length===0&&blocking.length===0;
 const summary={passed,readerHolders:persons.length,keyProbes:probes.length,findings:report.summary,failed:structuralFailed,completenessKinds:[...new Set(completeness.map(finding=>finding.kind))],completeness:completeness.slice(0,20).map(({kind,class:c,personId,filmId,recordId})=>({kind,class:c,personId:personId??null,filmId:filmId??null,recordId:recordId??null})),completenessCount:completeness.length,blocking:blocking.slice(0,20).map(({kind,class:c,personId,key,filmId})=>({kind,class:c,personId:personId??null,key:key??null,filmId:filmId??null})),blockingCount:blocking.length};
 if(!passed)throw stop('o3_parity_failed',summary);
 return summary;
}

// Historical completeness against the pinned O2 facts, and a legacy row the existing seed can still admit. Neither stops O3.
// Claims that name the wrong owner, and every validation-SQL violation, still do.
const O3_INFORMATIONAL_CHECKS=new Set(['lossless_facts','every_record_has_one_person']);
const O3_COMPLETENESS_KINDS=new Set(['facts_not_lossless','credit_missing_in_shadow','alias_missing_in_shadow','credit_for_unmapped_record','legacy_record_missing_in_shadow','legacy_record_unmapped']);
// A loss/regression/incomplete finding stops O3 unless it is one of the seed gaps above. Reader coverage outside the closure is excused by the caller.
export function o3FindingBlocks(finding){
 if(!finding||!['loss','regression','incomplete'].includes(finding.class))return false;
 if(finding.kind==='validation_failed')return o3CheckBlocks(finding.check,finding.detail);
 return !O3_COMPLETENESS_KINDS.has(finding.kind);
}
// One rule for both the O2 validation summary and the parity findings: a missing fact or a missing claim is a seed gap; a wrong or extra owner is not.
export function o3CheckBlocks(name,detail){
 if(O3_INFORMATIONAL_CHECKS.has(name))return false;
 if(name==='claims_parity'&&detail&&!detail.wrong?.length&&!detail.extra?.length)return false;
 return true;
}
function o3StructuralFailures(checked){
 return checked.checks.filter(check=>!check.ok&&o3CheckBlocks(check.name,check.detail)).map(check=>check.name);
}

// ---- preflight (read-only on production) ----
// `statementBudget` is the approved envelope of LOGICAL production statements for the whole preflight (fences, closure refreshes, whole-table reads, grounding), enforced at the
// binding BEFORE each statement, exactly as the V1 runner enforces its envelope: exhausting it is `o3_budget_exhausted` (or the refresh's `reconcile_budget_exhausted`), a cost
// stop, never an integrity finding. There is no entity-count threshold: the whole required closure is validated and replayed locally, the live grounding is a V1-style sample
// of that closure, or the budget stops the run.
export async function preflight({live,retained,o2,workDir,statementBudget,consumers=CONSUMERS,maxRounds=DEFAULT_MAX_ROUNDS,now=()=>new Date().toISOString(),sleep,progress=()=>{},replay=replayHolder,resolveKey=resolvePersonByKey,selectWitnessesForClosure=selectClosureWitnesses,pins={}}){
 if(!Number.isSafeInteger(statementBudget)||statementBudget<1)throw stop('o3_budget_required');
 const prod=counted(live);
 const trail={phase:'readFence',round:0,movedPersons:0,movedFilms:0};
 const stopEvidenceOf=()=>{
  const by=prod.counts.byPhase??{};
  return {phase:trail.phase,round:trail.round,movedPersons:trail.movedPersons,movedFilms:trail.movedFilms,
   statements:{readFence:by.readFence??0,refreshClosure:by.refreshClosure??0,ground:by.ground??0}};
 };
 const attachStop=error=>{
  if(error&&typeof error==='object'&&error.name==='OperatorStop')error.stopEvidence??=stopEvidenceOf();
  return error;
 };
 const setPhase=name=>{trail.phase=name;prod.counts.phase=name;};
 prod.counts.guard=()=>{if(prod.counts.statements+1>statementBudget)throw attachStop(stop('o3_budget_exhausted',{statements:prod.counts.statements,limit:statementBudget,enforcedAt:'binding'}));};
 const budget={spent:()=>prod.counts.statements,limit:statementBudget,setPhase};
 try{
  setPhase('readFence');
  const authority=await readAuthority(prod.binding);
  if(authority.mode!=='legacy')throw stop('o3_authority_not_legacy',{mode:authority.mode,generation:authority.generation});
  let working;
  try{working=await openWorkingCopy({dir:retained.dir,workDir,acceptedEvidenceSha256:retained.acceptedEvidenceSha256,reportFile:retained.reportFile,expected:retained.expected});}
  catch(error){if(error instanceof RetainedRefusal)throw stop(error.reason,error.details);throw error;}
  try{
   // the O2 state must be the exact one the retained V1 proved against (both file digests and the baseline watermark of the manifest), before any refresh or validation
   const pinned=working.body.o2??{};
   for(const field of ['baselineFileSha256','factsFileSha256'])if(o2[field]!==pinned[field])throw stop('o3_o2_state_mismatch',{field});
   if(stableJson(o2.baselineWatermark??null)!==stableJson(pinned.baselineWatermark??null))throw stop('o3_o2_state_mismatch',{field:'baselineWatermark'});
   const claimsBefore=claimMapOf(await rowsOf(working.db,RECONCILIATION_CLAIMS_SQL));
   const acc={ids:new Set(),keys:new Set()};
   const touched={persons:new Set(),films:new Set()};
   const beforeFile=path.join(working.workDir,'before-refresh.sqlite');
   const rounds=[];
   let validation,closure,parity,grounded,sample;
   let prior=new Map();
   for(let round=1;;round++){
    trail.round=round;
    if(round>maxRounds)throw stop('o3_delta_not_converged',{rounds});
    setPhase('readFence');
    const fresh=await readFence(prod.binding,{now});
    const incoming=fenceDiff(working.reflected,fresh);
    trail.movedPersons=incoming.movedPersons.length;trail.movedFilms=incoming.movedFilms.length;
    fs.copyFileSync(working.file,beforeFile);
    let refreshed;
    try{
     setPhase('refreshClosure');
     refreshed=await refreshWorkingCopy({live:prod.binding,working,freshFence:fresh,now,budget,reason:'o3_delta_moved',filmFollow:'projection'});
    }
    catch(error){if(error instanceof RetainedRefusal)throw stop(error.reason,error.details);throw error;}
    if(refreshed.touched.persons.length||refreshed.touched.films.length){
     for(const side of [d1Standin(beforeFile),working.db]){
      const part=await closureOf(side,refreshed.touched);
      for(const id of part.ids)acc.ids.add(id);
      for(const token of part.keys)acc.keys.add(token);
     }
    }
    fs.rmSync(beforeFile,{force:true});
    for(const id of refreshed.touched.persons)touched.persons.add(id);
    for(const id of refreshed.touched.films)touched.films.add(id);
    // the whole working copy: structural O2 checks and validation SQL stop O3; historical losslessness is reported and does not
    const checked=await runValidation(working.db,{factsBefore:o2.factsBefore,now});
    const failed=o3StructuralFailures(checked);
    const violationsFail=Object.entries(checked.violations).filter(([,n])=>n!==0).map(([name])=>name);
    const lossless=checked.checks.find(check=>check.name==='lossless_facts')??null;
    validation={ok:failed.length===0&&violationsFail.length===0&&checked.complete,complete:checked.complete,failed:[...failed,...violationsFail],violations:checked.violations,competingClaims:checked.competingClaims,factsComparison:lossless?{informational:true,ok:lossless.ok,detail:lossless.detail}:checked.factsComparison};
    if(!validation.ok)throw stop('o3_validation_failed',validation);
    closure=await currentClosure(working.db,acc,claimsBefore);
    parity=await scopedParity({db:working.db,o2,closure,replay,resolveKey,now});
    const counts=await holderCounts(working.db,closure.holders);
    for(const row of closure.formerIds)counts.set(row.fromId,counts.get(row.toId)??{});
    sample=closureIsEmpty(closure)?{selected:[],coverage:{},missingShapes:[],perClass:DEFAULT_WITNESSES_PER_CLASS}:await selectWitnessesForClosure(working.db,closure,{now,perClass:DEFAULT_WITNESSES_PER_CLASS});
    if(!closureIsEmpty(closure)&&sample.selected.length===0)throw stop('o3_grounding_failed',{reason:'empty_sample',missingShapes:sample.missingShapes??[]});
    setPhase('ground');
    grounded=sample.selected.length?await ground({live:prod.binding,replica:working.db,witnesses:sample.selected,counts,sleep,progress,prior,pass:round}):null;
    if(grounded)prior=new Map(grounded.records.map(record=>[record.key,record]));
    if(grounded&&(grounded.failures.length||grounded.observed.observed!==grounded.observed.attempted||grounded.observed.attempted===0))
     throw stop('o3_grounding_failed',{failures:grounded.failures.slice(0,20).map(({class:c,id,call,reason})=>({class:c,id,call,reason})),count:grounded.failures.length,attempted:grounded.observed.attempted,observed:grounded.observed.observed});
    setPhase('readFence');
    const closing=await readFence(prod.binding,{now});
    const diff=fenceDiff(working.reflected,closing);
    trail.movedPersons=diff.movedPersons.length;trail.movedFilms=diff.movedFilms.length;
    if(diff.markersMoved)throw stop('retained_authority_moved',{markers:diff.movedMarkers});
    let closingMoved=coveredFenceMoved(diff);
    let relevantFilms=[];
    if(!closingMoved&&diff.movedFilms.length){
     relevantFilms=await filmsWithChangedProjection(prod.binding,working.db,diff.movedFilms);
     closingMoved=relevantFilms.length>0;
    }
    rounds.push({round,changed:refreshed.changed,touchedPersons:refreshed.touched.persons.length,touchedFilms:refreshed.touched.films.length,closureHolders:closure.holders.length,closureKeys:closure.keys.length,witnessCalls:grounded?grounded.observed.attempted:0,witnessRetained:grounded?grounded.observed.retained:0,statementsSpent:budget.spent(),closingMoved,movedPersons:diff.movedPersons.length,movedFilms:diff.movedFilms.length,relevantFilms:relevantFilms.length});
    if(!closingMoved){
     working.reflected=structuredClone(closing);
     break;
    }
   }
   const fence=working.reflected;
   const personAuthority=fence.markers.personAuthority?.[0];
   if(!personAuthority||personAuthority.mode!=='legacy'||Number(personAuthority.generation)!==authority.generation)throw stop('o3_authority_moved');
   const plan={
    contract:O3_CONTRACT,operatorSha256:operatorSha256(),proofSha256:pins.proofSha256??null,
    retained:{evidenceSha256:working.evidenceSha256,manifestBodySha256:working.manifestBodySha256,fileSha256:working.fileSha256},
    o2:{baselineFileSha256:o2.baselineFileSha256,factsFileSha256:o2.factsFileSha256},
    authority:{mode:'legacy',generation:authority.generation},
    validated:{at:fence.at,fingerprint:fingerprintOf(fence),personDigest:fence.personDigest,filmDigest:fence.filmDigest,markersDigest:fence.markersDigest,countsDigest:fence.countsDigest,markers:fence.markers,counts:fence.counts},
    delta:{rounds,touchedPersons:touched.persons.size,touchedFilms:touched.films.size,holders:closure.holders,keys:closure.keys,retired:closure.retired,formerIds:closure.formerIds.length},
    validation,parity,
    grounding:grounded?{calls:grounded.observed.attempted,observed:grounded.observed.observed,failures:0,complete:true,recordsSha256:sha256(stableJson(grounded.records)),sample:true,perClass:sample?.perClass??DEFAULT_WITNESSES_PER_CLASS,coverage:sample?.coverage??{},missingShapes:sample?.missingShapes??[],witnesses:sample?.selected??[]}:{calls:0,observed:0,failures:0,complete:true,note:'empty closure: nothing moved since the retained V1, its grounding stands'},
    budget:{limit:statementBudget,spent:budget.spent()},
    consumers:consumerReadiness(consumers),
   };
   return {operation:'preflight',writes:false,writeState:'none',production:{logicalStatements:prod.counts.statements,rowsRead:prod.counts.rows,writes:0},plan,planSha256:sha256(stableJson(plan))};
  }finally{discardWorkingCopy(working);}
 }catch(error){throw attachStop(prod.counts.guardStop??error);}
}

// ---- cutover and rollback (one batch each) ----
function validatePlan(plan,planSha256){
 if(!HEX64.test(planSha256||'')||sha256(stableJson(plan))!==planSha256)throw stop('o3_plan_digest_mismatch');
 if(plan?.contract!==O3_CONTRACT)throw stop('o3_plan_contract_incompatible');
 if(plan.operatorSha256!==operatorSha256())throw stop('o3_plan_operator_mismatch');
 if(!HEX64.test(plan.proofSha256||''))throw stop('o3_plan_invalid',{field:'proofSha256'});
 if(plan.proofSha256!==proofSha256())throw stop('o3_plan_proof_mismatch',{plan:plan.proofSha256,running:proofSha256()});
 if(plan.authority?.mode!=='legacy'||!Number.isSafeInteger(plan.authority?.generation))throw stop('o3_plan_invalid',{field:'authority'});
 if(plan.validation?.ok!==true||plan.parity?.passed!==true||plan.grounding?.failures!==0||plan.grounding?.complete!==true)throw stop('o3_plan_invalid',{field:'validation'});
 for(const spec of EXTRACT_TABLES)if(!Number.isSafeInteger(plan.validated?.counts?.[spec.name]))throw stop('o3_plan_invalid',{field:'counts'});
 return plan;
}
const casFailed=error=>/CHECK constraint failed|film_person_cas/i.test(String(error?.message??''))||/CHECK constraint failed/i.test(String(error?.cause?.message??''));
async function writeBatch(binding,statements,ctx,reason){
 ctx.track('unknown');
 try{await binding.batch(statements.map(([text,params])=>binding.prepare(text).bind(...params)));}
 catch(error){
  if(error instanceof OperatorStop)throw error;
  if(casFailed(error)){ctx.track('none');throw stop(reason,{next:'run a new --preflight (bounded delta); the plan is stale',writes:0});}
  throw stop(reason+'_uncertain',{code:error?.code??'error'});
 }
 ctx.track('committed');
}
export async function cutover({binding,plan,planSha256,at,consumers=CONSUMERS,ctx={track:()=>{}}}){
 validatePlan(plan,planSha256);
 const readiness=consumerReadiness(consumers);
 if(!readiness.ready)throw stop('o3_consumers_not_ready',{blockers:readiness.blockers});
 const claimsBefore=(await rowsOf(binding,'SELECT COUNT(*) AS n FROM person_key_claim'))[0].n;
 await writeBatch(binding,cutoverStatements(plan,{at}),ctx,'o3_cas_failed');
 const authority=await readAuthority(binding);
 const fingerprint=await readFingerprint(binding);
 const claimsAfter=(await rowsOf(binding,'SELECT COUNT(*) AS n FROM person_key_claim'))[0].n;
 const readback={authority,fingerprintAtReadback:fingerprint,claimsBefore,claimsAfter,flipped:authority.mode==='canonical'&&authority.generation===plan.authority.generation+1};
 if(!readback.flipped)throw stop('o3_readback_failed',readback);
 return {operation:'cutover',writes:true,writeState:'committed',operatorSha256:operatorSha256(),planSha256,readback,
  rollbackCheckpoint:{expectedGeneration:authority.generation,command:'--rollback --expected-generation '+authority.generation}};
}
export async function rollback({binding,expectedGeneration,at,ctx={track:()=>{}}}){
 if(!Number.isSafeInteger(expectedGeneration))throw stop('o3_rollback_generation_required');
 await writeBatch(binding,rollbackStatements({expectedGeneration,at}),ctx,'o3_rollback_cas_failed');
 const authority=await readAuthority(binding);
 if(authority.mode!=='legacy'||authority.generation!==expectedGeneration+1)throw stop('o3_readback_failed',{authority});
 return {operation:'rollback',writes:true,writeState:'committed',operatorSha256:operatorSha256(),authority};
}

// The executable this operation runs is the agreed one: this file by digest, and the Person-relevant SQL/proof inputs it executes by
// digest. The whole main tree, commit and numbered migration chain are not pins: an unrelated later numbered migration must not
// invalidate an approved run or an accepted V1. A plan is bound to the proof digest that produced it and a write runs only against that digest.
function executablePins(params){
 if(params.operatorSha256!==operatorSha256())throw stop('operator_sha256_mismatch');
 const proof=proofSha256();
 if(params.proofSha256!==proof)throw stop('proof_sha256_mismatch',{expected:params.proofSha256,actual:proof});
 return {proofSha256:proof};
}
export async function execute(command,{binding,params={},ctx={track:()=>{}},now=()=>new Date().toISOString(),sleep,consumers=CONSUMERS,migrationsDir,replay,resolveKey}={}){
 if(command==='status'){
  return {operation:'status',writes:false,writeState:'none',operatorSha256:operatorSha256(),proofSha256:proofSha256(),authority:await readAuthority(binding),consumers:consumerReadiness(consumers)};
 }
 const pins=executablePins(params);
 if(command==='preflight'){
  const expected={approved:{operatorSha256:params.approvedOperatorSha256,tree:params.approvedTree},consumer:await currentCompatibility({migrationsDir})};
  const out=await preflight({live:binding,retained:{dir:params.retainedDir,acceptedEvidenceSha256:params.acceptedEvidenceSha256,reportFile:params.reportFile,expected},o2:loadO2State(params.stateDir),workDir:params.workDir,statementBudget:params.statementBudget,consumers,now,sleep,pins,...(replay?{replay}:{}),...(resolveKey?{resolveKey}:{})});
  if(params.planFile){
   const fd=fs.openSync(params.planFile,'wx',0o600);
   try{fs.writeFileSync(fd,JSON.stringify({plan:out.plan,planSha256:out.planSha256}));}finally{fs.closeSync(fd);}
  }
  return out;
 }
 if(command==='cutover'){
  let saved;try{saved=JSON.parse(fs.readFileSync(params.planFile,'utf8'));}catch{throw stop('o3_plan_unreadable');}
  if(saved.planSha256!==params.planSha256)throw stop('o3_plan_digest_mismatch');
  if(saved.plan?.proofSha256!==pins.proofSha256)throw stop('o3_plan_proof_mismatch',{plan:saved.plan?.proofSha256??null,running:pins.proofSha256});
  return cutover({binding,plan:saved.plan,planSha256:params.planSha256,at:params.at,consumers,ctx});
 }
 if(command==='rollback')return rollback({binding,expectedGeneration:params.expectedGeneration,at:params.at,ctx});
 throw stop('unknown_command');
}

// ---- arguments ----
const OPTIONS={'--target':'target','--confirm':'confirm','--operator-sha256':'operatorSha256','--proof-sha256':'proofSha256','--at':'at','--plan-file':'planFile','--plan-sha256':'planSha256','--expected-generation':'expectedGeneration',
 '--retained-dir':'retainedDir','--accepted-evidence-sha256':'acceptedEvidenceSha256','--report-file':'reportFile','--approved-operator-sha256':'approvedOperatorSha256','--approved-tree':'approvedTree','--state-dir':'stateDir','--work-dir':'workDir','--statement-budget':'statementBudget'};
const COMMANDS=['--status','--preflight','--cutover','--rollback'];
const ALLOWED={status:[],preflight:['operatorSha256','proofSha256','retainedDir','acceptedEvidenceSha256','reportFile','approvedOperatorSha256','approvedTree','stateDir','workDir','planFile','statementBudget'],cutover:['confirm','operatorSha256','proofSha256','at','planFile','planSha256'],rollback:['confirm','operatorSha256','proofSha256','at','expectedGeneration']};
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
 if(parsed.target===undefined){
  if(command!=='status')throw new OperatorStop('target_required',2);
  return {report:{configured:false,writes:false,writeState:'none'}};
 }
 if(parsed.target!==PRODUCTION_DATABASE_NAME)throw new OperatorStop('target_invalid',2);
 const {target,...rest}=parsed;
 for(const key of Object.keys(rest))if(!ALLOWED[command].includes(key))usage();
 const params={...rest};
 if(command==='preflight'){
  for(const key of ALLOWED.preflight)if(params[key]===undefined)usage();
  if(!HEX64.test(params.operatorSha256)||!HEX64.test(params.proofSha256)||!HEX64.test(params.acceptedEvidenceSha256)||!HEX64.test(params.approvedOperatorSha256)||!HEX40.test(params.approvedTree)||!/^[1-9]\d*$/.test(params.statementBudget))usage();
  params.statementBudget=Number(params.statementBudget);
 }
 if(command!=='status'&&!HEX64.test(params.proofSha256||''))usage();
 if(command==='cutover'||command==='rollback'){
  if(params.confirm!==command)throw new OperatorStop('confirm',2);
  if(!HEX64.test(params.operatorSha256||'')||!ISO.test(params.at||''))usage();
  delete params.confirm;
 }
 if(command==='cutover'&&(!params.planFile||!HEX64.test(params.planSha256||'')))usage();
 if(command==='rollback'){
  if(!/^\d+$/.test(params.expectedGeneration||''))usage();
  params.expectedGeneration=Number(params.expectedGeneration);
 }
 return {command,params};
}

export async function runCanonicalPersonO3Production({argv=process.argv,env=process.env,fetchImpl=globalThis.fetch,deps=null}={}){
 const ctx={writeState:'none',track(state){ctx.writeState=state;}};
 try{
  const parsed=parseArgs(argv);
  if(parsed.report)return {exit:0,result:parsed.report};
  let binding;
  if(deps)({binding}=deps);
  else{
   const target=productionTarget(env);
   if(target.accountId!==PRODUCTION_ACCOUNT_ID)throw stop('account_mismatch');
   const write=parsed.command==='cutover'||parsed.command==='rollback';
   // read commands cannot send anything but a read: the V1 read-only fetch refuses any other request before it leaves the process
   const transport=write?pacedFetch(fetchImpl):readOnlyFetch(pacedFetch(fetchImpl));
   const adapter=createD1Adapter({target,databaseId:PRODUCTION_DATABASE_ID,fetchImpl:accountedFetch(transport),retries:0});
   const described=await adapter.describe();
   if(described.uuid!==PRODUCTION_DATABASE_ID||described.name!==PRODUCTION_DATABASE_NAME)throw stop('target_identity_mismatch');
   binding=exactBinding(createPublishedBinding(trackProductionWrites(adapter,{writeState:'none'})),adapter);
  }
  const result=await execute(parsed.command,{binding,params:parsed.params,ctx,now:deps?.now,sleep:deps?.sleep,consumers:deps?.consumers,migrationsDir:deps?.migrationsDir});
  return {exit:0,result};
 }catch(error){
  const stopError=normalize(error);
  const writeState=ctx.writeState==='committed'||ctx.writeState==='unknown'?ctx.writeState:'none';
  return {exit:stopError.exit,result:{reason:stopError.reason,writeState,writes:writeState==='committed'?true:writeState==='unknown'?null:false,...(stopError.details&&Object.keys(stopError.details).length?{details:stopError.details}:{}),...(stopError.stopEvidence?{stopEvidence:stopError.stopEvidence}:{})}};
 }
}
const invoked=process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href;
if(invoked){
 const {exit,result}=await runCanonicalPersonO3Production();
 if(result.reason){
  const markers=result.details?.markers;
  process.stderr.write(result.reason+(Array.isArray(markers)&&markers.length?': '+markers.join(', '):'')+'\n');
 }
 process.stdout.write(JSON.stringify(result)+'\n');
 process.exitCode=exit;
}
