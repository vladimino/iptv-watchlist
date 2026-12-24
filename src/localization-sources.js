// AIR-368 / ADR 0099 (Accepted), decision 5. Automatic localization SOURCE values for canonical Film/Person and the one precedence contract
// that resolves the effective title or name: owner > reviewed dictionary > automatic. Inactive: nothing in the Worker imports this module
// (it is not bundled and no route, job or cron calls it), schema 14 is a file only, and while the marker is r2 or prepared the enrichment
// projector stays the only canonical writer, so recordLocalizationSources refuses before it reaches the database.
// - film_localization_source / person_localization_source hold AUTOMATIC candidates only, one row per (entity, source), with the source
//   version, provenance and a replay key. They never hold an owner or a reviewed value and are never written into film_dimension /
//   person_dimension, whose single effective value and owner_review_entry stay the authority of their own domains.
// - resolveLocalization is pure. The loaders only read. compareLocalization classifies what the existing R2 path produced against the
//   resolved value (compare-only: it changes nothing and has no caller yet). AIR-372 consumes resolveLocalization/readLocalization.
import {assertWritable,database,failed,many,one,readAuthority} from './film-person-authority.js';
import {personSearchIndexPresent,planPersonSearchMaintenance} from './person-search-index-writer.js';
import {fenced} from './canonical-mutations.js';
import {planFilmSearchIndexUnit} from './film-search-index-unit.js';
import {LOCALIZATION_SOURCE_CAP,LOCALIZATION_READ_CHUNK,AUTOMATIC_SOURCE_ORDER,POLICY_FIXED_ORDER,POLICY_FILM_RUSSIAN_FIRST,declaredLanguage,OWNER_PROJECTION,isOwnerProjection,resolveLocalization,resolveFilmTitle,ownerCandidatesFromEntries,localizationInputsFromRows,loadLocalizationInputs,readLocalization,compareLocalization,TABLE,checkAutomatic,instant,parse,present,stable} from './localization-resolution.js';
export {LOCALIZATION_SOURCE_CAP,LOCALIZATION_READ_CHUNK,AUTOMATIC_SOURCE_ORDER,POLICY_FIXED_ORDER,POLICY_FILM_RUSSIAN_FIRST,declaredLanguage,OWNER_PROJECTION,isOwnerProjection,resolveLocalization,resolveFilmTitle,ownerCandidatesFromEntries,localizationInputsFromRows,loadLocalizationInputs,readLocalization,compareLocalization};

