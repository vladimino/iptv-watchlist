// AIR-752 / ADR 0236 (Accepted) card S1. The DORMANT D1 repositories of the Canonical Person schema (migrations/0062_canonical_person.sql).
// Nothing in the Worker imports this module, it is not bundled and no route, job, Task or cron calls it; it needs schema 62, which is applied only by card O1.
// Until the ADR's O3 the legacy role/source rows stay authoritative: these functions maintain the DERIVED SHADOW (person_record, per-record evidence, lossless credits, the claim table)
// and read it. They never write the legacy `person`, `person_external_id`, `person_alias` or `film_person_credit`, never change an authority marker and never enforce a claim by themselves:
// `person_key_claim` is written only while canonical_person_authority.claims is `enforce`, and every batch asserts that same value, so a flip between the read and the commit rolls it back.
//
// One write is ONE D1 batch (the AIR-367 pattern of src/canonical-mutations.js): the Film/Person marker is d1/open at the generation read, the Person `revision` is the expected one, the person
// authority generation and claims switch are the ones read, and the records written still belong to the Person (a merge or split that moved a record fails the batch, the writer re-plans from the new
// membership and never overwrites). A batch that proves false rolls back whole; there is no partial write. A replay of the same input changes no row and does not bump the revision.
import {assertWritable,database,failed,many,one,readWriterGate} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';

export const PERSON_SCHEMA_VERSION=62;
export const PERSON_STATEMENT_CAP=60;
export const SCHEMES=Object.freeze(['tmdb_person','imdb_nm','wikidata','letterboxd_person']);
export const OBTAINED=Object.freeze(['credit','external_ids','bridge','owner','legacy']);
const ROLES=new Set(['director','actor']);
const SOURCES=new Set(['letterboxd','tmdb','role']);
const PERSON_TABLES=Object.freeze(['canonical_person_authority','canonical_person_cas','person_record','person_record_external_id','person_record_alias','film_person_credit_record','person_key_claim','person_redirect','person_merge','person_merge_member']);
const PERSON_ID=/^person:.+/;

const text=(value,max=300)=>{if(typeof value!=='string'||!value||value.length>max)throw failed('film_person_invalid');return value;};
const optional=(value,max=500)=>{if(value===undefined||value===null)return null;if(typeof value!=='string'||value.length>max)throw failed('film_person_invalid');return value;};
const personId=value=>{if(typeof value!=='string'||!PERSON_ID.test(value)||value.length>300)throw failed('film_person_invalid');return value;};
const ordinal=value=>{if(!Number.isInteger(value)||value<0)throw failed('film_person_invalid');return value;};
const json=value=>value===undefined||value===null?null:JSON.stringify(value);

// The role-neutral, opaque, never-reused Person id of ADR 0236 decision 1. It is derived from the FIRST TRUSTED EXTERNAL IDENTITY or, with none, from the first source record, never from a name,
// so a replay mints the same id. `person:h/` plus 24 hex characters of the SHA-256 of a typed input (96 bits).
export async function mintPersonId(input){
 let basis;
 if(input&&typeof input==='object'&&input.scheme!==undefined){
  if(!SCHEMES.includes(input.scheme)||typeof input.value!=='string'||!input.value||input.value.length>200)throw failed('film_person_invalid');
  basis='key:'+input.scheme+':'+input.value;
 }else if(input&&typeof input==='object'&&typeof input.recordId==='string'&&PERSON_ID.test(input.recordId)){
  basis='record:'+input.recordId;
 }else throw failed('film_person_invalid');
 const bytes=new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',new TextEncoder().encode(basis)));
 return 'person:h/'+Array.from(bytes.slice(0,12),byte=>byte.toString(16).padStart(2,'0')).join('');
}

