// AIR-752 / ADR 0236 (Accepted) card S1. The DORMANT D1 repositories of the Canonical Person schema (migrations/0058_canonical_person.sql).
// Nothing in the Worker imports this module, it is not bundled and no route, job, Task or cron calls it; it needs the Canonical Person schema, which is applied only by card O1.
// Until the ADR's O3 the legacy role/source rows stay authoritative: these functions maintain the DERIVED SHADOW (person_record, per-record evidence, lossless credits, the claim table)
// and read it. They never write the legacy `person`, `person_external_id`, `person_alias` or `film_person_credit`, never change an authority marker and never enforce a claim by themselves:
// `person_key_claim` is a derived shadow (ADR 0242): it is written from the first writer batch, native first, and every batch asserts the authority generation it read, so a mode flip between the read and the commit rolls it back.
//
// One call is ONE D1 batch (the AIR-367 pattern of src/canonical-mutations.js) and EVERY call, a replay included, carries the same commit-time proofs: the Film/Person marker is d1/open at the
// generation read, the Person `revision` is the expected one, the person authority generation and mode are the ones read, the Person is not a redirect, the caller's guards hold and the
// records still belong to the Person. A true replay (every row already stored with the decisive content) is PROVEN in that batch by assertions and writes nothing and bumps no revision; it is never
// decided by a read outside the transaction. A call that carries a receipt mark always takes the write path (every statement is idempotent) so that the receipt is settled under its protocol:
// planned_revision + 1 = the revision after the bump. A batch that proves false rolls back whole; there is no partial write.
import {assertWritable,database,failed,many,one,readWriterGate} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {stableJson} from './domain/canonical-person-membership.js';

export const PERSON_SCHEMA_VERSION=58;
export const PERSON_STATEMENT_CAP=60;
export const SCHEMES=Object.freeze(['tmdb_person','imdb_nm','wikidata','letterboxd_person']);
export const OBTAINED=Object.freeze(['credit','external_ids','bridge','owner','legacy']);
// Every object of migration 0058, by exact name. A prefix count is not capability proof: readiness and the O1 validation check these names (tests/migration-0058-canonical-person.mjs compares them with the file).
export const PERSON_OBJECTS=Object.freeze({
 tables:Object.freeze(['canonical_person_authority','canonical_person_cas','person_record','person_record_external_id','person_record_alias','film_person_credit_record','person_key_claim','person_redirect','person_merge','person_merge_member']),
 indexes:Object.freeze(['person_record_by_person','person_record_external_id_by_key','person_record_alias_by_person','film_person_credit_record_by_person','film_person_credit_record_by_film','film_person_credit_record_by_record','person_redirect_by_target','person_merge_by_survivor','person_merge_member_by_record']),
 triggers:Object.freeze(['canonical_person_authority_transition','canonical_person_authority_no_delete','canonical_person_cas_no_delete','person_record_marker_insert','person_record_marker_update','person_record_immutable','person_record_no_delete','person_record_external_id_marker_insert','person_record_external_id_marker_update','person_record_external_id_marker_delete','person_record_external_id_membership_insert','person_record_external_id_membership_update','person_record_external_id_immutable','person_record_external_id_native_fixed_insert','person_record_external_id_native_fixed_update','person_record_external_id_claimed_insert','person_record_external_id_claimed_update','person_record_native_claimed_insert','person_record_alias_marker_insert','person_record_alias_marker_update','person_record_alias_marker_delete','person_record_alias_membership_insert','person_record_alias_membership_update','person_record_alias_immutable','film_person_credit_record_marker_insert','film_person_credit_record_marker_update','film_person_credit_record_marker_delete','film_person_credit_record_membership_insert','film_person_credit_record_membership_update','film_person_credit_record_immutable','person_key_claim_marker_insert','person_key_claim_marker_update','person_key_claim_marker_delete','person_key_claim_evidence','person_key_claim_immutable','person_redirect_marker_insert','person_redirect_marker_update','person_redirect_immutable','person_merge_marker_insert','person_merge_marker_update','person_merge_append_only','person_merge_no_delete','person_merge_member_marker_insert','person_merge_member_no_update','person_merge_member_no_delete']),
});
const ALL_OBJECTS=Object.freeze([...PERSON_OBJECTS.tables,...PERSON_OBJECTS.indexes,...PERSON_OBJECTS.triggers]);
const ALL_PAIRS=Object.freeze([...PERSON_OBJECTS.tables.map(name=>['table',name]),...PERSON_OBJECTS.indexes.map(name=>['index',name]),...PERSON_OBJECTS.triggers.map(name=>['trigger',name])]);
const ROLES=new Set(['director','actor']);
const SOURCES=new Set(['letterboxd','tmdb','role']);
const PERSON_ID=/^person:.+/;
// The supported forms of each identity scheme. A value outside its form is never a key: null, undefined and objects are not stringified into 'null', 'undefined' or '[object Object]'.
const KEY_FORMS=Object.freeze({tmdb_person:/^[1-9][0-9]{0,11}$/,imdb_nm:/^nm[0-9]{7,10}$/,wikidata:/^Q[1-9][0-9]{0,11}$/,letterboxd_person:/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/});
export const validKey=(scheme,value)=>SCHEMES.includes(scheme)&&typeof value==='string'&&KEY_FORMS[scheme].test(value);

