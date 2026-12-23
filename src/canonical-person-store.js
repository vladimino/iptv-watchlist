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
import {database,failed,many,one} from './film-person-authority.js';
import {PERSON_ID,personId,validKey,PERSON_OBJECTS} from './canonical-person-key.js';
export {writeRecordEvidence} from './canonical-person-evidence-writer.js';
// AIR-755: the key forms, the native-key function, the schema probe, the claim SQL and the statement builder moved to the leaf src/canonical-person-key.js (the Worker bundle carries it); this module re-exports them unchanged.
export {resolvePersonId,OBTAINED,PERSON_OBJECTS,PERSON_SCHEMA_VERSION,PERSON_STATEMENT_CAP,SCHEMES,claimRevisionSql,claimStatements,claimsOfKeys,claimsOfList,creditEffectPlan,creditEffectStatements,creditFilmRevisions,filmRevisionStatements,holderSql,isNativeRow,keyParamsOf,keysOfPersonsSql,movingCreditFilmStatements,movingCreditFilms,nativeIdsSql,nativeKeyOf,nativeSql,normalizeShadowRecords,readPersonSchema,recordWriteStatements,validKey} from './canonical-person-key.js';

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
