// AIR-752 / ADR 0236 (Accepted) card S1. The DORMANT D1 repositories of the Canonical Person schema (migrations/0062_canonical_person.sql).
// Nothing in the Worker imports this module, it is not bundled and no route, job, Task or cron calls it; it needs the Canonical Person schema, which is applied only by card O1.
// Until the ADR's O3 the legacy role/source rows stay authoritative: these functions maintain the DERIVED SHADOW (person_record, per-record evidence, lossless credits, the claim table)
// and read it. They never write the legacy `person`, `person_external_id`, `person_alias` or `film_person_credit`, never change an authority marker and never enforce a claim by themselves:
// `person_key_claim` is written only while canonical_person_authority.claims is `enforce`, and every batch asserts that same value, so a flip between the read and the commit rolls it back.
//
// One call is ONE D1 batch (the AIR-367 pattern of src/canonical-mutations.js) and EVERY call, a replay included, carries the same commit-time proofs: the Film/Person marker is d1/open at the
// generation read, the Person `revision` is the expected one, the person authority generation and claims switch are the ones read, the Person is not a redirect, the caller's guards hold and the
// records still belong to the Person. A true replay (every row already stored with the decisive content) is PROVEN in that batch by assertions and writes nothing and bumps no revision; it is never
// decided by a read outside the transaction. A call that carries a receipt mark always takes the write path (every statement is idempotent) so that the receipt is settled under its protocol:
// planned_revision + 1 = the revision after the bump. A batch that proves false rolls back whole; there is no partial write.
import {assertWritable,database,failed,many,one,readWriterGate} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';

export const PERSON_SCHEMA_VERSION=62;
export const PERSON_STATEMENT_CAP=60;
export const SCHEMES=Object.freeze(['tmdb_person','imdb_nm','wikidata','letterboxd_person']);
export const OBTAINED=Object.freeze(['credit','external_ids','bridge','owner','legacy']);
// Every object of migration 0062, by exact name. A prefix count is not capability proof: readiness and the O1 validation check these names (tests/migration-0062-canonical-person.mjs compares them with the file).
export const PERSON_OBJECTS=Object.freeze({
 tables:Object.freeze(['canonical_person_authority','canonical_person_cas','person_record','person_record_external_id','person_record_alias','film_person_credit_record','person_key_claim','person_redirect','person_merge','person_merge_member']),
 indexes:Object.freeze(['person_record_by_person','person_record_external_id_by_key','person_record_alias_by_person','film_person_credit_record_by_person','film_person_credit_record_by_film','film_person_credit_record_by_record','person_redirect_by_target','person_merge_by_survivor','person_merge_member_by_record']),
 triggers:Object.freeze(['canonical_person_authority_transition','canonical_person_authority_no_delete','canonical_person_cas_no_delete','person_record_marker_insert','person_record_marker_update','person_record_immutable','person_record_no_delete','person_record_external_id_marker_insert','person_record_external_id_marker_update','person_record_external_id_marker_delete','person_record_external_id_membership_insert','person_record_external_id_membership_update','person_record_external_id_immutable','person_record_external_id_claimed_insert','person_record_external_id_claimed_update','person_record_alias_marker_insert','person_record_alias_marker_update','person_record_alias_marker_delete','person_record_alias_membership_insert','person_record_alias_membership_update','person_record_alias_immutable','film_person_credit_record_marker_insert','film_person_credit_record_marker_update','film_person_credit_record_marker_delete','film_person_credit_record_membership_insert','film_person_credit_record_membership_update','film_person_credit_record_immutable','person_key_claim_enforced','person_key_claim_marker_insert','person_key_claim_marker_update','person_key_claim_marker_delete','person_key_claim_evidence','person_key_claim_immutable','person_redirect_marker_insert','person_redirect_marker_update','person_redirect_immutable','person_merge_marker_insert','person_merge_marker_update','person_merge_append_only','person_merge_no_delete','person_merge_member_marker_insert','person_merge_member_no_update','person_merge_member_no_delete']),
});
const ALL_OBJECTS=Object.freeze([...PERSON_OBJECTS.tables,...PERSON_OBJECTS.indexes,...PERSON_OBJECTS.triggers]);
const ALL_PAIRS=Object.freeze([...PERSON_OBJECTS.tables.map(name=>['table',name]),...PERSON_OBJECTS.indexes.map(name=>['index',name]),...PERSON_OBJECTS.triggers.map(name=>['trigger',name])]);
const ROLES=new Set(['director','actor']);
const SOURCES=new Set(['letterboxd','tmdb','role']);
const PERSON_ID=/^person:.+/;
// The supported forms of each identity scheme. A value outside its form is never a key: null, undefined and objects are not stringified into 'null', 'undefined' or '[object Object]'.
const KEY_FORMS=Object.freeze({tmdb_person:/^[1-9][0-9]{0,11}$/,imdb_nm:/^nm[0-9]{7,10}$/,wikidata:/^Q[1-9][0-9]{0,11}$/,letterboxd_person:/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/});
export const validKey=(scheme,value)=>SCHEMES.includes(scheme)&&typeof value==='string'&&KEY_FORMS[scheme].test(value);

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
  const row=await one(db,'SELECT mode,claims,generation FROM canonical_person_authority WHERE id=1');
  const version=await one(db,'SELECT version FROM schema_contract WHERE id=1');
  const fence=await one(db,'SELECT ok FROM canonical_person_cas WHERE id=1');
  if(!row||!fence||!version||Number(version.version)<PERSON_SCHEMA_VERSION)return {verdict:'invalid'};
  return {verdict:'ready',mode:row.mode,claims:row.claims,generation:Number(row.generation)};
 }catch{return {verdict:'unreadable'};}
}