// ADR 0242 decision 1: the NATIVE key of a source record, a pure function of its record id. person:tmdb_actor/<id> and person:tmdb_director/<id> give tmdb_person=<id>; person:actor/<slug>
// and person:director/<slug> give letterboxd_person=<slug>; person:role/<text> gives none. Never derived from a caller flag, the scheme alone or the `obtained` column. Migration 0058 repeats this
// function in SQL (person_record_external_id_native_fixed_*, person_key_claim_evidence) and the claim SQL below; tests/migration-0058-canonical-person.mjs proves the three agree.
const NATIVE_FORMS=Object.freeze([[/^person:tmdb_actor\/(.+)$/,'tmdb_person'],[/^person:tmdb_director\/(.+)$/,'tmdb_person'],[/^person:actor\/(.+)$/,'letterboxd_person'],[/^person:director\/(.+)$/,'letterboxd_person']]);
export function nativeKeyOf(recordId){
 if(typeof recordId!=='string')return null;
 for(const [form,scheme] of NATIVE_FORMS){const match=form.exec(recordId);if(match)return {scheme,value:match[1]};}
 return null;
}
export const isNativeRow=(recordId,scheme,value)=>{const key=nativeKeyOf(recordId);return key!==null&&key.scheme===scheme&&key.value===value;};
// The same function as a SQL boolean over the columns record_id, scheme and value of `alias` (migration 0058 spells it with NEW. in the triggers).
export const nativeSql=alias=>"(("+alias+".scheme='tmdb_person' AND (("+alias+".record_id GLOB 'person:tmdb_actor/*' AND "+alias+".value=substr("+alias+".record_id,19)) OR ("+alias+".record_id GLOB 'person:tmdb_director/*' AND "+alias+".value=substr("+alias+".record_id,22)))) OR ("+alias+".scheme='letterboxd_person' AND (("+alias+".record_id GLOB 'person:actor/*' AND "+alias+".value=substr("+alias+".record_id,14)) OR ("+alias+".record_id GLOB 'person:director/*' AND "+alias+".value=substr("+alias+".record_id,17)))))";

const text=(value,max=300)=>{if(typeof value!=='string'||!value||value.length>max)throw failed('film_person_invalid');return value;};
const optional=(value,max=500)=>{if(value===undefined||value===null)return null;if(typeof value!=='string'||value.length>max)throw failed('film_person_invalid');return value;};
const personId=value=>{if(typeof value!=='string'||!PERSON_ID.test(value)||value.length>300)throw failed('film_person_invalid');return value;};
const ordinal=value=>{if(!Number.isInteger(value)||value<0)throw failed('film_person_invalid');return value;};
const flag=(value,fallback)=>{if(value===undefined&&fallback!==undefined)return fallback;if(typeof value!=='boolean')throw failed('film_person_invalid');return value;};
const json=value=>value===undefined||value===null?null:JSON.stringify(value);

