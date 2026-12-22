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
import {OBTAINED,claimsOfKeys,isNativeRow,nativeKeyOf,normalizeShadowRecords,readPersonSchema,recordWriteStatements,typedLegacyKey,validKey} from './canonical-person-key.js';
// `sql` is what the fenced writers hand in: {assertSql, BUMP} of src/canonical-mutations.js (this module never imports them, so the Worker scope has no cycle).

// The shadow adds statements to the writer's own batch. They are not counted against MUTATION_STATEMENT_CAP, which bounds the legacy statements only, and credit, id and key lists travel as bound JSON lists, so there is no count ceiling of our own here (ADR 0249).
const PERSON_ID=/^person:.+/;
const assertion=(sql,condition,params=[])=>[sql.assertSql(condition),params];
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
export const sourceSql=c=>"(CASE WHEN "+c+" GLOB 'person:tmdb_actor/*' OR "+c+" GLOB 'person:tmdb_director/*' THEN 'tmdb' WHEN "+c+" GLOB 'person:actor/*' OR "+c+" GLOB 'person:director/*' THEN 'letterboxd' ELSE 'role' END)";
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
export function shadowRecordOf(id,person,at){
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
// AIR-982 S2: the normalized `person_record_alias` rows the shadow of one `mutatePerson` call writes (the very rows `recordWriteStatements` binds), for the search index seam's delta.
export function shadowAliasRowsOf(id,person,at){
 return normalizeShadowRecords([shadowRecordOf(id,person,at)],at)[0].aliases;
}
// Where a record belongs, decided identity-first, read outside the batch and PROVEN inside it, in this order: an existing membership; the holder of its NATIVE sibling (native identity wins over every bridge); else the decision of the SHARED resolver
// (`canonicalPersons`, evidence mode) over the complete evidence neighborhood of the incoming record: every existing record that holds ANY key the incoming record carries (trusted or not, claimed or not; native records by id) together with ALL records and
// evidence rows of their holders. The incoming record is admitted to a holder only when the resolver puts it in ONE human with records of exactly ONE holder and that human contains every record of that holder; a conflicting key (`conflicting_keys`), two holders or an
// unresolved fact leave it its own record, a computed candidate whose raw evidence is kept. A claim is an effective mapping, not proof of compatibility, so claims take no part in the decision. The fence in the batch asserts the facts the decision stood on (the
// revision of every holder read, and the count of evidence rows and native records of the keys read), so a competing fact written in between fails the whole batch and the writer replans. An authenticated owner decision cannot be consulted: it is not stored anywhere
// before card S5, so it is neither waived nor faked. The neighborhood is read complete: there is no holder, record, row, key or round ceiling of our own (ADR 0249); a snapshot that cannot be obtained is a technical, retryable failure and never a judgement on a sample.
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
const jsonList=list=>JSON.stringify(list);
const IN_LIST='(SELECT value FROM json_each(?))';
// The neighborhood of a set of incoming records: the CLOSURE of their evidence under the resolver's competing-edge contract. Start from the keys the incoming records carry; every existing record holding any known key (trusted or not, claimed or not; native
// records by id) puts its holder in; ALL records and evidence rows of those holders are read; every key those rows carry is a known key in turn (it can compete with a third holder) and is looked up the same way, until no new key or holder appears. The read is one consistent snapshot by proof: the holder revisions are read before AND after the evidence and must be equal (a shadow write to a holder bumps it), and the key-lookup row counts and native-record count are
// returned for the batch fence, so a competing write to a holder, to a key outside the read holders or to a native record fails the batch.
const NEIGHBOR_SNAPSHOT_TRIES=3;
const keyId=([scheme,value])=>scheme+'\u0000'+value;
async function readHolderRevisions(db,holders){
 const revisions=new Map(holders.map(id=>[id,0]));
 if(holders.length)for(const row of await many(db,"SELECT id,revision FROM canonical_revision WHERE kind='person' AND id IN "+IN_LIST,[jsonList(holders)]))revisions.set(row.id,Number(row.revision));
 return revisions;
}
async function readNeighborhoodOnce(db,start){
 const known=new Map(start.map(key=>[keyId(key),key]));
 const looked=new Set();
 const keyChunks=[]; // {keys,count}: the exact lookups, asserted again in the batch
 const found=new Map(); // record id -> holder
 let holders=[],records=[],rows=[],nativeIds=[],nativeCount=0,pre=new Map();
 for(;;){
  const todo=[...known.entries()].filter(([id])=>!looked.has(id)).map(([,key])=>key).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:a[1]<b[1]?-1:a[1]>b[1]?1:0);
  if(!todo.length)break;
  // One lookup per round over the keys not yet looked up (ADR 0249: no chunk or round ceiling of our own; the closure ends when no new key appears).
  {
   const got=await many(db,"SELECT record_id,person_id FROM person_record_external_id WHERE (scheme,value) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))",[jsonList(todo)]);
   for(const row of got)found.set(row.record_id,row.person_id);
   keyChunks.push({keys:todo,count:got.length});
   for(const key of todo)looked.add(keyId(key));
  }
  const newNative=sortedUnique([...known.values()].flatMap(nativeRecordIdsOf)).filter(id=>!nativeIds.includes(id));
  if(newNative.length)for(const row of await many(db,'SELECT record_id,person_id FROM person_record WHERE record_id IN '+IN_LIST,[jsonList(newNative)])){nativeCount+=1;found.set(row.record_id,row.person_id);}
  nativeIds=sortedUnique([...nativeIds,...newNative]);
  holders=sortedUnique([...found.values()].filter(Boolean));
  if(!holders.length)continue;
  pre=await readHolderRevisions(db,holders);
  records=await many(db,'SELECT record_id,person_id FROM person_record WHERE person_id IN '+IN_LIST,[jsonList(holders)]);
  // Membership is indexed by holder; evidence is indexed by record, not by its person_id copy.
  rows=await many(db,'SELECT record_id,person_id,scheme,value,trusted,conflicting,obtained FROM person_record_external_id WHERE record_id IN (SELECT record_id FROM person_record WHERE person_id IN '+IN_LIST+')',[jsonList(holders)]);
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
 // ADR 0249: a snapshot that never settled is a TECHNICAL, retryable failure (the writer replans), never an identity verdict and never a silent self-admission of the record on a sample the decision did not stand on.
 throw failed('film_person_precondition');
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
 for(const [id,holder] of resolveJoint(pending,nb))out.set(id,{holder,fence:nb});
 return out;
}
// The facts the decision stood on, asserted in the batch: the revision of every holder read (any shadow write to a holder bumps it) and the count of evidence rows and native records of the keys read.
export function admissionFenceStatements(sql,nb){
 const out=[];
 if(nb.holders.length)out.push(assertion(sql,"(SELECT COUNT(*) FROM json_each(?) v WHERE COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=json_extract(v.value,'$[0]')),0)=json_extract(v.value,'$[1]'))=?",[jsonList(nb.holders.map(id=>[id,nb.revisions.get(id)])),nb.holders.length]));
 // every lookup the closure made, asserted again with the row count it returned
 for(const chunk of nb.keyChunks)out.push(assertion(sql,"(SELECT COUNT(*) FROM person_record_external_id e WHERE (e.scheme,e.value) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?)))=?",[jsonList(chunk.keys),chunk.count]));
 if(nb.nativeIds.length)out.push(assertion(sql,'(SELECT COUNT(*) FROM person_record WHERE record_id IN (SELECT value FROM json_each(?)))=?',[JSON.stringify(nb.nativeIds),nb.nativeCount]));
 return out;
}
// ADR 0276: the trusted `tmdb_person` values a Person asserts other than `value`; a Person that asserts another id never takes a TMDB record through a claim.
const OTHER_TMDB_ASSERTION="EXISTS (SELECT 1 FROM person_record_external_id e WHERE e.record_id IN (SELECT record_id FROM person_record WHERE person_id=?) AND e.scheme='tmdb_person' AND e.trusted=1 AND e.conflicting=0 AND e.value<>?)";
export async function planRecord(db,recordId,incoming=[]){
 // ONE read for the record's own membership and its native sibling's (a role sibling of one native identity is one holder): a new record costs one read, not two.
 const sibling=nativeSiblingOf(recordId);
 // ADR 0276: a new TMDB record also asks, in the same read, whether a bridge assertion already claims its native key (the Letterboxd Person of one human, linked before this TMDB record existed).
 const native=recordSourceOf(recordId)==='tmdb'?nativeKeyOf(recordId):null;
 const rows=await many(db,'SELECT record_id,person_id FROM person_record WHERE record_id IN ('+(sibling?'?,?':'?')+')'+(native?" UNION ALL SELECT '#claim',person_id FROM person_key_claim WHERE scheme=? AND value=?":''),[recordId,...(sibling?[sibling]:[]),...(native?[native.scheme,native.value]:[])]);
 const own=rows.find(row=>row.record_id===recordId);
 if(own)return {existing:true,holder:own.person_id,sibling:null};
 if(sibling){
  const held=rows.find(row=>row.record_id===sibling);
  if(held)return {existing:false,holder:held.person_id,sibling,siblingHolder:held.person_id};
 }
 const plan={existing:false,holder:recordId,sibling};
 const claim=rows.find(row=>row.record_id==='#claim')?.person_id;
 // The claimed native key joins the incoming evidence, so the SHARED resolver judges the union (ADR 0242): the native row is always evidence, it only has to seed the neighborhood read.
 const evidence=claim&&validKey(native.scheme,native.value)?[...incoming,{recordId,scheme:native.scheme,value:native.value,trusted:true,conflicting:false,obtained:'credit'}]:incoming;
 const decided=(await admitByResolver(db,[{id:recordId,rows:evidence}])).get(recordId);
 if(!decided)return plan;
 if(evidence!==incoming&&decided.fence.rows.some(row=>row.person_id===decided.holder&&row.scheme==='tmdb_person'&&Number(row.trusted)===1&&Number(row.conflicting)===0&&row.value!==native.value))return plan;
 return {...plan,holder:decided.holder,bridge:decided,...(evidence!==incoming?{claimed:native.value}:{})};
}
// The holder this legacy write is planned under, for the legacy identity veto (a trusted key another legacy Person owns is not a collision when that Person's record is held by the SAME holder). null before the schema exists or when it is not ready: the veto then stays exactly as it was.
export async function plannedHolderOf(env,plan,id,person){
 if(plan.state!=='ready'||!PERSON_ID.test(id))return null;
 return planRecord(database(env),id,incomingRowsOf(id,person));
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
  if(where.claimed)out.push(assertion(sql,'NOT '+OTHER_TMDB_ASSERTION,[holder,where.claimed]));
 }
 // The holder is a live Person and not a retired id.
 out.push(assertion(sql,'EXISTS (SELECT 1 FROM person WHERE id=?) AND NOT EXISTS (SELECT 1 FROM person_redirect WHERE from_id=?)',[holder,holder]));
 const records=normalizeShadowRecords([shadowRecordOf(id,person,at)],at);
 out.push(...recordWriteStatements({person:holder,records,at,bumped:[holder],assertSql:sql.assertSql}));
 // The legacy row of a record that joined another Person is a retired id: it resolves to the holder (and an existing redirect of a merged record is kept).
 if(holder!==id)out.push(['INSERT INTO person_redirect (from_id,to_person_id,at) SELECT record_id,person_id,? FROM person_record WHERE record_id=? AND person_id<>record_id ON CONFLICT(from_id) DO NOTHING',[at,id]]);
 // The legacy BUMP revises the legacy Person `id`; the holder is revised here unless it is that Person.
 if(holder!==id)out.push([sql.BUMP,['person',holder,at]]);
 return out;
}