// Read-only probe of the schema, never throws. `absent`: no Person table of schema 62 at all (before O1); `ready`: every table and the authority row; `invalid`: a partial or unexpected schema; `unreadable`: the read failed.
export async function readPersonSchema(env){
 try{
  const db=database(env);
  const found=await many(db,"SELECT name FROM sqlite_master WHERE type='table' AND name IN ("+PERSON_TABLES.map(()=>'?').join(',')+")",[...PERSON_TABLES]);
  if(found.length===0)return {verdict:'absent'};
  if(found.length!==PERSON_TABLES.length)return {verdict:'invalid'};
  const row=await one(db,'SELECT mode,claims,generation FROM canonical_person_authority WHERE id=1');
  const version=await one(db,'SELECT version FROM schema_contract WHERE id=1');
  if(!row||!version||Number(version.version)<PERSON_SCHEMA_VERSION)return {verdict:'invalid'};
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
 if(!SCHEMES.includes(scheme)||typeof value!=='string'||!value||!Number.isInteger(revision)||revision<1)throw failed('film_person_invalid');
 return [
  ['DELETE FROM person_key_claim WHERE scheme=? AND value=?',[scheme,value]],
  ["INSERT INTO person_key_claim (scheme,value,person_id,revision) SELECT scheme,value,MIN(person_id),? FROM person_record_external_id WHERE scheme=? AND value=? AND trusted=1 AND conflicting=0 GROUP BY scheme,value HAVING COUNT(DISTINCT person_id)=1 AND NOT EXISTS (SELECT 1 FROM person_record_external_id WHERE scheme=? AND value=? AND conflicting=1)",[revision,scheme,value,scheme,value]],
 ];
}

function evidenceOf(item,recordId,at){
 if(!item||typeof item!=='object'||!SCHEMES.includes(item.scheme))throw failed('film_person_invalid');
 const obtained=item.obtained??'credit';
 if(!OBTAINED.includes(obtained))throw failed('film_person_invalid');
 return {recordId,scheme:item.scheme,value:text(String(item.value),200),trusted:item.trusted&&!item.conflicting?1:0,conflicting:item.conflicting?1:0,source:text(item.source,64),obtained,observedAt:text(item.observedAt??at,32),provenance:json(item.provenance)};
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

// Writes the shadow of ONE Person: its source records, per-record evidence, aliases and lossless credits, and recomputes the claims of the trusted keys it touched when claims are enforced.
// input: {personId, expectedRevision, at, records:[{recordId, source:'letterboxd'|'tmdb'|'role', externalIds?, aliases?, credits?}], receiptMark?, guards?}
// A record's evidence rows are keyed by that record and are never moved, copied or deleted here. A record that already belongs to ANOTHER Person fails the batch (`film_person_precondition`).
export async function writeRecordEvidence(env,input){
 const person=personId(input?.personId),expected=fenced.revisionOf(input?.expectedRevision),at=text(input?.at,32);
 if(!Array.isArray(input.records)||input.records.length<1||input.records.length>10)throw failed('film_person_invalid');
 const records=input.records.map(item=>{
  const recordId=personId(item?.recordId);
  if(!SOURCES.has(item.source))throw failed('film_person_invalid');
  return {recordId,source:item.source,evidence:(item.externalIds||[]).map(entry=>evidenceOf(entry,recordId,at)),aliases:(item.aliases||[]).map(entry=>aliasOf(entry,recordId,at)),credits:(item.credits||[]).map(entry=>creditOf(entry,recordId,at))};
 });
 const tail=fenced.receiptTail(input.receiptMark,{kind:'person',id:person});
 const authority=await readyAuthority(env);
 const gate=fenced.bindProducerFence(env,assertWritable(await readWriterGate(env)));
 const db=database(env);
 const entities=[{kind:'person',id:person,expected}];
 const statements=fenced.head(gate,entities);
 statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND generation=? AND claims=?)'),[authority.generation,authority.claims]]);
 statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM person WHERE id=? AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id=?))'),[person,person]]);
 for(const guard of input.guards||[]){
  if(!guard||typeof guard.sql!=='string'||!Array.isArray(guard.params))throw failed('film_person_invalid');
  statements.push([fenced.assertSql(guard.sql),guard.params]);
 }
 const keys=new Map();
 for(const record of records){
  statements.push(['INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(record_id) DO NOTHING',[record.recordId,person,record.source,at,at]]);
  // The record must belong to this Person now: a merge or split that moved it fails the whole batch.
  statements.push([fenced.assertSql('EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)'),[record.recordId,person]]);
  for(const item of record.evidence){
   statements.push(['INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id,scheme,value) DO UPDATE SET trusted=excluded.trusted,conflicting=excluded.conflicting WHERE person_record_external_id.trusted IS NOT excluded.trusted OR person_record_external_id.conflicting IS NOT excluded.conflicting',[item.recordId,person,item.scheme,item.value,item.trusted,item.conflicting,item.source,item.obtained,item.observedAt,item.provenance]]);
   keys.set(item.scheme+'\u0000'+item.value,[item.scheme,item.value]);
  }
  for(const item of record.aliases)statements.push(['INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id,kind,value,source) DO NOTHING',[item.recordId,person,item.kind,item.value,item.source,item.language,item.type,item.observedAt,item.provenance]]);
  for(const item of record.credits)statements.push(['INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(film_id,record_id,role,source,source_ordinal) DO UPDATE SET character=COALESCE(film_person_credit_record.character,excluded.character),source_value=COALESCE(film_person_credit_record.source_value,excluded.source_value) WHERE (film_person_credit_record.character IS NULL AND excluded.character IS NOT NULL) OR (film_person_credit_record.source_value IS NULL AND excluded.source_value IS NOT NULL)',[item.filmId,item.recordId,person,item.role,item.source,item.sourceOrdinal,item.character,item.sourceValue,item.observedAt]]);
 }
 if(authority.claims==='enforce')for(const [scheme,value] of keys.values())statements.push(...claimStatements(scheme,value,expected+1));
 // A replay writes nothing: the revision moves only when a statement above changed a row. D1 offers no per-batch changes(), so the bump is conditional on a content probe taken BEFORE the batch.
 if(statements.length>PERSON_STATEMENT_CAP)throw failed('film_person_bounded');
 const before=await shadowDigest(db,person,records);
 if(before.same&&before.complete)return {id:person,revision:expected,already:true};
 statements.push([fenced.BUMP,['person',person,at]]);
 try{await fenced.commit(env,gate,statements,entities,tail);}
 catch(error){
  const message=String(error?.cause?.message||error?.message||error);
  if(/person_key_claim_conflict/.test(message))throw failed('person_key_claim_conflict',error.cause||error);
  if(/person_record_membership|person_record_marker/.test(message))throw failed('film_person_precondition',error.cause||error);
  throw error;
 }
 return {id:person,revision:expected+1,already:false};
}