// The role-neutral, opaque, never-reused Person id of ADR 0236 decision 1. It is derived from the FIRST TRUSTED EXTERNAL IDENTITY or, with none, from the first source record, never from a name,
// so a replay mints the same id. `person:h/` plus 24 hex characters of the SHA-256 of a typed input (96 bits).
export async function mintPersonId(input){
 let basis;
 if(input&&typeof input==='object'&&input.scheme!==undefined){
  if(!validKey(input.scheme,input.value))throw failed('film_person_invalid');
  basis='key:'+input.scheme+':'+input.value;
 }else if(input&&typeof input==='object'&&typeof input.recordId==='string'&&PERSON_ID.test(input.recordId)){
  basis='record:'+input.recordId;
 }else throw failed('film_person_invalid');
 const bytes=new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',new TextEncoder().encode(basis)));
 return 'person:h/'+Array.from(bytes.slice(0,12),byte=>byte.toString(16).padStart(2,'0')).join('');
}

// Read-only probe of the schema, never throws. A version number is not capability proof: `ready` needs EVERY named table, index and trigger (the claim, membership and marker guards included) and the
// authority row. `absent`: none of the named objects exists (before O1); `invalid`: a partial schema, a missing safety object or a missing row; `unreadable`: the read failed.
export async function readPersonSchema(env){
 try{
  const db=database(env);
  const found=await many(db,'SELECT type,name FROM sqlite_master WHERE name IN ('+ALL_OBJECTS.map(()=>'?').join(',')+')',[...ALL_OBJECTS]);
  if(found.length===0)return {verdict:'absent'};
  // Exact (type, name) pairs: an unrelated table that reuses the name of a dropped trigger is not that trigger.
  const have=new Set(found.map(row=>row.type+'\u0000'+row.name));
  if(!ALL_PAIRS.every(([type,name])=>have.has(type+'\u0000'+name)))return {verdict:'invalid'};
  const row=await one(db,'SELECT mode,generation FROM canonical_person_authority WHERE id=1');
  const version=await one(db,'SELECT version FROM schema_contract WHERE id=1');
  const fence=await one(db,'SELECT ok FROM canonical_person_cas WHERE id=1');
  if(!row||!fence||!version||Number(version.version)<PERSON_SCHEMA_VERSION)return {verdict:'invalid'};
  return {verdict:'ready',mode:row.mode,generation:Number(row.generation)};
 }catch{return {verdict:'unreadable'};}
}

async function readyAuthority(env){
 const schema=await readPersonSchema(env);
 if(schema.verdict!=='ready')throw failed('canonical_person_schema');
 return schema;
}

