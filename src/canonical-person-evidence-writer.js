// AIR-1013: the one shadow-evidence writer of the Canonical Person, moved verbatim out of src/canonical-person-store.js (S1), which re-exports it. A module of its own because the same-film name link needs it in the Worker
// and the store (repositories, id minting, the O1 validation) stays out of the bundle. It writes the shadow only, with NO legacy projection.
import {assertWritable,database,failed,one,readWriterGate} from './film-person-authority.js';
import {fenced} from './canonical-mutations.js';
import {personSearchIndexPresent,planPersonSearchMaintenance} from './person-search-index-writer.js';
import {EVENT_STORED,PERSON_STATEMENT_CAP,creditEffectPlan,creditEffectStatements,normalizeShadowRecords,personId,readPersonSchema,recordWriteStatements,text} from './canonical-person-key.js';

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
 let statements,index=null;
 if(replay){
  statements=prefix();
  for(const [condition,params] of items)statements.push([fenced.assertSql(condition),params]);
 }else{
  const effect=await creditEffectPlan(db,records.flatMap(record=>record.credits));
  statements=prefix();
  statements.push(...creditEffectStatements(fenced.assertSql,{credits:effect.credits,films:effect.films,at}));
  statements.push(...recordWriteStatements({person,records,at,bumped:[person],assertSql:fenced.assertSql}));
  statements.push([fenced.BUMP,['person',person,at]]);
  entities.push(...effect.films.map(film=>({kind:'film',id:film.id,expected:film.revision})));
  // AIR-982 S2 (ADR 0270 decision 3): the records join THIS Person (the batch proves it) with their source aliases, so the Person's search unit is rewritten in the same fenced batch (nothing while the staged tables are absent).
  if(await personSearchIndexPresent(db))index=await planPersonSearchMaintenance(db,{assertSql:fenced.assertSql,personIds:[person],admits:records.map(record=>record.recordId),present:true,apply:world=>{
   for(const record of records){
    world.admit(record.recordId,person);
    for(const alias of record.aliases)world.upsertAlias(record.recordId,{kind:alias.kind,value:alias.value,source:alias.source,type:alias.type,observed_at:alias.observedAt},{mode:'ignore'});
   }
  }});
 }
 if(statements.length>PERSON_STATEMENT_CAP)throw failed('film_person_bounded');
 try{await fenced.commit(env,gate,statements,entities,replay?[]:tail,index?index.statements:[]);}
 catch(error){
  const message=String(error?.cause?.message||error?.message||error);
  if(/person_key_claim_conflict/.test(message))throw failed('person_key_claim_conflict',error.cause||error);
  if(/person_record_membership|person_record_marker/.test(message))throw failed('film_person_precondition',error.cause||error);
  throw error;
 }
 return replay?{id:person,revision:expected,already:true}:{id:person,revision:expected+1,already:false};
}
