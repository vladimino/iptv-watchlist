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
import {EVENT_STORED,PERSON_ID,PERSON_STATEMENT_CAP,SOURCES,claimsOfList,flag,isNativeRow,json,nativeKeyOf,normalizeShadowRecords,optional,ordinal,personId,readPersonSchema,recordWriteStatements,text,validKey,PERSON_OBJECTS} from './canonical-person-key.js';
// AIR-755: the key forms, the native-key function, the schema probe, the claim SQL and the statement builder moved to the leaf src/canonical-person-key.js (the Worker bundle carries it); this module re-exports them unchanged.
export {KEYS_PER_CLAIM_CHUNK,OBTAINED,PERSON_OBJECTS,PERSON_SCHEMA_VERSION,PERSON_STATEMENT_CAP,SCHEMES,claimRevisionSql,claimStatements,claimsOfKeys,claimsOfList,holderSql,isNativeRow,keyParamsOf,keysOfPersonsSql,nativeIdsSql,nativeKeyOf,nativeSql,normalizeShadowRecords,readPersonSchema,recordWriteStatements,validKey} from './canonical-person-key.js';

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

async function readyAuthority(env){
 const schema=await readPersonSchema(env);
 if(schema.verdict!=='ready')throw failed('canonical_person_schema');
 return schema;
}

// A statement counts as a proof when it is a boolean SQL condition over the shadow tables. `replayItems` is the ONE definition of "this content is already stored": the planner evaluates it,
// and the batch of a replay asserts it in the same transaction as the fence.
function replayItems(person,records){
 const out=[];
 for(const record of records){
  out.push(['EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)',[record.recordId,person]]);
  // A rejected row (ADR 0242: one assertion marked `conflicting`) is never re-trusted by an ordinary re-observation: the old source evidence does not undo the rejection, so a conflicting row also satisfies the incoming evidence; a stored non-conflicting row must already carry the incoming flags.
  for(const item of record.evidence){
   // A conflict observation is stored once its event is in the row's history, whatever happened to the row afterwards: an already consumed event is never applied again.
   if(item.conflicting===1)out.push(['EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND person_id=? AND '+EVENT_STORED+')',[item.recordId,item.scheme,item.value,person,item.event]]);
   else out.push(['EXISTS (SELECT 1 FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=? AND person_id=? AND (conflicting=1 OR (trusted=? AND conflicting=?)))',[item.recordId,item.scheme,item.value,person,item.trusted,item.conflicting]]);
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
 const records=normalizeShadowRecords(input.records,at);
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
  statements.push(...recordWriteStatements({person,records,at,bumped:[person],assertSql:fenced.assertSql}));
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