// The claim of a key, NATIVE FIRST (ADR 0242), derived from the RECORDS and the evidence in the same batch as the write:
//  - a key some record's own id carries (person:tmdb_actor/<id> and person:tmdb_director/<id> for tmdb_person, person:actor/<slug> and person:director/<slug> for letterboxd_person) maps to the ONE Person that
//    holds those records (person_record, a primary-key lookup), whether or not an explicit evidence row of the record exists, whatever any other row of that key says (a bridge naming it takes no part, trusted or
//    not, rejected or not). Two Persons holding native records of one key have no claim until a merge makes them one;
//  - a bridge-only key (no record carries it) maps to the ONE Person that holds its trusted, non-conflicting rows; a rejected row takes no part.
// A claim whose holder is unchanged is left alone (its revision stays that of its holder); only a changed or ambiguous mapping is deleted and re-derived.
export const nativeIdsSql=k=>"(CASE "+k+".scheme WHEN 'tmdb_person' THEN 'person:tmdb_actor/'||"+k+".value WHEN 'letterboxd_person' THEN 'person:actor/'||"+k+".value END,CASE "+k+".scheme WHEN 'tmdb_person' THEN 'person:tmdb_director/'||"+k+".value WHEN 'letterboxd_person' THEN 'person:director/'||"+k+".value END)";
// The holder of the key whose columns scheme and value are those of alias `k`; NULL when there is none or it is ambiguous.
export const holderSql=k=>"(CASE WHEN EXISTS (SELECT 1 FROM person_record r WHERE r.record_id IN "+nativeIdsSql(k)+") THEN (SELECT CASE WHEN COUNT(DISTINCT r.person_id)=1 THEN MIN(r.person_id) END FROM person_record r WHERE r.record_id IN "+nativeIdsSql(k)+") ELSE (SELECT CASE WHEN COUNT(DISTINCT e.person_id)=1 THEN MIN(e.person_id) END FROM person_record_external_id e WHERE e.scheme="+k+".scheme AND e.value="+k+".value AND e.trusted=1 AND e.conflicting=0) END)";
// The revision a claim stores is the revision its HOLDER has after this batch: the current one, plus one when this batch bumps that Person. Never another Person's revision.
export const claimRevisionSql=(pid,bumped)=>"MAX(1,COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id="+pid+"),0)+CASE WHEN "+pid+" IN ("+(bumped.length?bumped.map(()=>'?').join(','):"''")+") THEN 1 ELSE 0 END)";
// The keys a set of Persons touches: their evidence keys and the native keys of their records. `ids` is a list of bound Person ids.
export const keysOfPersonsSql=n=>{const m=Array(n).fill('?').join(',');return "SELECT scheme,value FROM person_record_external_id WHERE person_id IN ("+m+") UNION SELECT 'tmdb_person',substr(record_id,19) FROM person_record WHERE person_id IN ("+m+") AND record_id GLOB 'person:tmdb_actor/*' UNION SELECT 'tmdb_person',substr(record_id,22) FROM person_record WHERE person_id IN ("+m+") AND record_id GLOB 'person:tmdb_director/*' UNION SELECT 'letterboxd_person',substr(record_id,14) FROM person_record WHERE person_id IN ("+m+") AND record_id GLOB 'person:actor/*' UNION SELECT 'letterboxd_person',substr(record_id,17) FROM person_record WHERE person_id IN ("+m+") AND record_id GLOB 'person:director/*'";};
export const keyParamsOf=ids=>[...ids,...ids,...ids,...ids,...ids]; // keysOfPersonsSql binds the id list five times
// Re-derive the claims of a set of keys given as a SQL relation `keysSql` (columns scheme, value) with its bound parameters.
export function claimsOfKeys(keysSql,keyParams,bumped){
 return [
  ["DELETE FROM person_key_claim WHERE EXISTS (SELECT 1 FROM ("+keysSql+") k WHERE k.scheme=person_key_claim.scheme AND k.value=person_key_claim.value) AND person_id IS NOT "+holderSql('person_key_claim'),[...keyParams]],
  ["INSERT INTO person_key_claim (scheme,value,person_id,revision) SELECT h.scheme,h.value,h.pid,"+claimRevisionSql('h.pid',bumped)+" FROM (SELECT k.scheme AS scheme,k.value AS value,"+holderSql('k')+" AS pid FROM ("+keysSql+") k) h WHERE h.pid IS NOT NULL ON CONFLICT(scheme,value) DO NOTHING",[...bumped,...keyParams]],
 ];
}
export function claimStatements(scheme,value,bumped=[]){
 if(!validKey(scheme,value)||!Array.isArray(bumped)||bumped.some(id=>typeof id!=='string'))throw failed('film_person_invalid');
 return claimsOfKeys('SELECT ? AS scheme,? AS value',[scheme,value],bumped);
}