// The fenced write of automatic source values for ONE entity (a later card calls it; nothing does today). One batch proves the marker
// generation and the entity revision, requires the entity to exist and (for a Film) not to be a redirect, upserts each source only when
// the observation is newer than the stored one, and bumps the revision. A replay (the same request id, the same content) is a no-op that
// returns without a batch; the same request id with other content is refused. Owner, reviewed or dictionary values cannot be written here.
// input: {kind:'film'|'person', id, expectedRevision, at, requestId, sources:[{source,value,sourceVersion,provenance?,observedAt}]}
export async function recordLocalizationSources(env,input){
 const spec=TABLE[input?.kind];
 if(!spec)throw failed('localization_invalid');
 const id=spec.entity==='film'?fenced.filmId(input.id):fenced.personId(input.id);
 const expected=fenced.revisionOf(input.expectedRevision),at=fenced.text(input.at),requestId=fenced.text(input.requestId);
 const tail=fenced.receiptTail(input.receiptMark,{kind:spec.entity,id});
 const list=Array.isArray(input.sources)?input.sources:[];
 if(!list.length||list.length>LOCALIZATION_SOURCE_CAP)throw failed('localization_invalid');
 const seen=new Set();
 for(const item of list){
  if(checkAutomatic(item)||!present(item.sourceVersion)||instant(item.observedAt)===null||seen.has(item.source))throw failed('localization_invalid');
  seen.add(item.source);
 }
 const gate=assertWritable(await readAuthority(env));
 const db=database(env);
 let stored;
 try{stored=await many(db,`SELECT source,value,source_version,provenance_json,request_id,observed_at FROM ${spec.table} WHERE ${spec.column}=?`,[id]);}
 catch(error){throw failed('localization_source_unavailable',error);}
 const known=new Map(stored.map(row=>[row.source,row]));
 const write=[],skipped=[];
 for(const item of list){
  const row=known.get(item.source),value=item.value.trim(),provenance=stable(parse(item.provenance)),observed=instant(item.observedAt);
  if(row&&row.request_id===requestId){
   if(row.value!==value||row.source_version!==item.sourceVersion||stable(parse(row.provenance_json))!==provenance||row.observed_at!==observed)throw failed('localization_replay_mismatch');
   skipped.push({source:item.source,reason:'replay'});continue;
  }
  if(row&&!(observed>row.observed_at)){skipped.push({source:item.source,reason:'stale'});continue;}
  write.push({...item,value,provenance,observedAt:observed});
 }
 if(!write.length)return {id,revision:expected,written:[],skipped};
 const exists=spec.entity==='film'?'EXISTS (SELECT 1 FROM film WHERE id=?) AND NOT EXISTS (SELECT 1 FROM film_redirect WHERE from_id=?)':'EXISTS (SELECT 1 FROM person WHERE id=?)';
 const entities=[{kind:spec.entity,id,expected}];
 const statements=fenced.head(gate,entities);
 statements.push([fenced.assertSql(exists),spec.entity==='film'?[id,id]:[id]]);
 for(const item of write){
  statements.push([`INSERT INTO ${spec.table} (${spec.column},source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(${spec.column},source) DO UPDATE SET value=excluded.value,source_version=excluded.source_version,provenance_json=excluded.provenance_json,request_id=excluded.request_id,observed_at=excluded.observed_at,updated_at=excluded.updated_at WHERE excluded.observed_at>${spec.table}.observed_at`,[id,item.source,item.value,item.sourceVersion,item.provenance,requestId,item.observedAt,at]]);
 }
 statements.push([fenced.BUMP,[spec.entity,id,at]]);
 // AIR-808 S3.2c: a Film's automatic source can change its effective title, so the derived search index unit is replaced in THIS batch (the owner evidence proof rides with it; a Person has
 // no index). Inert while the maintenance gate is closed or the index tables are absent. The source rows written here, as bound (`provenanceJson` is the stored text), overlay the stored rows of the resolution.
 const index=spec.entity==='film'?await planFilmSearchIndexUnit(env,{id,assertSql:fenced.assertSql,localization:{sources:write.map(item=>({source:item.source,value:item.value,sourceVersion:item.sourceVersion,provenanceJson:item.provenance,observedAt:item.observedAt}))}}):null;
 // AIR-982 S2 (ADR 0270 decision 3): a PERSON's automatic source row is a name input of the Person that holds the record, so its search unit is replaced in this same batch (inert while the index tables are
 // absent; a record that no Person holds yet has no unit). The rows are applied as bound, with the writer's own newer-observation guard.
 let people=null;
 if(spec.entity==='person'){
  const holder=(await personSearchIndexPresent(db))?await one(db,'SELECT person_id FROM person_record WHERE record_id=?',[id]):null;
  if(holder)people=await planPersonSearchMaintenance(db,{assertSql:fenced.assertSql,personIds:[holder.person_id],apply:world=>{for(const item of write)world.upsertSource(id,{source:item.source,value:item.value,source_version:item.sourceVersion,provenance_json:item.provenance,observed_at:item.observedAt},{newerOnly:true});}});
 }
 await fenced.commit(env,gate,statements,entities,tail,index?index.statements:(people?people.statements:[]));
 return {id,revision:expected+1,written:write.map(item=>item.source),skipped};
}
