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
import {canonicalPersons} from './domain/canonical-person.js';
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
// Where a record belongs, decided identity-first, read outside the batch and PROVEN inside it, in this order: an existing membership; the holder of its NATIVE sibling (native identity wins over every bridge); else the decision of the SHARED resolver
// (`canonicalPersons`, evidence mode) over the complete evidence neighborhood of the incoming record: every existing record that holds ANY key the incoming record carries (trusted or not, claimed or not; native records by id) together with ALL records and
// evidence rows of their holders. The incoming record is admitted to a holder only when the resolver puts it in ONE human with records of exactly ONE holder and that human contains every record of that holder; a conflicting key (`conflicting_keys`), two holders or an
// unresolved fact leave it its own record, a computed candidate whose raw evidence is kept. A claim is an effective mapping, not proof of compatibility, so claims take no part in the decision. The fence in the batch asserts the facts the decision stood on (the
// revision of every holder read, and the count of evidence rows and native records of the keys read), so a competing fact written in between fails the whole batch and the writer replans. An authenticated owner decision cannot be consulted: it is not stored anywhere
// before card S5, so it is neither waived nor faked. Bounds (exact): at most NEIGHBOR_HOLDERS_MAX holders, NEIGHBOR_RECORDS_MAX records and NEIGHBOR_ROWS_MAX evidence rows; a neighborhood that does not fit is NOT judged on a truncated sample, the record stays its own
// candidate and a later reconciliation (S3) decides it.
const NEIGHBOR_HOLDERS_MAX=8,NEIGHBOR_RECORDS_MAX=200,NEIGHBOR_ROWS_MAX=600,KEY_LOOKUP_CHUNK=40,NEIGHBOR_STATEMENT_ALLOWANCE=10;
const stubRecord=id=>({id,original:null,aliases:[],localization:null});
function incompatibleSql(recordId){
 const key=nativeKeyOf(recordId);
 if(!key||!validKey(key.scheme,key.value))return null;
 if(key.scheme==='tmdb_person')return {sql:"EXISTS (SELECT 1 FROM person_record r WHERE r.person_id=? AND r.record_id GLOB 'person:tmdb_*/*' AND r.record_id NOT IN (?,?))",params:['person:tmdb_actor/'+key.value,'person:tmdb_director/'+key.value]};
 return {sql:"EXISTS (SELECT 1 FROM person_record r WHERE r.person_id=? AND (r.record_id GLOB 'person:actor/*' OR r.record_id GLOB 'person:director/*') AND r.record_id NOT IN (?,?))",params:['person:actor/'+key.value,'person:director/'+key.value]};
}
// The typed evidence the incoming record carries, as resolver rows (all of it: trusted or not, rejected rows too: what is rejected still constrains nothing but is part of the decision input).
export function incomingRowsOf(id,person){
 return shadowRecordOf(id,person||{},'').externalIds.map(item=>({recordId:id,scheme:item.scheme,value:item.value,trusted:Boolean(item.trusted),conflicting:Boolean(item.conflicting),obtained:item.obtained}));
}
const nativeRecordIdsOf=([scheme,value])=>scheme==='tmdb_person'?['person:tmdb_actor/'+value,'person:tmdb_director/'+value]:scheme==='letterboxd_person'?['person:actor/'+value,'person:director/'+value]:[];
const chunked=(list,size)=>{const out=[];for(let index=0;index<list.length;index+=size)out.push(list.slice(index,index+size));return out;};
// The neighborhood of a set of incoming records: the CLOSURE of their evidence under the resolver's competing-edge contract. Start from the keys the incoming records carry; every existing record holding any known key (trusted or not, claimed or not; native
// records by id) puts its holder in; ALL records and evidence rows of those holders are read; every key those rows carry is a known key in turn (it can compete with a third holder) and is looked up the same way, until no new key or holder appears. A closure that does not
// fit the bounds is NOT judged ({bounded:true}). The read is one consistent snapshot by proof: the holder revisions are read before AND after the evidence and must be equal (a shadow write to a holder bumps it), and the key-lookup row counts and native-record count are
// returned for the batch fence, so a competing write to a holder, to a key outside the read holders or to a native record fails the batch.
const NEIGHBOR_KEYS_MAX=200,NEIGHBOR_ROUNDS_MAX=6,NEIGHBOR_SNAPSHOT_TRIES=3;
const keyId=([scheme,value])=>scheme+'\u0000'+value;
async function readHolderRevisions(db,holders){
 const revisions=new Map(holders.map(id=>[id,0]));
 if(holders.length)for(const row of await many(db,"SELECT id,revision FROM canonical_revision WHERE kind='person' AND id IN ("+marks(holders)+')',holders))revisions.set(row.id,Number(row.revision));
 return revisions;
}
async function readNeighborhoodOnce(db,start){
 const known=new Map(start.map(key=>[keyId(key),key]));
 const looked=new Set();
 const keyChunks=[]; // {keys,count}: the exact lookups, asserted again in the batch
 const found=new Map(); // record id -> holder
 let holders=[],records=[],rows=[],nativeIds=[],nativeCount=0,pre=new Map();
 for(let round=0;round<=NEIGHBOR_ROUNDS_MAX;round+=1){
  const todo=[...known.entries()].filter(([id])=>!looked.has(id)).map(([,key])=>key).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:a[1]<b[1]?-1:a[1]>b[1]?1:0);
  if(!todo.length)break;
  if(round===NEIGHBOR_ROUNDS_MAX||known.size>NEIGHBOR_KEYS_MAX)return {bounded:true};
  for(const part of chunked(todo,KEY_LOOKUP_CHUNK)){
   const got=await many(db,'SELECT record_id,person_id FROM person_record_external_id WHERE (scheme,value) IN (VALUES '+part.map(()=>'(?,?)').join(',')+')',part.flat());
   for(const row of got)found.set(row.record_id,row.person_id);
   keyChunks.push({keys:part,count:got.length});
   for(const key of part)looked.add(keyId(key));
  }
  const newNative=sortedUnique([...known.values()].flatMap(nativeRecordIdsOf)).filter(id=>!nativeIds.includes(id));
  for(const part of chunked(newNative,90)){
   for(const row of await many(db,'SELECT record_id,person_id FROM person_record WHERE record_id IN ('+marks(part)+')',part)){nativeCount+=1;found.set(row.record_id,row.person_id);}
  }
  nativeIds=sortedUnique([...nativeIds,...newNative]);
  holders=sortedUnique([...found.values()].filter(Boolean));
  if(holders.length>NEIGHBOR_HOLDERS_MAX)return {bounded:true};
  if(!holders.length)continue;
  pre=await readHolderRevisions(db,holders);
  records=await many(db,'SELECT record_id,person_id FROM person_record WHERE person_id IN ('+marks(holders)+') LIMIT '+(NEIGHBOR_RECORDS_MAX+1),holders);
  if(records.length>NEIGHBOR_RECORDS_MAX)return {bounded:true};
  rows=await many(db,'SELECT record_id,person_id,scheme,value,trusted,conflicting,obtained FROM person_record_external_id WHERE person_id IN ('+marks(holders)+') LIMIT '+(NEIGHBOR_ROWS_MAX+1),holders);
  if(rows.length>NEIGHBOR_ROWS_MAX)return {bounded:true};
  for(const row of rows){const key=[row.scheme,row.value];if(!known.has(keyId(key)))known.set(keyId(key),key);}
 }
 // consistent snapshot: the holders' revisions read just before the evidence of the last round must still hold after it
 const post=await readHolderRevisions(db,holders);
 if(!holders.every(id=>pre.get(id)===post.get(id)))return {stale:true};
 return {holders,records,rows,revisions:post,keyChunks,keys:[...known.values()],nativeIds,nativeCount};
}
async function readNeighborhood(db,start){
 if(!start.length)return {holders:[],records:[],rows:[],revisions:new Map(),keyChunks:[],keys:[],nativeIds:[],nativeCount:0};
 for(let attempt=0;attempt<NEIGHBOR_SNAPSHOT_TRIES;attempt+=1){
  const nb=await readNeighborhoodOnce(db,start);
  if(!nb.stale)return nb;
 }
 return {bounded:true};
}
// The JOINT decision of the shared resolver for a set of incoming records over one neighborhood: one `canonicalPersons` run over all existing and all incoming records and all their evidence rows (no record is judged alone against the original state).
// A record is admitted to a holder only when its human holds records of exactly ONE holder, contains every record of that holder, and the resolver leaves no competing edge: incompatible candidates stay singleton humans and join nothing.
function resolveJoint(items,nb){
 const out=new Map();
 if(!nb.holders.length)return out;
 const holderOf=new Map(nb.records.map(row=>[row.record_id,row.person_id]));
 const incomingIds=new Set(items.map(item=>item.id));
 const model=canonicalPersons({
  persons:[...nb.records.map(row=>stubRecord(row.record_id)),...items.filter(item=>!holderOf.has(item.id)).map(item=>stubRecord(item.id))],
  externalIds:[...nb.rows.map(row=>({recordId:row.record_id,scheme:row.scheme,value:row.value,trusted:Number(row.trusted)===1,conflicting:Number(row.conflicting)===1,obtained:row.obtained})),...items.flatMap(item=>item.rows)],
  credits:[],films:[],decisions:[]
 });
 for(const item of items){
  const human=model.humans.find(entry=>entry.id===model.humanOf[item.id]);
  if(!human)continue;
  const members=human.memberIds.filter(member=>!incomingIds.has(member));
  const heldBy=new Set(members.map(member=>holderOf.get(member)));
  if(!members.length||heldBy.size!==1||heldBy.has(undefined))continue;
  const holder=[...heldBy][0];
  if(nb.records.some(row=>row.person_id===holder&&!human.memberIds.includes(row.record_id)))continue;
  out.set(item.id,holder);
 }
 return out;
}
// Decisions for a set of records that have no membership and no native sibling holder: Map id -> {holder,fence} for those admitted. One shared neighborhood read.
export async function admitByResolver(db,items){
 const pending=items.filter(item=>item.rows.length);
 if(!pending.length)return new Map();
 const keys=new Map();
 for(const item of pending)for(const row of item.rows)keys.set(keyId([row.scheme,row.value]),[row.scheme,row.value]);
 const nb=await readNeighborhood(db,[...keys.values()]);
 const out=new Map();
 if(nb.bounded)return out;
 for(const [id,holder] of resolveJoint(pending,nb))out.set(id,{holder,fence:nb});
 return out;
}
// The facts the decision stood on, asserted in the batch: the revision of every holder read (any shadow write to a holder bumps it) and the count of evidence rows and native records of the keys read.
export function admissionFenceStatements(sql,nb){
 const out=[];
 if(nb.holders.length)out.push(assertion(sql,"(SELECT COUNT(*) FROM (VALUES "+nb.holders.map(()=>'(?,?)').join(',')+") v WHERE COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=v.column1),0)=v.column2)=?",[...nb.holders.flatMap(id=>[id,nb.revisions.get(id)]),nb.holders.length]));
 // every lookup the closure made, asserted again with the row count it returned
 for(const chunk of nb.keyChunks)out.push(assertion(sql,'(SELECT COUNT(*) FROM person_record_external_id e WHERE EXISTS (SELECT 1 FROM (VALUES '+chunk.keys.map(()=>'(?,?)').join(',')+') k WHERE k.column1=e.scheme AND k.column2=e.value))=?',[...chunk.keys.flat(),chunk.count]));
 if(nb.nativeIds.length)out.push(assertion(sql,'(SELECT COUNT(*) FROM person_record WHERE record_id IN (SELECT value FROM json_each(?)))=?',[JSON.stringify(nb.nativeIds),nb.nativeCount]));
 return out;
}
export async function planRecord(db,recordId,incoming=[]){
 // ONE read for the record's own membership and its native sibling's (a role sibling of one native identity is one holder): a new record costs one read, not two.
 const sibling=nativeSiblingOf(recordId);
 const rows=await many(db,'SELECT record_id,person_id FROM person_record WHERE record_id IN ('+(sibling?'?,?':'?')+')',sibling?[recordId,sibling]:[recordId]);
 const own=rows.find(row=>row.record_id===recordId);
 if(own)return {existing:true,holder:own.person_id,sibling:null};
 if(sibling){
  const held=rows.find(row=>row.record_id===sibling);
  if(held)return {existing:false,holder:held.person_id,sibling,siblingHolder:held.person_id};
 }
 const plan={existing:false,holder:recordId,sibling};
 const decided=(await admitByResolver(db,[{id:recordId,rows:incoming}])).get(recordId);
 return decided?{...plan,holder:decided.holder,bridge:decided}:plan;
}
// The holder this legacy write is planned under, for the legacy identity veto (a trusted key another legacy Person owns is not a collision when that Person's record is held by the SAME holder). null before the schema exists or when it is not ready: the veto then stays exactly as it was.
// FIRST admission of a legacy Person through a Person write (review at 114b985): a Person with no record yet has already stored typed facts the pending write does not mention. The effective person of the decision is the stored keys, minus the
// write's retractions, overridden by its upserts, so the SAME resolver judges the whole of what the record will carry and the same batch copies it (under the legacy revision fence of the write). A Person that already has a record is unchanged.
export async function firstAdmissionPerson(env,plan,id,person){
 if(plan.state!=='ready'||!PERSON_ID.test(id))return person;
 const db=database(env);
 if(await one(db,'SELECT 1 AS ok FROM person_record WHERE record_id=?',[id]))return person;
 const stored=await many(db,'SELECT scheme,value,trusted,conflicting FROM person_external_id WHERE person_id=? ORDER BY scheme,value LIMIT 200',[id]);
 const gone=new Set((person.removeExternalIds||[]).map(item=>JSON.stringify([String(item.scheme),String(item.value)])));
 const merged=new Map();
 for(const row of stored)if(!gone.has(JSON.stringify([row.scheme,row.value])))merged.set(JSON.stringify([row.scheme,row.value]),{scheme:row.scheme,value:row.value,trusted:Number(row.trusted)===1,conflicting:Number(row.conflicting)===1});
 for(const item of person.externalIds||[])merged.set(JSON.stringify([String(item.scheme),String(item.value)]),item);
 return {...person,externalIds:[...merged.values()]};
}
export async function plannedHolderOf(env,plan,id,person){
 if(plan.state!=='ready'||!PERSON_ID.test(id))return null;
 return planRecord(database(env),id,incomingRowsOf(id,person));
}
// The same admission decision for the records a credit write or a Film merge admits: the credited Persons that have no record yet, no native sibling holder, and carry legacy bridge keys are judged by the SAME resolver over the same neighborhood
// (one shared read). Returns Map id -> {holder,fence}; at most ADMIT_EXPLICIT_MAX per write get an explicit membership (the rest stay their own computed candidates, never wrongly joined, decided later by reconciliation).
const ADMIT_EXPLICIT_MAX=20;
export async function planCreditAdmissions(env,plan,personIds){
 const ids=sortedUnique(personIds);
 if(plan.state!=='ready'||!ids.length||ids.length>SHADOW_CREDIT_PERSONS_MAX)return new Map();
 const db=database(env);
 const absent=(await many(db,'SELECT p.id AS id FROM person p WHERE p.id IN ('+marks(ids)+') AND NOT EXISTS (SELECT 1 FROM person_record r WHERE r.record_id=p.id)',ids)).map(row=>row.id);
 if(!absent.length)return new Map();
 const siblings=sortedUnique(absent.map(nativeSiblingOf).filter(Boolean));
 const held=new Set(siblings.length?(await many(db,'SELECT record_id FROM person_record WHERE record_id IN ('+marks(siblings)+')',siblings)).map(row=>row.record_id):[]);
 const open=absent.filter(id=>{const sibling=nativeSiblingOf(id);return !(sibling&&held.has(sibling));});
 if(!open.length)return new Map();
 const legacy=await many(db,'SELECT person_id,scheme,value,trusted,conflicting,provenance_json FROM person_external_id WHERE person_id IN ('+marks(open)+')',open);
 const items=open.map(id=>({id,rows:incomingRowsOf(id,{externalIds:legacy.filter(row=>row.person_id===id).map(row=>({scheme:row.scheme,value:row.value,trusted:Number(row.trusted)===1,conflicting:Number(row.conflicting)===1}))})}));
 const decided=await admitByResolver(db,items);
 return new Map([...decided.entries()].sort((a,b)=>a[0]<b[0]?-1:1).slice(0,ADMIT_EXPLICIT_MAX));
}
// The explicit membership statements of those admissions, before the set-based admission (which then leaves them alone), with the shared fence once.
function explicitAdmissionStatements(sql,admissions,at){
 const out=[];
 const fences=new Set();
 for(const [id,{holder,fence}] of admissions){
  out.push(assertion(sql,'NOT EXISTS (SELECT 1 FROM person_record WHERE record_id=?) AND EXISTS (SELECT 1 FROM person WHERE id=?) AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id=?)',[id,holder,holder]));
  if(!fences.has(fence)){fences.add(fence);out.push(...admissionFenceStatements(sql,fence));}
  const incompatible=incompatibleSql(id);
  if(incompatible)out.push(assertion(sql,'NOT '+incompatible.sql,[holder,...incompatible.params]));
  out.push(['INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(record_id) DO NOTHING',[id,holder,recordSourceOf(id),at,at]]);
 }
 return out;
}
// The shadow statements of ONE `mutatePerson` call, to be appended after the legacy Person statements and before the legacy BUMP (the record references the legacy row it was just upserted).
// Returns the list; an absent schema returns only the proof.
export async function personShadowStatements(env,sql,plan,{id,person,at,planned}){
 const out=[...shadowProof(sql,plan)];
 if(plan.state==='absent')return out;
 if(!PERSON_ID.test(id))throw failed('film_person_invalid');
 const db=database(env);
 const where=planned||await planRecord(db,id,incomingRowsOf(id,person));
 const holder=where.holder;
 if(where.existing)out.push(assertion(sql,'EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)',[id,holder]));
 else if(where.sibling&&where.siblingHolder)out.push(assertion(sql,'EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)',[where.sibling,where.siblingHolder]));
 else if(where.sibling)out.push(assertion(sql,'NOT EXISTS (SELECT 1 FROM person_record WHERE record_id=?)',[where.sibling]));
 if(where.bridge){
  out.push(assertion(sql,'NOT EXISTS (SELECT 1 FROM person_record WHERE record_id=?)',[id]));
  out.push(...admissionFenceStatements(sql,where.bridge.fence));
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
 // A FIRST admission through this path (the Person has no record yet) carries the legacy keys the Person already holds, judged by the SAME shared resolver as the other standing paths (compatible bridge, native sibling, conflict). A record that already has
 // its shadow keeps its evidence as it is: a held localization alias is the only fact this write adds.
 let person={externalIds:[],aliases:[]},planned;
 if(plan.state==='ready'&&PERSON_ID.test(id)){
  const db=database(env);
  if(!(await one(db,'SELECT 1 AS ok FROM person_record WHERE record_id=?',[id]))){
   const legacy=await many(db,'SELECT scheme,value,trusted,conflicting FROM person_external_id WHERE person_id=? ORDER BY scheme,value LIMIT 200',[id]);
   person={externalIds:legacy.map(row=>({scheme:row.scheme,value:row.value,trusted:Number(row.trusted)===1,conflicting:Number(row.conflicting)===1})),aliases:[]};
   planned=await plannedHolderOf(env,plan,id,person);
  }
 }
 const out=await personShadowStatements(env,sql,plan,{id,person,at,planned});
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
export function creditShadowStatements(sql,plan,{filmId,upsert=[],remove=[],at,admissions=new Map()}){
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
  out.push(...explicitAdmissionStatements(sql,admissions,at));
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
export function mergeFilmShadowStatements(sql,plan,{from,to,at,admissions=new Map()}){
 if(plan.state==='absent')return {proof:shadowProof(sql,plan),adopt:[],retire:[]};
 const credited='p.id IN (SELECT person_id FROM film_person_credit WHERE film_id=?)';
 const adopt=[
  ...explicitAdmissionStatements(sql,admissions,at),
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