function evidenceOf(item,recordId,at){
 if(!item||typeof item!=='object'||!validKey(item.scheme,item.value))throw failed('film_person_invalid');
 const obtained=item.obtained??'credit';
 if(!OBTAINED.includes(obtained))throw failed('film_person_invalid');
 const trusted=flag(item.trusted),conflicting=flag(item.conflicting,false);
 const source=text(item.source,64),observedAt=text(conflicting?item.observedAt:(item.observedAt??at),32),provenance=item.provenance===undefined?null:item.provenance;
 const trust=trusted&&!conflicting?1:0;
 // ADR 0242: a native row is fixed. A writer refuses to store it untrusted or rejected, whatever the caller says.
 if(isNativeRow(recordId,item.scheme,item.value)&&(!trusted||conflicting))throw failed('person_native_key_fixed');
 // provenance_json of an evidence row is one append-only document in the existing column: the first observation as received and every later change of the row (a conflict or a trust change) as an
 // event. Nothing in it is overwritten, so the reason a key was quarantined survives. A conflict's `observedAt` is the SOURCE's observation time and is required (an invocation time would make a retry a new event).
 const observation={source,obtained,observedAt,trusted:trust,provenance};
 return {recordId,scheme:item.scheme,value:item.value,trusted:trust,conflicting:conflicting?1:0,source,obtained,observedAt,...(()=>{
  // AIR-753: an event is stored in its CANONICAL text (keys sorted at every depth), so two descriptions of one source observation are one byte-identical event. The stored-event proofs, the conflict generation
  // of the correction command and the replay checks all compare that text, in SQL and in JavaScript alike.
  const event=stableJson({type:conflicting?'conflict':'observation',...observation});
  return {provenance:'{"observation":'+JSON.stringify(observation)+',"events":['+(conflicting?event:'')+']}',event};
 })()};
}
function aliasOf(item,recordId,at){
 if(!item||typeof item!=='object')throw failed('film_person_invalid');
 const language=optional(item.language,2);
 if(language!==null&&!/^[a-z]{2}$/.test(language))throw failed('film_person_invalid');
 return {recordId,kind:text(item.kind??'name',64),value:text(item.value),source:text(item.source,64),language,type:text(item.type,64),observedAt:text(item.observedAt??at,32),provenance:json(item.provenance)};
}
function creditOf(item,recordId,at){
 if(!item||typeof item!=='object'||!ROLES.has(item.role))throw failed('film_person_invalid');
 if(typeof item.filmId!=='string'||!/^film:.+/.test(item.filmId))throw failed('film_person_invalid');
 return {filmId:item.filmId,recordId,role:item.role,source:text(item.source,64),sourceOrdinal:ordinal(item.sourceOrdinal),character:optional(item.character),sourceValue:optional(item.sourceValue),observedAt:text(item.observedAt??at,32)};
}

// A statement counts as a proof when it is a boolean SQL condition over the shadow tables. `replayItems` is the ONE definition of "this content is already stored": the planner evaluates it,
// and the batch of a replay asserts it in the same transaction as the fence.
const EVENT_STORED="EXISTS (SELECT 1 FROM json_each(person_record_external_id.provenance_json,'$.events') WHERE json_each.value=json(?))";
function replayItems(person,records){
 const out=[];
 for(const record of records){
  out.push(['EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)',[record.recordId,person]]);
  // A key an explicit correction already decided is never re-trusted (or re-distrusted) by an ordinary re-observation: the old source evidence does not undo the correction. A stored conflict is kept by ordinary re-observation, so a conflicting row also satisfies the incoming evidence; a stored non-conflicting row must already carry the incoming flags.
  for(const item of record.evidence){
   // A conflict observation is stored once its event is in the row's history, whatever happened to the row afterwards: an already consumed event is never applied again (a later conflict generation is not reopened by an old redelivery).
   if(item.conflicting===1)out.push(['EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND person_id=? AND '+EVENT_STORED+')',[item.recordId,item.scheme,item.value,person,item.event]]);
   else out.push(['EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND person_id=? AND (conflicting=1 OR (trusted=? AND conflicting=?) OR EXISTS (SELECT 1 FROM json_each(person_record_external_id.provenance_json,\'$.events\') WHERE json_extract(json_each.value,\'$.type\')=\'correction\')))',[item.recordId,item.scheme,item.value,person,item.trusted,item.conflicting]]);
  }
  for(const item of record.aliases)out.push(['EXISTS (SELECT 1 FROM person_record_alias WHERE record_id=? AND kind=? AND value=? AND source=?)',[item.recordId,item.kind,item.value,item.source]]);
  for(const item of record.credits)out.push(['EXISTS (SELECT 1 FROM film_person_credit_record WHERE film_id=? AND record_id=? AND role=? AND source=? AND source_ordinal=? AND (? IS NULL OR character IS NOT NULL) AND (? IS NULL OR source_value IS NOT NULL))',[item.filmId,item.recordId,item.role,item.source,item.sourceOrdinal,item.character,item.sourceValue]]);
 }
 return out;
}