// The shadow of the Person STATE writer (`recordPersonState`): its localization alias and held-value alias are legacy `person_alias` rows, so the same batch admits the record where needed, mirrors EVERY legacy alias of the Person into the record's shadow aliases
// (set-based, idempotent, the source from the alias provenance or the record source, never overwriting a stored shadow alias), and revises the current holder, which is not the legacy Person id once the record joined another Person or was merged away.
export async function stateShadowStatements(env,sql,plan,{id,at,planned=undefined}){
 // The state writer adds no typed key: its shadow keeps its evidence as it is (a held localization alias is the only fact this write adds); the record is admitted by native identity.
 const person={externalIds:[],aliases:[]};
 const out=await personShadowStatements(env,sql,plan,{id,person,at,planned});
 if(plan.state==='absent')return out;
 out.push(["INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) SELECT r.record_id,r.person_id,a.kind,a.value,"+mirrorSourceSql('a.provenance_json','r.record_id')+",NULL,a.kind,?,a.provenance_json FROM person_alias a JOIN person_record r ON r.record_id=a.person_id WHERE a.person_id=? AND "+mirrorableSql('a')+" ON CONFLICT(record_id,kind,value,source) DO NOTHING",[at,id]]);
 return out;
}

// AIR-982 S2 (ADR 0270 decision 3): the filter and the derived source of the legacy-alias mirror statements (`stateShadowStatements`, `legacyFactsStatements`). The search index seam reads its model
// THROUGH THE SAME SQL, so SQLite's own rules hold in both: `length` counts code points, `json_extract` takes the first of duplicate keys and returns a non-string `$.source` as a number or JSON text
// (stored as text). Its in-batch input fence proves the model against what the database really wrote.
const mirrorSourceSql=(provenance,recordId)=>"COALESCE(NULLIF(json_extract("+provenance+",'$.source'),''),"+sourceSql(recordId)+")";
const mirrorableSql=a=>"length("+a+".value) BETWEEN 1 AND 300 AND length("+a+".kind) BETWEEN 1 AND 64 AND json_valid(COALESCE("+a+".provenance_json,'null'))";
const mirroredSelect=from=>"SELECT a.person_id,a.kind,a.value,CAST("+mirrorSourceSql('a.provenance_json','a.person_id')+" AS TEXT) AS source FROM "+from+" WHERE "+mirrorableSql('a');
// The mirrored rows of legacy alias rows that are not all stored yet (the state writer adds some in the same batch).
export async function readMirroredAliasRows(db,recordId,legacyRows){
 const list=JSON.stringify(legacyRows.map(row=>[row.kind,row.value,row.provenance_json??null]));
 return many(db,mirroredSelect("(SELECT ? AS person_id,json_extract(value,'$[0]') AS kind,json_extract(value,'$[1]') AS value,json_extract(value,'$[2]') AS provenance_json FROM json_each(?)) a"),[recordId,list]);
}
export const mirroredAliasRows=(rows,at)=>rows.map(row=>({kind:row.kind,value:row.value,source:row.source,type:row.kind,observed_at:at}));