// True (`complete`) when every row the input would write already exists with the same decisive content, so a replay changes nothing and does not bump the revision.
async function shadowDigest(db,person,records){
 let same=true;
 for(const record of records){
  const row=await one(db,'SELECT person_id FROM person_record WHERE record_id=?',[record.recordId]);
  if(!row||row.person_id!==person){same=false;break;}
  for(const item of record.evidence){
   const found=await one(db,'SELECT trusted,conflicting FROM person_record_external_id WHERE record_id=? AND scheme=? AND value=?',[item.recordId,item.scheme,item.value]);
   if(!found||found.trusted!==item.trusted||found.conflicting!==item.conflicting){same=false;break;}
  }
  if(!same)break;
  for(const item of record.aliases){
   if(!await one(db,'SELECT 1 AS x FROM person_record_alias WHERE record_id=? AND kind=? AND value=? AND source=?',[item.recordId,item.kind,item.value,item.source])){same=false;break;}
  }
  if(!same)break;
  for(const item of record.credits){
   const found=await one(db,'SELECT character,source_value FROM film_person_credit_record WHERE film_id=? AND record_id=? AND role=? AND source=? AND source_ordinal=?',[item.filmId,item.recordId,item.role,item.source,item.sourceOrdinal]);
   if(!found||(found.character===null&&item.character!==null)||(found.source_value===null&&item.sourceValue!==null)){same=false;break;}
  }
  if(!same)break;
 }
 return {same,complete:true};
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

// The read-only validation O1 runs after the apply (see docs/runbooks/canonical-person-0062-apply.md). Every query returns one row with a `count` or a verdict; none writes.
export const VALIDATION_QUERIES=Object.freeze({
 schemaVersion:"SELECT version AS value FROM schema_contract WHERE id=1",
 tables:"SELECT COUNT(*) AS value FROM sqlite_master WHERE type='table' AND name IN ('canonical_person_authority','canonical_person_cas','person_record','person_record_external_id','person_record_alias','film_person_credit_record','person_key_claim','person_redirect','person_merge','person_merge_member')",
 authority:"SELECT mode||'/'||claims||'/'||generation AS value FROM canonical_person_authority WHERE id=1",
 emptyRows:"SELECT (SELECT COUNT(*) FROM person_record)+(SELECT COUNT(*) FROM person_record_external_id)+(SELECT COUNT(*) FROM person_record_alias)+(SELECT COUNT(*) FROM film_person_credit_record)+(SELECT COUNT(*) FROM person_key_claim)+(SELECT COUNT(*) FROM person_redirect)+(SELECT COUNT(*) FROM person_merge)+(SELECT COUNT(*) FROM person_merge_member) AS value",
 triggers:"SELECT COUNT(*) AS value FROM sqlite_master WHERE type='trigger' AND (name LIKE 'canonical_person_%' OR name LIKE 'person_record_%' OR name LIKE 'person_key_claim_%' OR name LIKE 'person_redirect_%' OR name LIKE 'person_merge_%' OR name LIKE 'film_person_credit_record_%')",
 legacyUntouched:"SELECT (SELECT COUNT(*) FROM person)||'/'||(SELECT COUNT(*) FROM person_external_id)||'/'||(SELECT COUNT(*) FROM person_alias)||'/'||(SELECT COUNT(*) FROM film_person_credit) AS value",
});
export const EXPECTED_VALIDATION=Object.freeze({schemaVersion:62,tables:10,authority:'legacy/off/0',emptyRows:0,triggers:43});