// Writes the shadow of ONE Person: its source records, per-record evidence, aliases and lossless credits, and recomputes the claims of the trusted keys it
// touched (a derived shadow, native first).
// input: {personId, expectedRevision, at, records:[{recordId, source:'letterboxd'|'tmdb'|'role', externalIds?, aliases?, credits?}], receiptMark?, guards?}
// externalIds: {scheme, value (a string of the scheme's form), trusted: boolean, conflicting?: boolean, source, obtained?, observedAt?, provenance?}. A record's evidence rows are keyed by that record and are
// never moved, copied or deleted here. A record that already belongs to ANOTHER Person fails the batch (`film_person_precondition`).
export async function writeRecordEvidence(env,input){
 const person=personId(input?.personId),expected=fenced.revisionOf(input?.expectedRevision),at=text(input?.at,32);
 if(!Array.isArray(input.records)||input.records.length<1||input.records.length>10)throw failed('film_person_invalid');
 const records=input.records.map(item=>{
  const recordId=personId(item?.recordId);
  // S1 stores conflicts but never clears them: resolving a quarantined key needs a causal, generation-bound command that belongs to S2's resolver (ADR 0236 decision 2). Fail closed.
  if(item?.corrections!==undefined)throw failed('film_person_invalid');
  if(!SOURCES.has(item.source))throw failed('film_person_invalid');
  return {recordId,source:item.source,evidence:(item.externalIds||[]).map(entry=>evidenceOf(entry,recordId,at)),aliases:(item.aliases||[]).map(entry=>aliasOf(entry,recordId,at)),credits:(item.credits||[]).map(entry=>creditOf(entry,recordId,at))};
 });
 const tail=fenced.receiptTail(input.receiptMark,{kind:'person',id:person});
 const guards=[];
 for(const guard of input.guards||[]){
  if(!guard||typeof guard.sql!=='string'||!Array.isArray(guard.params)||guard.params.some(value=>value===undefined))throw failed('film_person_invalid');
  guards.push([fenced.assertSql(guard.sql),guard.params]);
 }
 const authority=await readyAuthority(env);
 const gate=fenced.bindProducerFence(env,assertWritable(await readWriterGate(env)));
 const db=database(env);
 const entities=[{kind:'person',id:person,expected}];
 // The commit-time proofs every call carries, a replay included.
 const prefix=()=>{
  const out=fenced.head(gate,entities);
  out.push([fenced.assertSql('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND generation=? AND mode=?)'),[authority.generation,authority.mode]]);
  out.push([fenced.assertSql('EXISTS (SELECT 1 FROM person WHERE id=?) AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id=?)'),[person,person]]);
  out.push(...guards);
  return out;
 };
 const items=replayItems(person,records);
 // PLAN (a read outside the transaction): is every item already stored? The plan is only a choice of path; the batch below proves its own premise.
 let replay=tail.length===0;
 if(replay)for(const [condition,params] of items){
  const row=await one(db,'SELECT CASE WHEN '+condition+' THEN 1 ELSE 0 END AS ok',params);
  if(!row||Number(row.ok)!==1){replay=false;break;}
 }
 let statements;
 if(replay){
  statements=prefix();
  for(const [condition,params] of items)statements.push([fenced.assertSql(condition),params]);
 }else{
  statements=prefix();
  const keys=new Map();
  const bumped=[person];
  // Native first inside the batch (ADR 0242): admit and fence EVERY record, then give each native key of the admitted records to its native holder, and only then write evidence. A bridge row of a later record of the same batch therefore meets the claim of the actual native holder, whatever the order of the records.
  for(const record of records){
   statements.push(['INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(record_id) DO NOTHING',[record.recordId,person,record.source,at,at]]);
   // The record must belong to this Person now: a merge or split that moved it fails the whole batch.
   statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)'),[record.recordId,person]]);
  }
  const nativeFirst=new Map();
  for(const record of records){const native=nativeKeyOf(record.recordId);if(native&&validKey(native.scheme,native.value))nativeFirst.set(native.scheme+'\u0000'+native.value,[native.scheme,native.value]);}
  for(const [scheme,value] of nativeFirst.values())statements.push(...claimStatements(scheme,value,bumped));
  for(const record of records){
   for(const item of record.evidence){
    // Ordinary (re-)observation never clears a stored conflict: a conflicting row stays conflicting and untrusted, a conflict may be ADDED, and only a first or a non-conflicting row follows the incoming trust.
    statements.push(['INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id,scheme,value) DO UPDATE SET conflicting=MAX(person_record_external_id.conflicting,excluded.conflicting),trusted=CASE WHEN MAX(person_record_external_id.conflicting,excluded.conflicting)=1 THEN 0 ELSE excluded.trusted END,provenance_json=json_insert(person_record_external_id.provenance_json,\'$.events[#]\',json(?)) WHERE (excluded.conflicting=1 AND NOT '+EVENT_STORED+') OR (excluded.conflicting=0 AND person_record_external_id.conflicting=0 AND person_record_external_id.trusted IS NOT excluded.trusted AND NOT EXISTS (SELECT 1 FROM json_each(person_record_external_id.provenance_json,\'$.events\') WHERE json_extract(json_each.value,\'$.type\')=\'correction\'))',[item.recordId,person,item.scheme,item.value,item.trusted,item.conflicting,item.source,item.obtained,item.observedAt,item.provenance,item.event,item.event]]);
    keys.set(item.scheme+'\u0000'+item.value,[item.scheme,item.value]);
   }
   for(const item of record.aliases)statements.push(['INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id,kind,value,source) DO NOTHING',[item.recordId,person,item.kind,item.value,item.source,item.language,item.type,item.observedAt,item.provenance]]);
   for(const item of record.credits)statements.push(['INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(film_id,record_id,role,source,source_ordinal) DO UPDATE SET character=COALESCE(film_person_credit_record.character,excluded.character),source_value=COALESCE(film_person_credit_record.source_value,excluded.source_value) WHERE (film_person_credit_record.character IS NULL AND excluded.character IS NOT NULL) OR (film_person_credit_record.source_value IS NULL AND excluded.source_value IS NOT NULL)',[item.filmId,item.recordId,person,item.role,item.source,item.sourceOrdinal,item.character,item.sourceValue,item.observedAt]]);
  }
  // Native keys of the admitted records are re-derived too, with or without an explicit evidence row of the record (ADR 0242: native identity is a function of the record id).
  for(const record of records){const native=nativeKeyOf(record.recordId);if(native&&validKey(native.scheme,native.value))keys.set(native.scheme+'\u0000'+native.value,[native.scheme,native.value]);}
  for(const [scheme,value] of keys.values())statements.push(...claimStatements(scheme,value,bumped));
  statements.push([fenced.BUMP,['person',person,at]]);
 }
 if(statements.length>PERSON_STATEMENT_CAP)throw failed('film_person_bounded');
 try{await fenced.commit(env,gate,statements,entities,replay?[]:tail);}
 catch(error){
  const message=String(error?.cause?.message||error?.message||error);
  if(/person_key_claim_conflict/.test(message))throw failed('person_key_claim_conflict',error.cause||error);
  if(/person_record_membership|person_record_marker/.test(message))throw failed('film_person_precondition',error.cause||error);
  throw error;
 }
 return replay?{id:person,revision:expected,already:true}:{id:person,revision:expected+1,already:false};
}