// AIR-982 S2 (ADR 0270 decision 3): the name delta of the SET-BASED credit admission (`admitStatements` then `legacyFactsStatements`) for the legacy Person ids `ids`, read BEFORE the batch. A missing record joins the holder of its
// native sibling, else is its own Person; the actor forms are admitted before the director forms (two statements, so a director record sees an actor record admitted by the same batch); every record the batch holds then mirrors the
// legacy name aliases of its id. Returns the Persons whose stored name image the seam must load and `apply(world, at)`, the delta over that image. Read only.
export async function readCreditAdmissionModel(db,ids){
 const list=sortedUnique(ids);
 if(!list.length)return {personIds:[],admits:[],apply:()=>{}};
 const siblings=list.map(nativeSiblingOf).filter(Boolean);
 const everyone=JSON.stringify(sortedUnique([...list,...siblings]));
 const [stored,persons,legacy]=await Promise.all([
  many(db,'SELECT record_id,person_id FROM person_record WHERE record_id IN (SELECT value FROM json_each(?))',[everyone]),
  many(db,'SELECT id FROM person WHERE id IN (SELECT value FROM json_each(?))',[JSON.stringify(list)]),
  many(db,mirroredSelect('person_alias a')+" AND a.person_id IN (SELECT value FROM json_each(?)) AND a.kind='name'",[JSON.stringify(list)]),
 ]);
 const exists=new Set(persons.map(row=>row.id));
 const assigned=new Map(stored.map(row=>[row.record_id,row.person_id]));
 const admitted=new Map();
 for(const id of [...list.filter(item=>!isDirectorForm(item)),...list.filter(isDirectorForm)]){
  if(assigned.has(id)||!exists.has(id))continue;
  const sibling=nativeSiblingOf(id);
  const holder=sibling&&assigned.has(sibling)?assigned.get(sibling):id;
  assigned.set(id,holder);
  admitted.set(id,holder);
 }
 const personIds=sortedUnique(list.filter(id=>assigned.has(id)).map(id=>assigned.get(id)));
 const aliasesOf=new Map();
 for(const row of legacy)aliasesOf.set(row.person_id,[...(aliasesOf.get(row.person_id)||[]),row]);
 return {personIds,admits:[...admitted.keys()],apply:(world,at)=>{
  for(const [id,holder] of admitted)world.admit(id,holder);
  for(const id of list)if(world.has(id))for(const row of mirroredAliasRows(aliasesOf.get(id)||[],at))world.upsertAlias(id,row,{mode:'ignore'});
 }};
}