async function readyAuthority(env){
 const schema=await readPersonSchema(env);
 if(schema.verdict!=='ready')throw failed('canonical_person_schema');
 return schema;
}

// The claim of a trusted key as a pure function of the evidence, in the same batch as the evidence write (delete and re-insert). Exists iff every trusted non-conflicting evidence row of (scheme, value)
// belongs to records of ONE Person and no evidence row of that key is conflicting: an unresolved conflict is never re-claimed from the corroborating rows that remain (ADR 0236 decision 2).
export function claimStatements(scheme,value,revision){
 if(!validKey(scheme,value)||!Number.isInteger(revision)||revision<1)throw failed('film_person_invalid');
 return [
  ['DELETE FROM person_key_claim WHERE scheme=? AND value=?',[scheme,value]],
  ["INSERT INTO person_key_claim (scheme,value,person_id,revision) SELECT scheme,value,MIN(person_id),? FROM person_record_external_id WHERE scheme=? AND value=? AND trusted=1 AND conflicting=0 GROUP BY scheme,value HAVING COUNT(DISTINCT person_id)=1 AND NOT EXISTS (SELECT 1 FROM person_record_external_id WHERE scheme=? AND value=? AND conflicting=1)",[revision,scheme,value,scheme,value]],
 ];
}

function evidenceOf(item,recordId,at){
 if(!item||typeof item!=='object'||!validKey(item.scheme,item.value))throw failed('film_person_invalid');
 const obtained=item.obtained??'credit';
 if(!OBTAINED.includes(obtained))throw failed('film_person_invalid');
 const trusted=flag(item.trusted),conflicting=flag(item.conflicting,false);
 const source=text(item.source,64),observedAt=text(item.observedAt??at,32),provenance=item.provenance===undefined?null:item.provenance;
 const trust=trusted&&!conflicting?1:0;
 // provenance_json of an evidence row is one append-only document in the existing column: the first observation as received and every later change of the row (a conflict, a trust change, a
 // correction) as an event. Nothing in it is overwritten, so the reason a key was quarantined and the decision that cleared it both survive (ADR 0236 decisions 1 and 2).
 const observation={source,obtained,observedAt,trusted:trust,provenance};
 return {recordId,scheme:item.scheme,value:item.value,trusted:trust,conflicting:conflicting?1:0,source,obtained,observedAt,...(()=>{const event={type:conflicting?'conflict':'observation',...observation};return {provenance:JSON.stringify({observation,events:conflicting?[event]:[]}),event:JSON.stringify(event)};})()};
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
// An explicit, provenance-carrying correction of a quarantined (conflicting) key. Ordinary re-observation never clears a conflict (ADR 0236 decision 2: the key regains trust only when the evidence
// is corrected); a correction names the reason and the source of the proof, is stored on the row and is the only way to clear it from this module. S2's resolver may issue it on an owner decision.
function correctionOf(item,recordId,at){
 if(!item||typeof item!=='object'||!validKey(item.scheme,item.value))throw failed('film_person_invalid');
 const proof=item.provenance;
 if(!proof||typeof proof!=='object'||Array.isArray(proof))throw failed('film_person_invalid');
 const trusted=flag(item.trusted)?1:0;
 const event=JSON.stringify({type:'correction',trusted,at,reason:text(proof.reason,500),source:text(proof.source,64),ref:optional(proof.ref,300)});
 return {recordId,scheme:item.scheme,value:item.value,trusted,event};
}

// A statement counts as a proof when it is a boolean SQL condition over the shadow tables. `replayItems` is the ONE definition of "this content is already stored": the planner evaluates it,
// and the batch of a replay asserts it in the same transaction as the fence.
const EVENT_STORED_BARE="EXISTS (SELECT 1 FROM json_each(provenance_json,'$.events') WHERE json_each.value=json(?))";
const EVENT_STORED="EXISTS (SELECT 1 FROM json_each(person_record_external_id.provenance_json,'$.events') WHERE json_each.value=json(?))";
function replayItems(person,records){
 const out=[];
 for(const record of records){
  out.push(['EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)',[record.recordId,person]]);
  // A stored conflict is kept by ordinary re-observation, so a conflicting row also satisfies the incoming evidence; a stored non-conflicting row must already carry the incoming flags.
  for(const item of record.evidence){
   // A conflict observation is stored once its event is in the row's history, whatever happened to the row afterwards: an already consumed event is never applied again (a later conflict generation is not reopened by an old redelivery).
   if(item.conflicting===1)out.push(['EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND person_id=? AND '+EVENT_STORED+')',[item.recordId,item.scheme,item.value,person,item.event]]);
   else out.push(['EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND person_id=? AND (conflicting=1 OR (trusted=? AND conflicting=?)))',[item.recordId,item.scheme,item.value,person,item.trusted,item.conflicting]]);
  }
  for(const item of record.aliases)out.push(['EXISTS (SELECT 1 FROM person_record_alias WHERE record_id=? AND kind=? AND value=? AND source=?)',[item.recordId,item.kind,item.value,item.source]]);
  for(const item of record.credits)out.push(['EXISTS (SELECT 1 FROM film_person_credit_record WHERE film_id=? AND record_id=? AND role=? AND source=? AND source_ordinal=? AND (? IS NULL OR character IS NOT NULL) AND (? IS NULL OR source_value IS NOT NULL))',[item.filmId,item.recordId,item.role,item.source,item.sourceOrdinal,item.character,item.sourceValue]]);
  for(const item of record.corrections)out.push(['EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND conflicting=0 AND trusted=? AND '+EVENT_STORED+')',[item.recordId,item.scheme,item.value,item.trusted,item.event]]);
 }
 return out;
}

// Writes the shadow of ONE Person: its source records, per-record evidence, aliases and lossless credits, explicit corrections of quarantined keys, and recomputes the claims of the trusted keys it
// touched when claims are enforced.
// input: {personId, expectedRevision, at, records:[{recordId, source:'letterboxd'|'tmdb'|'role', externalIds?, aliases?, credits?, corrections?}], receiptMark?, guards?}
// externalIds: {scheme, value (a string of the scheme's form), trusted: boolean, conflicting?: boolean, source, obtained?, observedAt?, provenance?}. A record's evidence rows are keyed by that record and are
// never moved, copied or deleted here. A record that already belongs to ANOTHER Person fails the batch (`film_person_precondition`).
export async function writeRecordEvidence(env,input){
 const person=personId(input?.personId),expected=fenced.revisionOf(input?.expectedRevision),at=text(input?.at,32);
 if(!Array.isArray(input.records)||input.records.length<1||input.records.length>10)throw failed('film_person_invalid');
 const records=input.records.map(item=>{
  const recordId=personId(item?.recordId);
  if(!SOURCES.has(item.source))throw failed('film_person_invalid');
  return {recordId,source:item.source,evidence:(item.externalIds||[]).map(entry=>evidenceOf(entry,recordId,at)),aliases:(item.aliases||[]).map(entry=>aliasOf(entry,recordId,at)),credits:(item.credits||[]).map(entry=>creditOf(entry,recordId,at)),corrections:(item.corrections||[]).map(entry=>correctionOf(entry,recordId,at))};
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
  out.push([fenced.assertSql('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND generation=? AND claims=?)'),[authority.generation,authority.claims]]);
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
  for(const record of records){
   statements.push(['INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(record_id) DO NOTHING',[record.recordId,person,record.source,at,at]]);
   // The record must belong to this Person now: a merge or split that moved it fails the whole batch.
   statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)'),[record.recordId,person]]);
   for(const item of record.evidence){
    // Ordinary (re-)observation never clears a stored conflict: a conflicting row stays conflicting and untrusted, a conflict may be ADDED, and only a first or a non-conflicting row follows the incoming trust.
    statements.push(['INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id,scheme,value) DO UPDATE SET conflicting=MAX(person_record_external_id.conflicting,excluded.conflicting),trusted=CASE WHEN MAX(person_record_external_id.conflicting,excluded.conflicting)=1 THEN 0 ELSE excluded.trusted END,provenance_json=json_insert(person_record_external_id.provenance_json,\'$.events[#]\',json(?)) WHERE (excluded.conflicting=1 AND NOT '+EVENT_STORED+') OR (excluded.conflicting=0 AND person_record_external_id.conflicting=0 AND person_record_external_id.trusted IS NOT excluded.trusted)',[item.recordId,person,item.scheme,item.value,item.trusted,item.conflicting,item.source,item.obtained,item.observedAt,item.provenance,item.event,item.event]]);
    keys.set(item.scheme+'\u0000'+item.value,[item.scheme,item.value]);
   }
   for(const item of record.aliases)statements.push(['INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id,kind,value,source) DO NOTHING',[item.recordId,person,item.kind,item.value,item.source,item.language,item.type,item.observedAt,item.provenance]]);
   for(const item of record.credits)statements.push(['INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(film_id,record_id,role,source,source_ordinal) DO UPDATE SET character=COALESCE(film_person_credit_record.character,excluded.character),source_value=COALESCE(film_person_credit_record.source_value,excluded.source_value) WHERE (film_person_credit_record.character IS NULL AND excluded.character IS NOT NULL) OR (film_person_credit_record.source_value IS NULL AND excluded.source_value IS NOT NULL)',[item.filmId,item.recordId,person,item.role,item.source,item.sourceOrdinal,item.character,item.sourceValue,item.observedAt]]);
   for(const item of record.corrections){
    statements.push(["UPDATE person_record_external_id SET conflicting=0,trusted=?,provenance_json=json_insert(provenance_json,'$.events[#]',json(?)) WHERE record_id=? AND scheme=? AND value=? AND conflicting=1 AND NOT "+EVENT_STORED_BARE+"",[item.trusted,item.event,item.recordId,item.scheme,item.value,item.event]]);
    // The row must exist and carry exactly this correction afterwards (an absent row, or one a different correction already cleared, fails the batch).
    statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND conflicting=0 AND trusted=? AND '+EVENT_STORED+')'),[item.recordId,item.scheme,item.value,item.trusted,item.event]]);
    keys.set(item.scheme+'\u0000'+item.value,[item.scheme,item.value]);
   }
  }
  if(authority.claims==='enforce')for(const [scheme,value] of keys.values())statements.push(...claimStatements(scheme,value,expected+1));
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

// The read-only validation O1 runs after the apply (see docs/runbooks/canonical-person-0062-apply.md). Every query returns one row with a `value`; none writes. Objects are checked by exact name.
const quoted=names=>names.map(name=>"'"+name+"'").join(',');
const count=(type,names)=>"SELECT COUNT(*) AS value FROM sqlite_master WHERE type='"+type+"' AND name IN ("+quoted(names)+")";
export const VALIDATION_QUERIES=Object.freeze({
 schemaVersion:"SELECT version AS value FROM schema_contract WHERE id=1",
 tables:count('table',PERSON_OBJECTS.tables),
 indexes:count('index',PERSON_OBJECTS.indexes),
 triggers:count('trigger',PERSON_OBJECTS.triggers),
 authority:"SELECT mode||'/'||claims||'/'||generation AS value FROM canonical_person_authority WHERE id=1",
 fence:"SELECT ok AS value FROM canonical_person_cas WHERE id=1",
 emptyRows:"SELECT (SELECT COUNT(*) FROM person_record)+(SELECT COUNT(*) FROM person_record_external_id)+(SELECT COUNT(*) FROM person_record_alias)+(SELECT COUNT(*) FROM film_person_credit_record)+(SELECT COUNT(*) FROM person_key_claim)+(SELECT COUNT(*) FROM person_redirect)+(SELECT COUNT(*) FROM person_merge)+(SELECT COUNT(*) FROM person_merge_member) AS value",
 legacyUntouched:"SELECT (SELECT COUNT(*) FROM person)||'/'||(SELECT COUNT(*) FROM person_external_id)||'/'||(SELECT COUNT(*) FROM person_alias)||'/'||(SELECT COUNT(*) FROM film_person_credit) AS value",
});
export const EXPECTED_VALIDATION=Object.freeze({schemaVersion:62,tables:PERSON_OBJECTS.tables.length,indexes:PERSON_OBJECTS.indexes.length,triggers:PERSON_OBJECTS.triggers.length,authority:'legacy/off/0',fence:1,emptyRows:0});