// A retired Person id resolves through person_redirect to the Person that holds it now. Read only; bounded, so a cycle is reported, not followed forever.
export async function resolvePersonId(env,id,{maxDepth=8}={}){
 let current=personId(id);
 const seen=new Set();
 for(let depth=0;depth<=maxDepth;depth++){
  if(seen.has(current))return {id:current,cycle:true,redirected:depth>0};
  seen.add(current);
  const row=await one(database(env),'SELECT to_person_id FROM person_redirect WHERE from_id=?',[current]);
  if(!row)return {id:current,cycle:false,redirected:depth>0};
  current=row.to_person_id;
 }
 return {id:current,cycle:false,redirected:true,truncated:true};
}

// The records of one Person, their evidence and the claims they back: what the O1 validation and the S3 offline proof read.
export async function readPersonShadow(env,id){
 const db=database(env),person=personId(id);
 const [records,evidence,claims]=await Promise.all([
  many(db,'SELECT record_id,source FROM person_record WHERE person_id=? ORDER BY record_id',[person]),
  many(db,'SELECT record_id,scheme,value,trusted,conflicting FROM person_record_external_id WHERE person_id=? ORDER BY record_id,scheme,value',[person]),
  many(db,'SELECT scheme,value,revision FROM person_key_claim WHERE person_id=? ORDER BY scheme,value',[person]),
 ]);
 return {id:person,records,evidence,claims};
}