// ---- mutateFilm credits and mergeFilms ----
// Set-based admission of the records of credited Persons: a missing record joins the holder of its native sibling or is its own Person. Two statements, the actor forms first, so a Person credited as actor AND director in one write is admitted once.
export function admitStatements(where,params,at){
 const admit=(extra)=>["INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) SELECT p.id,COALESCE((SELECT r.person_id FROM person_record r WHERE r.record_id="+siblingSql('p.id')+"),p.id),"+sourceSql('p.id')+",?,? FROM person p WHERE "+where+" AND NOT EXISTS (SELECT 1 FROM person_record x WHERE x.record_id=p.id) AND "+extra,[at,at,...params]];
 return [admit('NOT '+DIRECTOR_SQL('p.id')),admit(DIRECTOR_SQL('p.id'))];
}
// A record admitted through the credit path (or a merge) carries the legacy key and name facts the legacy Person already holds: they are mirrored set-based, typed by the same mapping as `typedLegacyKey`, idempotent, never overwriting a stored shadow row. A native key is forced trusted and not
// rejected (ADR 0242). A legacy key that maps to no typed key is not mirrored (it stays in the legacy table, authority before O3, and in the baseline).
export function legacyFactsStatements(where,params,at){
 return [
  ["INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) SELECT r.record_id,r.person_id,a.kind,a.value,"+mirrorSourceSql('a.provenance_json','r.record_id')+",NULL,a.kind,?,a.provenance_json FROM person_alias a JOIN person_record r ON r.record_id=a.person_id WHERE r.record_id IN (SELECT p.id FROM person p WHERE "+where+") AND "+mirrorableSql('a')+" ON CONFLICT(record_id,kind,value,source) DO NOTHING",[at,...params]]
 ];
}
export const redirectStatement=(where,params,at)=>['INSERT INTO person_redirect (from_id,to_person_id,at) SELECT r.record_id,r.person_id,? FROM person_record r WHERE '+where+' AND r.person_id<>r.record_id ON CONFLICT(from_id) DO NOTHING',[at,...params]];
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
export const mirrorStatement=(filmWhere,idWhere,params,at)=>["INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) SELECT l.film_id,l.person_id,r.person_id,l.role,'"+LEGACY_ORIGIN+"',l.ordinal,NULL,NULL,? FROM film_person_credit l JOIN person_record r ON r.record_id=l.person_id WHERE "+filmWhere+idWhere+" AND NOT EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.film_id=l.film_id AND c.record_id=l.person_id AND c.role=l.role)",[at,...params]];

