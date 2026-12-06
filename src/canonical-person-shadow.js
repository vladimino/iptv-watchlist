// AIR-755 / ADR 0236 (Accepted) card S4, ADR 0242 (Accepted). The IDENTITY-FIRST SHADOW of the standing Person and credit writers. The fenced writers of src/canonical-mutations.js (`mutatePerson`, `mutateFilm` credits, `mergeFilms`) are the only
// standing writers of the legacy `person`, `person_external_id`, `person_alias` and `film_person_credit` (tests/canonical-person-writer-inventory.mjs proves the list). Until O3 the legacy rows stay authoritative; this module gives each of them the
// statements that keep the derived shadow of migration 0058 (person_record, per-record evidence and aliases, lossless credits, claims) current IN THE SAME D1 BATCH, so no committed legacy change is ever invisible to the shadow and no baseline (O2) has a
// delta it cannot see. From O3 the same statements are the writer contract of the compatibility projection (the batch writes both shapes): nothing here branches on the authority mode, the mode and generation are only ASSERTED.
// DORMANT: a deploy applies no migration. While the schema is absent (before O1) a writer takes one read of sqlite_master and appends ONE assertion that the schema is still absent at commit time, so a migration applied between the read and the commit
// rolls the batch back (a retryable `film_person_precondition`) instead of committing an unshadowed change. A partial schema fails closed (`canonical_person_schema`), an unreadable one is `film_person_unavailable`.
// IDENTITY FIRST (ADR 0242). A record is admitted ONCE, at its first write, and its membership is decided by the native key of its own id: the native sibling of a record (`person:tmdb_actor/<id>` and `person:tmdb_director/<id>`, `person:actor/<slug>` and
// `person:director/<slug>`) that already has a holder gives the new record to THAT Person (a retired `person_redirect` id for the legacy row), so a proven key never creates a second Person; otherwise the record is its own Person (the 1:1 mapping of decision 11).
// The premise (the sibling is still held by the same Person, or still has no record) is asserted inside the batch. A record that already has a membership keeps it: the writer follows `person_record`, never its own id. Bridge evidence (imdb_nm, wikidata,
// tmdb_person on a Letterboxd record) is stored as per-record evidence and never decides membership here: a union it proposes is decided by `mergePersons` (card S2) over the stored evidence.
// The holder is DERIVED INSIDE THE BATCH from `person_record` (set-based statements), so there is no stale membership copy to fence; the holder's `canonical_revision` is BUMPED in the batch, so a merge or split that read it earlier fails closed.
// Stored: ids, keys and ordinals the legacy write already carries; no new payload, name or personal data.
import {database,failed,many,one} from './film-person-authority.js';
import {KEYS_PER_CLAIM_CHUNK,OBTAINED,claimsOfKeys,claimsOfList,isNativeRow,nativeKeyOf,normalizeShadowRecords,readPersonSchema,recordWriteStatements,typedLegacyKey,validKey} from './canonical-person-key.js';
// `sql` is what the fenced writers hand in: {assertSql, BUMP} of src/canonical-mutations.js (this module never imports them, so the Worker scope has no cycle).

// The shadow adds statements to the writer's own batch (legacy statements are capped at MUTATION_STATEMENT_CAP). The shadow of one writer call is at most this many more; a call that needs more is refused `film_person_bounded` before the database is touched.
// Derived, not chosen: the legacy writer accepts at most MUTATION_STATEMENT_CAP (60) statements, so at most 58 evidence rows (one statement each) and 58 aliases (10 per statement, 6 statements); the fixed part (proof, record, fences, claims, bumps, redirect) is at most 14. 58+6+14 = 78, rounded to 80.
export const SHADOW_STATEMENT_ALLOWANCE=80;
// Credit persons of one Film write: one D1 statement binds at most 100 values and the id list is bound once per statement.
export const SHADOW_CREDIT_PERSONS_MAX=80;
const PERSON_ID=/^person:.+/;
const assertion=(sql,condition,params=[])=>[sql.assertSql(condition),params];
const marks=list=>list.map(()=>'?').join(',');
const sortedUnique=values=>[...new Set(values)].sort((a,b)=>a<b?-1:a>b?1:0);