// The read-only validation O1 runs after the apply (see docs/runbooks/canonical-person-0058-apply.md). Every query returns one row with a `value`; none writes. Objects are checked by exact name.
const quoted=names=>names.map(name=>"'"+name+"'").join(',');
const count=(type,names)=>"SELECT COUNT(*) AS value FROM sqlite_master WHERE type='"+type+"' AND name IN ("+quoted(names)+")";
export const VALIDATION_QUERIES=Object.freeze({
 schemaVersion:"SELECT version AS value FROM schema_contract WHERE id=1",
 tables:count('table',PERSON_OBJECTS.tables),
 indexes:count('index',PERSON_OBJECTS.indexes),
 triggers:count('trigger',PERSON_OBJECTS.triggers),
 authority:"SELECT mode||'/'||generation AS value FROM canonical_person_authority WHERE id=1",
 fence:"SELECT ok AS value FROM canonical_person_cas WHERE id=1",
 emptyRows:"SELECT (SELECT COUNT(*) FROM person_record)+(SELECT COUNT(*) FROM person_record_external_id)+(SELECT COUNT(*) FROM person_record_alias)+(SELECT COUNT(*) FROM film_person_credit_record)+(SELECT COUNT(*) FROM person_key_claim)+(SELECT COUNT(*) FROM person_redirect)+(SELECT COUNT(*) FROM person_merge)+(SELECT COUNT(*) FROM person_merge_member) AS value",
 legacyUntouched:"SELECT (SELECT COUNT(*) FROM person)||'/'||(SELECT COUNT(*) FROM person_external_id)||'/'||(SELECT COUNT(*) FROM person_alias)||'/'||(SELECT COUNT(*) FROM film_person_credit) AS value",
});
export const EXPECTED_VALIDATION=Object.freeze({schemaVersion:58,tables:PERSON_OBJECTS.tables.length,indexes:PERSON_OBJECTS.indexes.length,triggers:PERSON_OBJECTS.triggers.length,authority:'legacy/0',fence:1,emptyRows:0});