// The shadow statements of the credit part of one `mutateFilm` call, appended after the legacy credit statements. upsert: [{personId,role}], remove: [{personId,role}].
export function creditShadowStatements(sql,plan,{filmId,upsert=[],remove=[],at}){
 const out=[...shadowProof(sql,plan)];
 if(plan.state==='absent')return out;
 const ids=sortedUnique(upsert.map(item=>item.personId));
 const touched=sortedUnique([...ids,...remove.map(item=>item.personId)]);
 // A legacy removal retracts only the legacy-origin contribution of that (record, role), and runs BEFORE the mirror: a remove and an upsert of the same pair in one call leaves the new legacy credit mirrored. A contribution of another source is not the legacy removal's to delete.
 if(remove.length){
  const pairs=sortedUnique(remove.map(item=>item.personId+'\n'+item.role));
  out.push(["DELETE FROM film_person_credit_record WHERE film_id=? AND source='"+LEGACY_ORIGIN+"' AND (record_id||char(10)||role) IN (SELECT value FROM json_each(?))",[filmId,JSON.stringify(pairs)]]);
 }
 if(ids.length){
  const list=JSON.stringify(ids),member='(SELECT value FROM json_each(?))';
  const where='p.id IN '+member;
  out.push(...admitStatements(where,[list],at));
  out.push(...legacyFactsStatements(where,[list],at));
  out.push(redirectStatement('r.record_id IN '+member,[list],at));
  out.push(mirrorStatement('l.film_id=?',' AND l.person_id IN '+member,[filmId,list],at));
 }
 if(touched.length)out.push(bumpStatement('r.record_id IN (SELECT value FROM json_each(?))',[JSON.stringify(touched)],at));
 if(ids.length){
  // One set per credit batch: multiple records can evidence the same key, including a native key.
  out.push(...claimsOfKeys("SELECT json_extract(value,'$[0]') AS scheme,json_extract(value,'$[1]') AS value FROM json_each(?) UNION SELECT scheme,value FROM person_record_external_id WHERE record_id IN (SELECT value FROM json_each(?))",[jsonList(nativeKeysOf(ids)),jsonList(ids)],[]));
 }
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
  // As in creditShadowStatements, combine the survivor's native and evidenced keys before deriving holders.
  ...claimsOfKeys("SELECT 'tmdb_person' AS scheme,substr(c.person_id,19) AS value FROM film_person_credit c WHERE c.film_id=? AND instr(c.person_id,char(0))=0 AND c.person_id GLOB 'person:tmdb_actor/*' UNION SELECT 'tmdb_person',substr(c.person_id,22) FROM film_person_credit c WHERE c.film_id=? AND instr(c.person_id,char(0))=0 AND c.person_id GLOB 'person:tmdb_director/*' UNION SELECT 'letterboxd_person',substr(c.person_id,14) FROM film_person_credit c WHERE c.film_id=? AND instr(c.person_id,char(0))=0 AND c.person_id GLOB 'person:actor/*' UNION SELECT 'letterboxd_person',substr(c.person_id,17) FROM film_person_credit c WHERE c.film_id=? AND instr(c.person_id,char(0))=0 AND c.person_id GLOB 'person:director/*' UNION SELECT scheme,value FROM person_record_external_id WHERE record_id IN (SELECT person_id FROM film_person_credit WHERE film_id=?)",[to,to,to,to,to],[]),
 ];
 return {proof:shadowProof(sql,plan),adopt,retire:[['DELETE FROM film_person_credit_record WHERE film_id=?',[from]]]};
}