// ---- pure: source and native sibling of a record id (the same functions as the migration's native rule) ----
export function recordSourceOf(recordId){
 if(/^person:tmdb_(actor|director)\//.test(recordId))return 'tmdb';
 if(/^person:(actor|director)\//.test(recordId))return 'letterboxd';
 return 'role';
}
// The other role record of the same native key, or null (a record with no native key has none).
export function nativeSiblingOf(recordId){
 const key=nativeKeyOf(recordId);
 if(!key)return null;
 if(recordId.startsWith('person:tmdb_actor/'))return 'person:tmdb_director/'+key.value;
 if(recordId.startsWith('person:tmdb_director/'))return 'person:tmdb_actor/'+key.value;
 if(recordId.startsWith('person:actor/'))return 'person:director/'+key.value;
 if(recordId.startsWith('person:director/'))return 'person:actor/'+key.value;
 return null;
}
const isDirectorForm=recordId=>recordId.startsWith('person:tmdb_director/')||recordId.startsWith('person:director/');
// The same two functions as SQL over a column expression `c` (record id).
const siblingSql=c=>"(CASE WHEN "+c+" GLOB 'person:tmdb_actor/*' THEN 'person:tmdb_director/'||substr("+c+",19) WHEN "+c+" GLOB 'person:tmdb_director/*' THEN 'person:tmdb_actor/'||substr("+c+",22) WHEN "+c+" GLOB 'person:actor/*' THEN 'person:director/'||substr("+c+",14) WHEN "+c+" GLOB 'person:director/*' THEN 'person:actor/'||substr("+c+",17) END)";
const sourceSql=c=>"(CASE WHEN "+c+" GLOB 'person:tmdb_actor/*' OR "+c+" GLOB 'person:tmdb_director/*' THEN 'tmdb' WHEN "+c+" GLOB 'person:actor/*' OR "+c+" GLOB 'person:director/*' THEN 'letterboxd' ELSE 'role' END)";
const DIRECTOR_SQL=c=>"("+c+" GLOB 'person:tmdb_director/*' OR "+c+" GLOB 'person:director/*')";

// ---- the schema state of one writer call ----
// {state:'absent'} before O1; {state:'ready', mode, generation}. A partial or unreadable schema never lets a legacy write commit unshadowed.
export async function readShadowPlan(env){
 const schema=await readPersonSchema(env);
 if(schema.verdict==='absent')return {state:'absent'};
 if(schema.verdict==='ready')return {state:'ready',mode:schema.mode,generation:schema.generation};
 throw failed(schema.verdict==='unreadable'?'film_person_unavailable':'canonical_person_schema');
}
// The commit-time proof of the state the plan was made in: absent stays absent, or the authority is at the generation and mode read (a mode flip between the read and the commit rolls the batch back).
const ABSENT_TABLES="'canonical_person_authority','person_record','person_record_external_id','person_record_alias','film_person_credit_record','person_key_claim','person_redirect','person_merge','person_merge_member','canonical_person_cas'";
export function shadowProof(sql,plan){
 if(plan.state==='absent')return [assertion(sql,"NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ("+ABSENT_TABLES+"))")];
 return [assertion(sql,'EXISTS (SELECT 1 FROM canonical_person_authority WHERE id=1 AND generation=? AND mode=?)',[plan.generation,plan.mode])];
}

// ---- mutatePerson ----
// What the legacy Person write carries, as shadow records: its typed identity evidence and its source aliases. An id that is not a typed Person key (scheme and value form of ADR 0236 decision 2) is not stored as evidence: it is never invented or
// coerced. A native row is fixed (ADR 0242 decision 1): the caller's trust and conflict flags never apply to it. A committed `removeExternalIds` of a non-native key is mirrored as a rejected assertion (a retraction event on the row, raw evidence kept); a native key is never revoked by it.
function shadowRecordOf(id,person,at){
 const source=recordSourceOf(id);
 const externalIds=[];
 for(const item of person.externalIds||[]){
  const typed=typedLegacyKey(item?.scheme,item?.value);
  if(!typed)continue;
  const {scheme,value}=typed;
  const native=isNativeRow(id,scheme,value);
  const conflicting=!native&&item.conflicting?true:false;
  const prov=item.provenance&&typeof item.provenance==='object'?item.provenance:null;
  externalIds.push({scheme,value,trusted:native?true:(item.trusted&&!conflicting?true:false),conflicting,source:typeof prov?.source==='string'&&prov.source?prov.source.slice(0,64):source,obtained:OBTAINED.includes(prov?.obtained)?prov.obtained:'legacy',observedAt:at,provenance:item.provenance??null});
 }
 // A committed legacy removal is a RETRACTION, not a deletion: the shadow row becomes a rejected assertion with its event (raw evidence stays), so the claim no longer counts it. A native key is never revoked by a bridge removal.
 // The legacy writer deletes BEFORE it upserts, so a removal of a key that the same call upserts (under the same typed key, whatever alias scheme either used) is a replacement: the final fact is the upsert, never a rejection.
 const upserted=new Set(externalIds.map(item=>item.scheme+'\u0000'+item.value));
 for(const item of person.removeExternalIds||[]){
  const typed=typedLegacyKey(item?.scheme,item?.value);
  if(!typed||isNativeRow(id,typed.scheme,typed.value)||upserted.has(typed.scheme+'\u0000'+typed.value))continue;
  externalIds.push({scheme:typed.scheme,value:typed.value,trusted:false,conflicting:true,source,obtained:'legacy',observedAt:at,provenance:{reason:'legacy_retraction'}});
 }
 const aliases=[];
 for(const item of person.aliases||[]){
  const kind=typeof item?.kind==='string'&&item.kind?item.kind.slice(0,64):'name';
  const prov=item?.provenance&&typeof item.provenance==='object'?item.provenance:null;
  aliases.push({kind,value:item.value,source:typeof prov?.source==='string'&&prov.source?prov.source.slice(0,64):source,type:kind,observedAt:at,provenance:item.provenance??null});
 }
 return {recordId:id,source,externalIds,aliases};
}
// Where a record belongs, decided identity-first, read outside the batch and PROVEN inside it, in this order: an existing membership; the holder of its NATIVE sibling (native identity wins over every bridge); the single holder that the CLAIMS of its trusted bridge keys
// agree on, when that holder is COMPATIBLE (holds no record of the same native scheme with another native value: two different native identities are never one human by a bridge alone); else the record itself, a computed candidate whose raw evidence stays.
// The claims join is the existing, bounded resolver (one indexed read of at most BRIDGE_KEYS_MAX keys): no second resolver. An authenticated owner decision cannot be consulted: it is not stored anywhere before card S5, so "the owner said these are different" is NOT
// representable yet; the compatible-bridge admission never waives that constraint, it only omits what is not yet stored.
const BRIDGE_KEYS_MAX=20;
function incompatibleSql(recordId){
 const key=nativeKeyOf(recordId);
 if(!key||!validKey(key.scheme,key.value))return null;
 if(key.scheme==='tmdb_person')return {sql:"EXISTS (SELECT 1 FROM person_record r WHERE r.person_id=? AND r.record_id GLOB 'person:tmdb_*/*' AND r.record_id NOT IN (?,?))",params:['person:tmdb_actor/'+key.value,'person:tmdb_director/'+key.value]};
 return {sql:"EXISTS (SELECT 1 FROM person_record r WHERE r.person_id=? AND (r.record_id GLOB 'person:actor/*' OR r.record_id GLOB 'person:director/*') AND r.record_id NOT IN (?,?))",params:['person:actor/'+key.value,'person:director/'+key.value]};
}
export function bridgeKeysOf(id,person){
 const keys=new Map();
 for(const item of person?.externalIds||[]){
  if(!item||!item.trusted||item.conflicting)continue;
  const typed=typedLegacyKey(item.scheme,item.value);
  if(!typed||isNativeRow(id,typed.scheme,typed.value))continue;
  keys.set(typed.scheme+'\u0000'+typed.value,[typed.scheme,typed.value]);
 }
 return [...keys.values()];
}
export async function planRecord(db,recordId,bridgeKeys=[]){
 const row=await one(db,'SELECT person_id FROM person_record WHERE record_id=?',[recordId]);
 if(row)return {existing:true,holder:row.person_id,sibling:null};
 const sibling=nativeSiblingOf(recordId);
 if(sibling){
  const held=await one(db,'SELECT person_id FROM person_record WHERE record_id=?',[sibling]);
  if(held)return {existing:false,holder:held.person_id,sibling,siblingHolder:held.person_id};
 }
 const plan={existing:false,holder:recordId,sibling};
 if(bridgeKeys.length&&bridgeKeys.length<=BRIDGE_KEYS_MAX){
  const holders=await many(db,'SELECT DISTINCT person_id FROM person_key_claim WHERE (scheme,value) IN (VALUES '+bridgeKeys.map(()=>'(?,?)').join(',')+')',bridgeKeys.flat());
  if(holders.length===1){
   const candidate=holders[0].person_id;
   const incompatible=incompatibleSql(recordId);
   const clash=incompatible&&await one(db,'SELECT '+incompatible.sql+' AS x',[candidate,...incompatible.params]).then(row=>row&&Number(row.x)===1);
   if(!clash)return {...plan,holder:candidate,bridge:{holder:candidate,keys:bridgeKeys}};
  }
 }
 return plan;
}
// The holder this legacy write is planned under, for the legacy identity veto (a trusted key another legacy Person owns is not a collision when that Person's record is held by the SAME holder). null before the schema exists or when it is not ready: the veto then stays exactly as it was.
export async function plannedHolderOf(env,plan,id,person){
 if(plan.state!=='ready'||!PERSON_ID.test(id))return null;
 return planRecord(database(env),id,bridgeKeysOf(id,person));
}
// The shadow statements of ONE `mutatePerson` call, to be appended after the legacy Person statements and before the legacy BUMP (the record references the legacy row it was just upserted).
// Returns the list; an absent schema returns only the proof.
export async function personShadowStatements(env,sql,plan,{id,person,at,planned}){
 const out=[...shadowProof(sql,plan)];
 if(plan.state==='absent')return out;
 if(!PERSON_ID.test(id))throw failed('film_person_invalid');
 const db=database(env);
 const where=planned||await planRecord(db,id,bridgeKeysOf(id,person));
 const holder=where.holder;
 if(where.existing)out.push(assertion(sql,'EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)',[id,holder]));
 else if(where.sibling&&where.siblingHolder)out.push(assertion(sql,'EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)',[where.sibling,where.siblingHolder]));
 else if(where.sibling)out.push(assertion(sql,'NOT EXISTS (SELECT 1 FROM person_record WHERE record_id=?)',[where.sibling]));
 if(where.bridge){
  const marks2=where.bridge.keys.map(()=>'(?,?)').join(',');
  const flat=where.bridge.keys.flat();
  out.push(assertion(sql,'NOT EXISTS (SELECT 1 FROM person_record WHERE record_id=?) AND NOT EXISTS (SELECT 1 FROM person_key_claim WHERE (scheme,value) IN (VALUES '+marks2+') AND person_id<>?) AND EXISTS (SELECT 1 FROM person_key_claim WHERE (scheme,value) IN (VALUES '+marks2+') AND person_id=?)',[id,...flat,holder,...flat,holder]));
  const incompatible=incompatibleSql(id);
  if(incompatible)out.push(assertion(sql,'NOT '+incompatible.sql,[holder,...incompatible.params]));
 }
 // The holder is a live Person and not a retired id.
 out.push(assertion(sql,'EXISTS (SELECT 1 FROM person WHERE id=?) AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id=?)',[holder,holder]));
 const records=normalizeShadowRecords([shadowRecordOf(id,person,at)],at);
 out.push(...recordWriteStatements({person:holder,records,at,bumped:[holder],assertSql:sql.assertSql}));
 // The legacy row of a record that joined another Person is a retired id: it resolves to the holder (and an existing redirect of a merged record is kept).
 if(holder!==id)out.push(['INSERT INTO person_redirect (from_id,to_person_id,at) SELECT record_id,person_id,? FROM person_record WHERE record_id=? AND person_id<>record_id ON CONFLICT(from_id) DO NOTHING',[at,id]]);
 // The legacy BUMP revises the legacy Person `id`; the holder is revised here unless it is that Person.
 if(holder!==id)out.push([sql.BUMP,['person',holder,at]]);
 if(out.length>SHADOW_STATEMENT_ALLOWANCE)throw failed('film_person_bounded');
 return out;
}

// The shadow of the Person STATE writer (`recordPersonState`): its localization alias and held-value alias are legacy `person_alias` rows, so the same batch admits the record where needed, mirrors EVERY legacy alias of the Person into the record's shadow aliases
// (set-based, idempotent, the source from the alias provenance or the record source, never overwriting a stored shadow alias), and revises the current holder, which is not the legacy Person id once the record joined another Person or was merged away.
export async function stateShadowStatements(env,sql,plan,{id,at}){
 const out=await personShadowStatements(env,sql,plan,{id,person:{externalIds:[],aliases:[]},at});
 if(plan.state==='absent')return out;
 out.push(["INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) SELECT r.record_id,r.person_id,a.kind,a.value,COALESCE(NULLIF(json_extract(a.provenance_json,'$.source'),''),"+sourceSql('r.record_id')+"),NULL,a.kind,?,a.provenance_json FROM person_alias a JOIN person_record r ON r.record_id=a.person_id WHERE a.person_id=? AND length(a.value) BETWEEN 1 AND 300 AND length(a.kind) BETWEEN 1 AND 64 AND json_valid(COALESCE(a.provenance_json,'null')) ON CONFLICT(record_id,kind,value,source) DO NOTHING",[at,id]]);
 if(out.length>SHADOW_STATEMENT_ALLOWANCE)throw failed('film_person_bounded');
 return out;
}

// ---- mutateFilm credits and mergeFilms ----
// Set-based admission of the records of credited Persons: a missing record joins the holder of its native sibling or is its own Person. Two statements, the actor forms first, so a Person credited as actor AND director in one write is admitted once.
function admitStatements(where,params,at){
 const admit=(extra)=>["INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) SELECT p.id,COALESCE((SELECT r.person_id FROM person_record r WHERE r.record_id="+siblingSql('p.id')+"),p.id),"+sourceSql('p.id')+",?,? FROM person p WHERE "+where+" AND NOT EXISTS (SELECT 1 FROM person_record x WHERE x.record_id=p.id) AND "+extra,[at,at,...params]];
 return [admit('NOT '+DIRECTOR_SQL('p.id')),admit(DIRECTOR_SQL('p.id'))];
}
// A record admitted through the credit path (or a merge) carries the legacy key and name facts the legacy Person already holds: they are mirrored set-based, typed by the same mapping as `typedLegacyKey`, idempotent, never overwriting a stored shadow row. A native key is forced trusted and not
// rejected (ADR 0242). A legacy key that maps to no typed key is not mirrored (it stays in the legacy table, authority before O3, and in the baseline).
const TYPED_SCHEME_SQL="(CASE WHEN e.scheme IN ('tmdb','tmdb_person') AND e.value NOT GLOB '*[^0-9]*' AND e.value GLOB '[1-9]*' AND length(e.value)<=12 THEN 'tmdb_person' WHEN e.scheme IN ('imdb','imdb_nm') AND e.value GLOB 'nm[0-9]*' AND substr(e.value,3) NOT GLOB '*[^0-9]*' AND length(e.value) BETWEEN 9 AND 12 THEN 'imdb_nm' WHEN e.scheme='wikidata' AND e.value GLOB 'Q[1-9]*' AND substr(e.value,2) NOT GLOB '*[^0-9]*' AND length(e.value)<=13 THEN 'wikidata' WHEN e.scheme IN ('letterboxd','letterboxd_person') AND e.value GLOB '[A-Za-z0-9]*' AND e.value NOT GLOB '*[^A-Za-z0-9._-]*' AND length(e.value)<=100 THEN 'letterboxd_person' END)";
function legacyFactsStatements(where,params,at){
 const typed=TYPED_SCHEME_SQL;
 const native="(("+typed+"='tmdb_person' AND (r.record_id='person:tmdb_actor/'||e.value OR r.record_id='person:tmdb_director/'||e.value)) OR ("+typed+"='letterboxd_person' AND (r.record_id='person:actor/'||e.value OR r.record_id='person:director/'||e.value)))";
 return [
  ["INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) SELECT r.record_id,r.person_id,"+typed+",e.value,CASE WHEN "+native+" THEN 1 WHEN e.conflicting=1 THEN 0 ELSE e.trusted END,CASE WHEN "+native+" THEN 0 ELSE e.conflicting END,"+sourceSql('r.record_id')+",'legacy',?,json_object('observation',json_object('source',COALESCE(NULLIF(json_extract(CASE WHEN json_valid(e.provenance_json) THEN e.provenance_json END,'$.source'),''),'legacy'),'obtained','legacy','trusted',CASE WHEN "+native+" THEN 1 WHEN e.conflicting=1 THEN 0 ELSE e.trusted END,'provenance',CASE WHEN json_valid(e.provenance_json) THEN json(e.provenance_json) END,'importedAt',?),'events',json('[]')) FROM person_external_id e JOIN person_record r ON r.record_id=e.person_id WHERE "+typed+" IS NOT NULL AND r.record_id IN (SELECT p.id FROM person p WHERE "+where+") ON CONFLICT(record_id,scheme,value) DO NOTHING",[at,at,...params]],
  ["INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) SELECT r.record_id,r.person_id,a.kind,a.value,COALESCE(NULLIF(json_extract(a.provenance_json,'$.source'),''),"+sourceSql('r.record_id')+"),NULL,a.kind,?,a.provenance_json FROM person_alias a JOIN person_record r ON r.record_id=a.person_id WHERE r.record_id IN (SELECT p.id FROM person p WHERE "+where+") AND length(a.value) BETWEEN 1 AND 300 AND length(a.kind) BETWEEN 1 AND 64 AND json_valid(COALESCE(a.provenance_json,'null')) ON CONFLICT(record_id,kind,value,source) DO NOTHING",[at,...params]],
 ];
}
const redirectStatement=(where,params,at)=>['INSERT INTO person_redirect (from_id,to_person_id,at) SELECT r.record_id,r.person_id,? FROM person_record r WHERE '+where+' AND r.person_id<>r.record_id ON CONFLICT(from_id) DO NOTHING',[at,...params]];
// The holders of the records are revised (a merge, split or reconciliation that read them earlier fails closed); a claim stores its holder's revision after this batch, so the bump comes first.
const bumpStatement=(where,params,at)=>["INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT DISTINCT 'person',r.person_id,1,? FROM person_record r WHERE "+where+" ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1,updated_at=excluded.updated_at",[at,...params]];
const nativeKeysOf=ids=>{
 const keys=new Map();
 for(const id of ids){const key=nativeKeyOf(id);if(key&&validKey(key.scheme,key.value))keys.set(key.scheme+'\u0000'+key.value,[key.scheme,key.value]);}
 return [...keys.values()];
};
// A credit row mirrored from its legacy row. The legacy credit carries no source, character or source value, so the mirror records exactly what is known: source `legacy` (the origin is the legacy authority, NOT a guess from the record id),
// the legacy display ordinal as the ordinal of that origin, and NULL character and source value (unknown, not empty). It never rewrites a (film, record, role) that any source already stored, so a richer contribution is kept as it is.
const LEGACY_ORIGIN='legacy';
const mirrorStatement=(filmWhere,idWhere,params,at)=>["INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) SELECT l.film_id,l.person_id,r.person_id,l.role,'"+LEGACY_ORIGIN+"',l.ordinal,NULL,NULL,? FROM film_person_credit l JOIN person_record r ON r.record_id=l.person_id WHERE "+filmWhere+idWhere+" AND NOT EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.film_id=l.film_id AND c.record_id=l.person_id AND c.role=l.role)",[at,...params]];

// The shadow statements of the credit part of one `mutateFilm` call, appended after the legacy credit statements. upsert: [{personId,role}], remove: [{personId,role}].
export function creditShadowStatements(sql,plan,{filmId,upsert=[],remove=[],at}){
 const out=[...shadowProof(sql,plan)];
 if(plan.state==='absent')return out;
 const ids=sortedUnique(upsert.map(item=>item.personId));
 const touched=sortedUnique([...ids,...remove.map(item=>item.personId)]);
 if(ids.length>SHADOW_CREDIT_PERSONS_MAX||touched.length>SHADOW_CREDIT_PERSONS_MAX)throw failed('film_person_bounded');
 // A legacy removal retracts only the legacy-origin contribution of that (record, role), and runs BEFORE the mirror: a remove and an upsert of the same pair in one call leaves the new legacy credit mirrored. A contribution of another source is not the legacy removal's to delete.
 if(remove.length){
  const pairs=sortedUnique(remove.map(item=>item.personId+'\n'+item.role));
  out.push(["DELETE FROM film_person_credit_record WHERE film_id=? AND source='"+LEGACY_ORIGIN+"' AND (record_id||char(10)||role) IN ("+marks(pairs)+")",[filmId,...pairs]]);
 }
 if(ids.length){
  const where='p.id IN ('+marks(ids)+')';
  out.push(...admitStatements(where,ids,at));
  out.push(...legacyFactsStatements(where,ids,at));
  out.push(redirectStatement('r.record_id IN ('+marks(ids)+')',ids,at));
  out.push(mirrorStatement('l.film_id=?',' AND l.person_id IN ('+marks(ids)+')',[filmId,...ids],at));
 }
 if(touched.length){
  out.push(bumpStatement('r.record_id IN ('+marks(touched)+')',touched,at));
  // every typed key the credited records now carry: their native keys AND the bridge keys admitted with them (legacy facts), through the shared holder derivation.
  out.push(...claimsOfList(nativeKeysOf(ids)));
  for(let index=0;index<ids.length;index+=KEYS_PER_CLAIM_CHUNK){
   const part=ids.slice(index,index+KEYS_PER_CLAIM_CHUNK);
   out.push(...claimsOfKeys('SELECT scheme,value FROM person_record_external_id WHERE record_id IN ('+marks(part)+')',part,[]));
  }
 }
 if(out.length>SHADOW_STATEMENT_ALLOWANCE)throw failed('film_person_bounded');
 return out;
}

// The shadow statements of `mergeFilms`: the survivor's credits are mirrored from its legacy credits (after the legacy adoption), the retired Film's lossless shadow credits follow it first, and the retired Film's shadow rows are deleted
// BEFORE the legacy statement that deletes the retired Film row (the shadow credit references it). `before` goes after the legacy adoption and `retire` right before the legacy deletes.
// Two contributions with the SAME stored identity (record, role, source, source ordinal) but a different character or source value are not one fact, and the identity cannot hold both. Nothing is silently dropped and no source ordinal is rewritten:
// the merge is refused (`person_credit_conflict`) until the conflict is resolved by its owner. Read first for the precise code, asserted again inside the batch for a conflict that appears between the read and the commit.
const CREDIT_CONFLICT_SQL="EXISTS (SELECT 1 FROM film_person_credit_record c JOIN film_person_credit_record s ON s.film_id=? AND s.record_id=c.record_id AND s.role=c.role AND s.source=c.source AND s.source_ordinal=c.source_ordinal WHERE c.film_id=? AND c.source<>'legacy' AND (c.character IS NOT s.character OR c.source_value IS NOT s.source_value))";
export async function assertNoCreditConflict(env,plan,{from,to}){
 if(plan.state!=='ready')return;
 if(await one(database(env),'SELECT '+CREDIT_CONFLICT_SQL+' AS conflict',[to,from]).then(row=>row&&Number(row.conflict)===1))throw failed('person_credit_conflict');
}
export function mergeFilmShadowStatements(sql,plan,{from,to,at}){
 if(plan.state==='absent')return {proof:shadowProof(sql,plan),adopt:[],retire:[]};
 const credited='p.id IN (SELECT person_id FROM film_person_credit WHERE film_id=?)';
 const adopt=[
  ...admitStatements(credited,[to],at),
  ...legacyFactsStatements(credited,[to],at),
  redirectStatement('r.record_id IN (SELECT person_id FROM film_person_credit WHERE film_id=?)',[to],at),
  assertion(sql,'NOT '+CREDIT_CONFLICT_SQL,[to,from]),
  // The contributions of the retired Film that name a source follow it UNCHANGED (film changed; source, source_ordinal, character and source_value kept), where the survivor does not already hold that exact source contribution. The legacy-origin rows are display order, which the legacy adoption re-numbers: they are re-derived below from the merged legacy credits, not copied.
  ['INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) SELECT ?,c.record_id,c.person_id,c.role,c.source,c.source_ordinal,c.character,c.source_value,c.observed_at FROM film_person_credit_record c WHERE c.film_id=? AND c.source<>? AND NOT EXISTS (SELECT 1 FROM film_person_credit_record s WHERE s.film_id=? AND s.record_id=c.record_id AND s.role=c.role AND s.source=c.source AND s.source_ordinal=c.source_ordinal)',[to,from,LEGACY_ORIGIN,to]],
  mirrorStatement('l.film_id=?','',[to],at),
  bumpStatement('r.record_id IN (SELECT person_id FROM film_person_credit WHERE film_id=?) OR r.record_id IN (SELECT record_id FROM film_person_credit_record WHERE film_id=?)',[to,from],at),
  // the native keys of the records the survivor credits: a record admitted just now gives its key to its holder
  ...claimsOfKeys("SELECT 'tmdb_person' AS scheme,substr(c.person_id,19) AS value FROM film_person_credit c WHERE c.film_id=? AND c.person_id GLOB 'person:tmdb_actor/*' UNION SELECT 'tmdb_person',substr(c.person_id,22) FROM film_person_credit c WHERE c.film_id=? AND c.person_id GLOB 'person:tmdb_director/*' UNION SELECT 'letterboxd_person',substr(c.person_id,14) FROM film_person_credit c WHERE c.film_id=? AND c.person_id GLOB 'person:actor/*' UNION SELECT 'letterboxd_person',substr(c.person_id,17) FROM film_person_credit c WHERE c.film_id=? AND c.person_id GLOB 'person:director/*'",[to,to,to,to],[]),
  // and the bridge keys of those records (admitted with them from the legacy facts)
  ...claimsOfKeys('SELECT scheme,value FROM person_record_external_id WHERE record_id IN (SELECT person_id FROM film_person_credit WHERE film_id=?)',[to],[]),
 ];
 return {proof:shadowProof(sql,plan),adopt,retire:[['DELETE FROM film_person_credit_record WHERE film_id=?',[from]]]};
}
