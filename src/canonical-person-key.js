// AIR-755 / ADR 0236 (Accepted), shared by cards S1, S2 and S4: the LEAF of the Canonical Person shadow: the key forms, the native-key function of a record id, the schema probe, the claim SQL and the statement builder of a shadow write. It imports only
// the authority helpers, so the Worker bundle can carry it (the fenced writers of src/canonical-mutations.js append its statements to their own batches, see src/canonical-person-shadow.js). src/canonical-person-store.js (S1) imports and re-exports it:
// there is ONE definition of every function here. The caller supplies `assertSql` (the fenced writers' assertion), so this module needs nothing from them.
import {database,failed,many,one,peekSchemaFact,rememberSchemaFact} from './film-person-authority.js';

// Canonical JSON of stored events and digests (keys sorted at every depth). This is the one definition; the domain module re-exports it.
export function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  return JSON.stringify(value ?? null);
}

export const PERSON_SCHEMA_VERSION=58;
// 66 keeps a 19-person merge and a 6-group split inside the cap after person_portrait_source adds one child UPDATE per merge and one per split group. The previous budget was 60.
export const PERSON_STATEMENT_CAP=68;
export const SCHEMES=Object.freeze(['tmdb_person','imdb_nm','wikidata','letterboxd_person']);
export const OBTAINED=Object.freeze(['credit','external_ids','bridge','owner','legacy']);
// Every object of migration 0058, by exact name. A prefix count is not capability proof: readiness and the O1 validation check these names (tests/migration-0058-canonical-person.mjs compares them with the file).
export const PERSON_OBJECTS=Object.freeze({
 tables:Object.freeze(['canonical_person_authority','canonical_person_cas','person_record','person_record_external_id','person_record_alias','film_person_credit_record','person_key_claim','person_redirect','person_merge','person_merge_member']),
 indexes:Object.freeze(['person_record_by_person','person_record_external_id_by_key','person_record_alias_by_person','film_person_credit_record_by_person','film_person_credit_record_by_film','film_person_credit_record_by_record','person_redirect_by_target','person_merge_by_survivor','person_merge_member_by_record']),
 triggers:Object.freeze(['canonical_person_authority_transition','canonical_person_authority_no_delete','canonical_person_cas_no_delete','person_record_marker_insert','person_record_marker_update','person_record_immutable','person_record_no_delete','person_record_external_id_marker_insert','person_record_external_id_marker_update','person_record_external_id_marker_delete','person_record_external_id_membership_insert','person_record_external_id_membership_update','person_record_external_id_immutable','person_record_external_id_native_fixed_insert','person_record_external_id_native_fixed_update','person_record_external_id_claimed_insert','person_record_external_id_claimed_update','person_record_native_claimed_insert','person_record_alias_marker_insert','person_record_alias_marker_update','person_record_alias_marker_delete','person_record_alias_membership_insert','person_record_alias_membership_update','person_record_alias_immutable','film_person_credit_record_marker_insert','film_person_credit_record_marker_update','film_person_credit_record_marker_delete','film_person_credit_record_membership_insert','film_person_credit_record_membership_update','film_person_credit_record_immutable','person_key_claim_marker_insert','person_key_claim_marker_update','person_key_claim_marker_delete','person_key_claim_evidence','person_key_claim_immutable','person_redirect_marker_insert','person_redirect_marker_update','person_redirect_immutable','person_merge_marker_insert','person_merge_marker_update','person_merge_append_only','person_merge_no_delete','person_merge_member_marker_insert','person_merge_member_no_update','person_merge_member_no_delete']),
});
export const ALL_OBJECTS=Object.freeze([...PERSON_OBJECTS.tables,...PERSON_OBJECTS.indexes,...PERSON_OBJECTS.triggers]);
export const ALL_PAIRS=Object.freeze([...PERSON_OBJECTS.tables.map(name=>['table',name]),...PERSON_OBJECTS.indexes.map(name=>['index',name]),...PERSON_OBJECTS.triggers.map(name=>['trigger',name])]);
export const ROLES=new Set(['director','actor']);
export const SOURCES=new Set(['letterboxd','tmdb','role']);
export const PERSON_ID=/^person:.+/;
// The supported forms of each identity scheme. A value outside its form is never a key: null, undefined and objects are not stringified into 'null', 'undefined' or '[object Object]'.
export const KEY_FORMS=Object.freeze({tmdb_person:/^[1-9][0-9]{0,11}$/,imdb_nm:/^nm[0-9]{7,10}$/,wikidata:/^Q[1-9][0-9]{0,11}$/,letterboxd_person:/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/});
export const validKey=(scheme,value)=>SCHEMES.includes(scheme)&&typeof value==='string'&&KEY_FORMS[scheme].test(value);
// KEY_FORMS as a SQL predicate over alias `k` (D1 has no REGEXP). Must accept exactly what validKey accepts; tests/canonical-person-membership.mjs pins the two against each other.
export const validKeySql=k=>{const v=k+'.value';return "(typeof("+v+")='text' AND instr("+v+",char(0))=0 AND (("+k+".scheme='tmdb_person' AND length("+v+") BETWEEN 1 AND 12 AND "+v+" GLOB '[1-9]*' AND "+v+" NOT GLOB '*[^0-9]*') OR ("+k+".scheme='imdb_nm' AND length("+v+") BETWEEN 9 AND 12 AND "+v+" GLOB 'nm*' AND substr("+v+",3) NOT GLOB '*[^0-9]*') OR ("+k+".scheme='wikidata' AND length("+v+") BETWEEN 2 AND 13 AND "+v+" GLOB 'Q[1-9]*' AND substr("+v+",2) NOT GLOB '*[^0-9]*') OR ("+k+".scheme='letterboxd_person' AND length("+v+") BETWEEN 1 AND 100 AND "+v+" GLOB '[A-Za-z0-9]*' AND "+v+" NOT GLOB '*[^A-Za-z0-9._-]*')))";};
// The typed mapping of the schemes the LEGACY person_external_id actually carries (the standing producers write `tmdb`, `imdb`, `letterboxd` and `wikidata`) to the typed shadow schemes. A legacy key whose mapped (scheme, value) is not a valid typed key is NOT mirrored
// and is not discarded either: it stays in the legacy table, which is authority before O3 and which the baseline reads.
const LEGACY_SCHEMES=Object.freeze({tmdb:'tmdb_person',tmdb_person:'tmdb_person',imdb:'imdb_nm',imdb_nm:'imdb_nm',wikidata:'wikidata',letterboxd:'letterboxd_person',letterboxd_person:'letterboxd_person'});
export const typedLegacyKey=(scheme,value)=>{const mapped=LEGACY_SCHEMES[scheme];const text=value===undefined||value===null?'':String(value);return mapped&&validKey(mapped,text)?{scheme:mapped,value:text}:null;};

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

export const text=(value,max=300)=>{if(typeof value!=='string'||!value||value.length>max)throw failed('film_person_invalid');return value;};
export const optional=(value,max=500)=>{if(value===undefined||value===null)return null;if(typeof value!=='string'||value.length>max)throw failed('film_person_invalid');return value;};
export const personId=value=>{if(typeof value!=='string'||!PERSON_ID.test(value)||value.length>300)throw failed('film_person_invalid');return value;};
export const ordinal=value=>{if(!Number.isInteger(value)||value<0)throw failed('film_person_invalid');return value;};
export const flag=(value,fallback)=>{if(value===undefined&&fallback!==undefined)return fallback;if(typeof value!=='boolean')throw failed('film_person_invalid');return value;};
export const json=value=>value===undefined||value===null?null:JSON.stringify(value);


// Read-only probe of the schema, never throws. A version number is not capability proof: `ready` needs EVERY named table, index and trigger (the claim, membership and marker guards included) and the
// authority row. `absent`: none of the named objects exists (before O1); `invalid`: a partial schema, a missing safety object or a missing row; `unreadable`: the read failed.
export async function readPersonSchema(env){
 try{
  const db=database(env);
  // AIR-916: the object inventory only moves FORWARD (a migration is never undone): a COMPLETE answer is reused inside an operation-scoped `env.gateReuse` (src/film-person-authority.js); an absent or partial one is never kept.
  // The authority row, schema version and fence below are ALWAYS read fresh.
  if(peekSchemaFact(env,'person_objects')!==true){
   const found=await many(db,'SELECT type,name FROM sqlite_master WHERE name IN ('+ALL_OBJECTS.map(()=>'?').join(',')+')',[...ALL_OBJECTS]);
   if(found.length===0)return {verdict:'absent'};
   // Exact (type, name) pairs: an unrelated table that reuses the name of a dropped trigger is not that trigger.
   const have=new Set(found.map(row=>row.type+'\u0000'+row.name));
   if(!ALL_PAIRS.every(([type,name])=>have.has(type+'\u0000'+name)))return {verdict:'invalid'};
   rememberSchemaFact(env,'person_objects',true);
  }
  // One read of the three single-row facts (authority, schema version, fence), so the schema check costs two queries, not four.
  const row=await one(db,'SELECT (SELECT mode FROM canonical_person_authority WHERE id=1) AS mode,(SELECT generation FROM canonical_person_authority WHERE id=1) AS generation,(SELECT version FROM schema_contract WHERE id=1) AS version,(SELECT ok FROM canonical_person_cas WHERE id=1) AS fence');
  if(!row||row.mode==null||row.fence==null||row.version==null||Number(row.version)<PERSON_SCHEMA_VERSION)return {verdict:'invalid'};
  return {verdict:'ready',mode:row.mode,generation:Number(row.generation)};
 }catch{return {verdict:'unreadable'};}
}


// The claim of a key, NATIVE FIRST (ADR 0242), derived from the RECORDS and the evidence in the same batch as the write:
//  - a key some record's own id carries (person:tmdb_actor/<id> and person:tmdb_director/<id> for tmdb_person, person:actor/<slug> and person:director/<slug> for letterboxd_person) maps to the ONE Person that
//    holds those records (person_record, a primary-key lookup), whether or not an explicit evidence row of the record exists, whatever any other row of that key says (a bridge naming it takes no part, trusted or
//    not, rejected or not). Two Persons holding native records of one key have no claim until a merge makes them one;
//  - a bridge-only key (no record carries it) maps to the ONE Person that holds its trusted, non-conflicting rows; a rejected row takes no part.
// A claim whose holder is unchanged is left alone (its revision stays that of its holder); only a changed or ambiguous mapping is deleted and re-derived.
const nativeIdSql=(k,role)=>"CASE "+k+".scheme WHEN 'tmdb_person' THEN 'person:tmdb_"+role+"/'||"+k+".value WHEN 'letterboxd_person' THEN 'person:"+role+"/'||"+k+".value END";
export const nativeIdsSql=k=>"("+nativeIdSql(k,'actor')+","+nativeIdSql(k,'director')+")";
// The holder of the key whose columns scheme and value are those of alias `k`; NULL when there is none or it is ambiguous.
export const holderSql=k=>"(CASE WHEN EXISTS (SELECT 1 FROM person_record r WHERE r.record_id IN "+nativeIdsSql(k)+") THEN (SELECT CASE WHEN COUNT(DISTINCT r.person_id)=1 THEN MIN(r.person_id) END FROM person_record r WHERE r.record_id IN "+nativeIdsSql(k)+") ELSE (SELECT CASE WHEN COUNT(DISTINCT e.person_id)=1 THEN MIN(e.person_id) END FROM person_record_external_id e WHERE e.scheme="+k+".scheme AND e.value="+k+".value AND e.trusted=1 AND e.conflicting=0) END)";
// The effective keys of one Person. Native keys come from member record ids (nativeKeyOf). A raw assertion stays under `assertions` and never decides the holder.
// `holder` is self, other, ambiguous or none, from holderSql. `effective` is true only for self. One statement per forty keys.
const KEY_BATCH=45;
function keyEntries(recordIds,assertionRows){
 const entries=new Map();
 const entry=(scheme,value)=>{const key=scheme+'\u0000'+value;if(!entries.has(key))entries.set(key,{scheme,value,native:false,holder:'none',holderPersonId:null,effective:false,records:[],assertions:[]});return entries.get(key);};
 for(const recordId of recordIds){
  const native=nativeKeyOf(recordId);
  if(!native)continue;
  const item=entry(native.scheme,native.value);
  item.native=true;item.records.push(recordId);
 }
 for(const row of assertionRows){
  const item=entry(row.scheme,row.value);
  item.assertions.push({recordId:row.record_id,source:row.source,obtained:row.obtained,trusted:Number(row.trusted)===1&&Number(row.conflicting)===0,conflicting:Number(row.conflicting)===1,observedAt:row.observed_at});
 }
 return entries;
}
const byKey=(a,b)=>(a.scheme<b.scheme?-1:a.scheme>b.scheme?1:a.value<b.value?-1:a.value>b.value?1:0);
export async function externalIdProjection(db,person,recordIds,assertionRows){
 const list=[...keyEntries(recordIds,assertionRows).values()];
 for(let at=0;at<list.length;at+=KEY_BATCH){
  const chunk=list.slice(at,at+KEY_BATCH);
  const holders=await keyHolders(db,chunk.map(item=>[item.scheme,item.value]));
  for(const item of chunk)judgeHolder(item,person,holders.get(item.scheme+'\u0000'+item.value));
 }
 return list.sort(byKey);
}
// Who holds each [scheme,value] pair now, in ONE statement (the pairs are one bound JSON list). The same rule as `holderSql`, shaped for rows read (AIR-1025): the two native record ids are joined by primary key,
// and the trusted evidence of a key is asked only when no record carries it. -> Map(key -> {holder, native_held, trusted_holders}).
async function keyHolders(db,pairs){
 const keys="SELECT json_extract(j.value,'$[0]') AS scheme,json_extract(j.value,'$[1]') AS value FROM json_each(?) j";
 const rows=await many(db,'SELECT k.scheme AS scheme,k.value AS value,a.person_id AS actor,d.person_id AS director,CASE WHEN a.person_id IS NULL AND d.person_id IS NULL THEN (SELECT json_array(COUNT(DISTINCT e.person_id),MIN(e.person_id)) FROM person_record_external_id e WHERE e.scheme=k.scheme AND e.value=k.value AND e.trusted=1 AND e.conflicting=0) END AS trusted FROM ('+keys+') k LEFT JOIN person_record a ON a.record_id='+nativeIdSql('k','actor')+' LEFT JOIN person_record d ON d.record_id='+nativeIdSql('k','director'),[JSON.stringify(pairs)]);
 return new Map(rows.map(row=>{
  const native=[...new Set([row.actor,row.director].filter(id=>id!=null))];
  const [count,first]=native.length?[native.length,native[0]]:JSON.parse(row.trusted);
  return [row.scheme+'\u0000'+row.value,{holder:count===1?first:null,native_held:native.length?1:0,trusted_holders:native.length?0:count}];
 }));
}
function judgeHolder(item,person,row){
 if(!row)return;
 if(row.holder){item.holder=row.holder===person?'self':'other';item.holderPersonId=row.holder;}
 else item.holder=Number(row.native_held)===1||Number(row.trusted_holders)>1?'ambiguous':'none';
 item.effective=item.holder==='self';
}
// The same projection for MANY Persons with one holder statement for all their keys (ADR 0273 section 7). persons: [{personId,recordIds,assertions}] -> Map(personId -> the list externalIdProjection answers).
export async function externalIdProjectionBatch(db,persons){
 const built=persons.map(person=>({personId:person.personId,entries:keyEntries(person.recordIds,person.assertions)}));
 const pairs=new Map();
 for(const item of built)for(const [key,entry] of item.entries)pairs.set(key,[entry.scheme,entry.value]);
 const holders=pairs.size?await keyHolders(db,[...pairs.values()]):new Map();
 return new Map(built.map(({personId,entries})=>{
  for(const [key,entry] of entries)judgeHolder(entry,personId,holders.get(key));
  return [personId,[...entries.values()].sort(byKey)];
 }));
}
// The revision a claim stores is the revision its HOLDER has after this batch: the current one, plus one when this batch bumps that Person. Never another Person's revision.
export const claimRevisionSql=(pid,bumped)=>"MAX(1,COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id="+pid+"),0)+CASE WHEN "+pid+" IN ("+(bumped.length?bumped.map(()=>'?').join(','):"''")+") THEN 1 ELSE 0 END)";
// The keys a set of Persons touches: their evidence keys and the native keys of their records. `ids` is a list of bound Person ids.
export const keysOfPersonsSql=n=>{const m=Array(n).fill('?').join(',');return "SELECT scheme,value FROM person_record_external_id WHERE record_id IN (SELECT record_id FROM person_record WHERE person_id IN ("+m+")) UNION SELECT 'tmdb_person',substr(record_id,19) FROM person_record WHERE person_id IN ("+m+") AND instr(record_id,char(0))=0 AND record_id GLOB 'person:tmdb_actor/*' UNION SELECT 'tmdb_person',substr(record_id,22) FROM person_record WHERE person_id IN ("+m+") AND instr(record_id,char(0))=0 AND record_id GLOB 'person:tmdb_director/*' UNION SELECT 'letterboxd_person',substr(record_id,14) FROM person_record WHERE person_id IN ("+m+") AND instr(record_id,char(0))=0 AND record_id GLOB 'person:actor/*' UNION SELECT 'letterboxd_person',substr(record_id,17) FROM person_record WHERE person_id IN ("+m+") AND instr(record_id,char(0))=0 AND record_id GLOB 'person:director/*'";};
export const keyParamsOf=ids=>[...ids,...ids,...ids,...ids,...ids]; // keysOfPersonsSql binds the id list five times
// Re-derive the claims of a set of keys given as a SQL relation `keysSql` (columns scheme, value) with its bound parameters.
// Only keys of a valid KEY_FORMS form take part: an invalid key is never claimed, and a stored claim of one is left in place for parity to report, not repaired here.
export function claimsOfKeys(rawKeysSql,keyParams,bumped){
 // Keep validation outside the touched set. Pushing its scheme predicates into the evidence
 // query can make SQLite walk every key of a scheme instead of seeking the member records.
 const keysSql="WITH kf AS MATERIALIZED ("+rawKeysSql+") SELECT kf.scheme,kf.value FROM kf WHERE "+validKeySql('kf');
 return [
  // AIR-814: `(scheme,value) IN (SELECT ...)`, not a correlated EXISTS: SQLite planned the EXISTS form as a full `SCAN person_key_claim` (every row of the table read and the key relation re-evaluated per row; ~10^5 rows in production), where the row-value IN looks each key up through the table's primary key (`SEARCH ... USING INDEX sqlite_autoindex_person_key_claim_1 (scheme=? AND value=?)`). Same predicate: scheme and value are NOT NULL on both sides (an invalid key is filtered out by validKeySql), so a key without a stored claim matches nothing in either form.
  ["DELETE FROM person_key_claim WHERE (scheme,value) IN (SELECT k.scheme,k.value FROM ("+keysSql+") k) AND person_id IS NOT "+holderSql('person_key_claim'),[...keyParams]],
  ["INSERT INTO person_key_claim (scheme,value,person_id,revision) SELECT h.scheme,h.value,h.pid,"+claimRevisionSql('h.pid',bumped)+" FROM (SELECT k.scheme AS scheme,k.value AS value,"+holderSql('k')+" AS pid FROM ("+keysSql+") k) h WHERE h.pid IS NOT NULL ON CONFLICT(scheme,value) DO NOTHING",[...bumped,...keyParams]],
 ];
}
// The claims of a LIST of keys, set-based (ADR 0249): ONE bound JSON list and two statements however many keys (no chunk of our own; the bind limit is satisfied by the single JSON parameter). keys: [[scheme,value],...].
export function claimsOfList(keys,bumped=[]){
 if(!Array.isArray(keys)||!Array.isArray(bumped)||bumped.some(id=>typeof id!=='string'))throw failed('film_person_invalid');
 if(!keys.length)return [];
 if(keys.some(([scheme,value])=>!validKey(scheme,value)))throw failed('film_person_invalid');
 return claimsOfKeys("SELECT json_extract(value,'$[0]') AS scheme,json_extract(value,'$[1]') AS value FROM json_each(?)",[JSON.stringify(keys)],bumped);
}
export function claimStatements(scheme,value,bumped=[]){
 if(!validKey(scheme,value)||!Array.isArray(bumped)||bumped.some(id=>typeof id!=='string'))throw failed('film_person_invalid');
 return claimsOfKeys('SELECT ? AS scheme,? AS value',[scheme,value],bumped);
}

export function evidenceOf(item,recordId,at){
 if(!item||typeof item!=='object'||!validKey(item.scheme,item.value))throw failed('film_person_invalid');
 const obtained=item.obtained??'credit';
 if(!OBTAINED.includes(obtained))throw failed('film_person_invalid');
 const trusted=flag(item.trusted),conflicting=flag(item.conflicting,false);
 const source=text(item.source,64),observedAt=text(conflicting?item.observedAt:(item.observedAt??at),32),provenance=item.provenance===undefined?null:item.provenance;
 const trust=trusted&&!conflicting?1:0;
 // ADR 0242: a native row is fixed. A writer refuses to store it untrusted or rejected, whatever the caller says.
 if(isNativeRow(recordId,item.scheme,item.value)&&(!trusted||conflicting))throw failed('person_native_key_fixed');
 // provenance_json of an evidence row is one append-only document in the existing column: the first observation as received and every later change of the row (a conflict or a trust change) as an
 // event. Nothing in it is overwritten, so the reason an assertion was rejected survives. A conflict's `observedAt` is the SOURCE's observation time and is required (an invocation time would make a retry a new event).
 const observation={source,obtained,observedAt,trusted:trust,provenance};
 return {recordId,scheme:item.scheme,value:item.value,trusted:trust,conflicting:conflicting?1:0,source,obtained,observedAt,...(()=>{
  // AIR-753: an event is stored in its CANONICAL text (keys sorted at every depth), so two descriptions of one source observation are one byte-identical event. The stored-event proofs, the conflict generation
  // of the row rejection and the replay checks all compare that text, in SQL and in JavaScript alike.
  const event=stableJson({type:conflicting?'conflict':'observation',...observation});
  return {provenance:'{"observation":'+JSON.stringify(observation)+',"events":['+(conflicting?event:'')+']}',event};
 })()};
}
export function aliasOf(item,recordId,at){
 if(!item||typeof item!=='object')throw failed('film_person_invalid');
 const language=optional(item.language,2);
 if(language!==null&&!/^[a-z]{2}$/.test(language))throw failed('film_person_invalid');
 return {recordId,kind:text(item.kind??'name',64),value:text(item.value),source:text(item.source,64),language,type:text(item.type,64),observedAt:text(item.observedAt??at,32),provenance:json(item.provenance)};
}
export function creditOf(item,recordId,at){
 if(!item||typeof item!=='object'||!ROLES.has(item.role))throw failed('film_person_invalid');
 if(typeof item.filmId!=='string'||!/^film:.+/.test(item.filmId))throw failed('film_person_invalid');
 return {filmId:item.filmId,recordId,role:item.role,source:text(item.source,64),sourceOrdinal:ordinal(item.sourceOrdinal),character:optional(item.character),sourceValue:optional(item.sourceValue),observedAt:text(item.observedAt??at,32)};
}


// The stored-event proof of a conflict observation (the replay proofs of the store and the writers share it).
export const EVENT_STORED="EXISTS (SELECT 1 FROM json_each(person_record_external_id.provenance_json,'$.events') WHERE json_each.value=json(?))";

// Validates and normalizes the records a shadow write carries (one definition for writeRecordEvidence and the S4 writer hook of src/canonical-person-shadow.js).
export function normalizeShadowRecords(list,at){
 return list.map(item=>{
  const recordId=personId(item?.recordId);
  // A rejected assertion is never cleared by a write: there is no correction input (ADR 0242). Undoing a mistaken rejection is the owner path of card S5. Fail closed.
  if(item?.corrections!==undefined)throw failed('film_person_invalid');
  if(!SOURCES.has(item.source))throw failed('film_person_invalid');
  return {recordId,source:item.source,evidence:(item.externalIds||[]).map(entry=>evidenceOf(entry,recordId,at)),aliases:(item.aliases||[]).map(entry=>aliasOf(entry,recordId,at)),credits:(item.credits||[]).map(entry=>creditOf(entry,recordId,at))};
 });
}

// The statements of a shadow write for ONE Person (no fence, no revision bump): admit every record, give each native key to its native holder, write the evidence, aliases and lossless credits of the records and
// re-derive the claims of every key touched. `bumped` lists the Persons this batch bumps (a claim stores its holder's revision after the batch). The one definition behind writeRecordEvidence and the S4 writers.
const ALIAS_ROWS_PER_STATEMENT=10;
export function recordWriteStatements({person,records,at,bumped,assertSql}){
 if(typeof assertSql!=='function')throw failed('film_person_invalid');
 const statements=[];
 const keys=new Map();
 // Native first inside the batch (ADR 0242): admit and fence EVERY record, then give each native key of the admitted records to its native holder, and only then write evidence. A bridge row of a later record of the same batch therefore meets the claim of the actual native holder, whatever the order of the records.
 for(const record of records){
  statements.push(['INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(record_id) DO NOTHING',[record.recordId,person,record.source,at,at]]);
  // The record must belong to this Person now: a merge or split that moved it fails the whole batch.
  statements.push([assertSql('EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)'),[record.recordId,person]]);
 }
 const nativeFirst=new Map();
 for(const record of records){const native=nativeKeyOf(record.recordId);if(native&&validKey(native.scheme,native.value))nativeFirst.set(native.scheme+'\u0000'+native.value,[native.scheme,native.value]);}
 statements.push(...claimsOfList([...nativeFirst.values()],bumped));
 for(const record of records){
  for(const item of record.evidence){
   // Ordinary (re-)observation never clears a stored conflict: a conflicting row stays conflicting and untrusted, a conflict may be ADDED, and only a first or a non-conflicting row follows the incoming trust.
   statements.push(['INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id,scheme,value) DO UPDATE SET conflicting=MAX(person_record_external_id.conflicting,excluded.conflicting),trusted=CASE WHEN MAX(person_record_external_id.conflicting,excluded.conflicting)=1 THEN 0 ELSE excluded.trusted END,provenance_json=json_insert(person_record_external_id.provenance_json,\'$.events[#]\',json(?)) WHERE (excluded.conflicting=1 AND NOT '+EVENT_STORED+') OR (excluded.conflicting=0 AND person_record_external_id.conflicting=0 AND person_record_external_id.trusted IS NOT excluded.trusted)',[item.recordId,person,item.scheme,item.value,item.trusted,item.conflicting,item.source,item.obtained,item.observedAt,item.provenance,item.event,item.event]]);
   // The native pass already saw ALL admitted records. Evidence cannot change a native holder
   // (even an ambiguous one), including when another record asserts that key as a bridge.
   const key=item.scheme+'\u0000'+item.value;
   if(!nativeFirst.has(key))keys.set(key,[item.scheme,item.value]);
  }
  // Aliases are bulk rows (10 per statement, 90 binds of the 100 D1 allows): the count of statements grows with a tenth of the aliases, so a long cast list never turns accepted input into a bounded refusal.
  for(let at0=0;at0<record.aliases.length;at0+=ALIAS_ROWS_PER_STATEMENT){
   const part=record.aliases.slice(at0,at0+ALIAS_ROWS_PER_STATEMENT);
   statements.push(['INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES '+part.map(()=>'(?,?,?,?,?,?,?,?,?)').join(',')+' ON CONFLICT(record_id,kind,value,source) DO NOTHING',part.flatMap(item=>[item.recordId,person,item.kind,item.value,item.source,item.language,item.type,item.observedAt,item.provenance])]);
  }
  for(const item of record.credits)statements.push(['INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(film_id,record_id,role,source,source_ordinal) DO UPDATE SET character=COALESCE(film_person_credit_record.character,excluded.character),source_value=COALESCE(film_person_credit_record.source_value,excluded.source_value) WHERE (film_person_credit_record.character IS NULL AND excluded.character IS NOT NULL) OR (film_person_credit_record.source_value IS NULL AND excluded.source_value IS NOT NULL)',[item.filmId,item.recordId,person,item.role,item.source,item.sourceOrdinal,item.character,item.sourceValue,item.observedAt]]);
 }
 statements.push(...claimsOfList([...keys.values()],bumped));
 return statements;
}

// A credit changes a Film only when the row is new or the stored UPSERT fills a null character or source_value. The same predicate is the pin inside the batch, before those writes.
const CREDIT_KEY="c.film_id=json_extract(v.value,'$[0]') AND c.record_id=json_extract(v.value,'$[1]') AND c.role=json_extract(v.value,'$[2]') AND c.source=json_extract(v.value,'$[3]') AND c.source_ordinal IS json_extract(v.value,'$[4]')";
const CREDIT_FILL="(c.character IS NULL AND json_extract(v.value,'$[5]') IS NOT NULL) OR (c.source_value IS NULL AND json_extract(v.value,'$[6]') IS NOT NULL)";
const CREDIT_EFFECT="NOT EXISTS (SELECT 1 FROM film_person_credit_record c WHERE "+CREDIT_KEY+") OR EXISTS (SELECT 1 FROM film_person_credit_record c WHERE "+CREDIT_KEY+" AND ("+CREDIT_FILL+"))";
const creditPayload=credits=>JSON.stringify(credits.map(item=>[item.filmId,item.recordId,item.role,item.source,item.sourceOrdinal,item.character,item.sourceValue,item.effect?1:0]));
export async function creditEffectPlan(db,credits){
 if(!credits.length)return {credits:[],films:[]};
 const rows=await many(db,"SELECT json_extract(v.value,'$[0]') AS id, CASE WHEN "+CREDIT_EFFECT+" THEN 1 ELSE 0 END AS effect FROM json_each(?) v ORDER BY v.key",[JSON.stringify(credits.map(item=>[item.filmId,item.recordId,item.role,item.source,item.sourceOrdinal,item.character,item.sourceValue]))]);
 if(rows.length!==credits.length)throw failed('film_person_unavailable');
 const marked=credits.map((item,index)=>({...item,effect:Number(rows[index]?.effect)===1}));
 return {credits:marked,films:await creditFilmRevisions(db,[...new Set(marked.filter(item=>item.effect).map(item=>item.filmId))])};
}
export function creditEffectStatements(assertSql,{credits,films,at}){
 if(!credits.length)return [];
 const pin="(SELECT COUNT(*) FROM json_each(?) v WHERE (CASE WHEN "+CREDIT_EFFECT+" THEN 1 ELSE 0 END)=json_extract(v.value,'$[7]'))=?";
 const params=[creditPayload(credits),credits.length];
 let condition=pin;
 if(films.length){
  const pairs=JSON.stringify(films.map(film=>[film.id,film.revision]));
  condition+=" AND (SELECT COUNT(*) FROM json_each(?) w WHERE COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id=json_extract(w.value,'$[0]')),0)=json_extract(w.value,'$[1]'))=?";
  params.push(pairs,films.length);
 }
 return [[assertSql(condition),params],...filmRevisionStatements(assertSql,{films,at,bumpOnly:true})];
}
// Films whose credit rows this batch will insert or whose holder will move. One assertion of the expected revisions (a missing row is the legal initial 0) and one UPSERT of those ids. Not one statement per Film.
const FILM_REVISION_BUMP="INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT 'film',json_extract(value,'$[0]'),1,? FROM json_each(?) GROUP BY json_extract(value,'$[0]') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at=excluded.updated_at";
export function filmRevisionStatements(assertSql,{films,at,bumpOnly=false}){
 if(typeof assertSql!=='function')throw failed('film_person_invalid');
 if(!films.length)return [];
 const pairs=JSON.stringify(films.map(film=>[film.id,film.revision]));
 const bump=[FILM_REVISION_BUMP,[at,pairs]];
 if(bumpOnly)return [bump];
 return [
  [assertSql("(SELECT COUNT(*) FROM json_each(?) v WHERE COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id=json_extract(v.value,'$[0]')),0)=json_extract(v.value,'$[1]'))=?"),[pairs,films.length]],
  bump,
 ];
}
export async function creditFilmRevisions(db,filmIds){
 const ids=[...new Set(filmIds)].sort();
 if(!ids.length)return [];
 const rows=await many(db,"SELECT v.value AS id, COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id=v.value),0) AS revision FROM json_each(?) v ORDER BY v.value",[JSON.stringify(ids)]);
 return rows.map(row=>({id:String(row.id),revision:Number(row.revision)}));
}
// The distinct films of these records' credit rows, pinned inside the batch so a credit that appears or disappears after the read refuses the whole batch.
export function movingCreditFilmStatements(assertSql,{recordIds,films,at}){
 if(!recordIds.length)return [];
 const records=JSON.stringify(recordIds),listed=JSON.stringify(films.map(film=>film.id));
 let pin="(SELECT COUNT(DISTINCT film_id) FROM film_person_credit_record WHERE record_id IN (SELECT value FROM json_each(?)))=? AND NOT EXISTS (SELECT 1 FROM film_person_credit_record c WHERE c.record_id IN (SELECT value FROM json_each(?)) AND c.film_id NOT IN (SELECT value FROM json_each(?)))";
 const params=[records,films.length,records,listed];
 if(films.length){
  const pairs=JSON.stringify(films.map(film=>[film.id,film.revision]));
  pin+=" AND (SELECT COUNT(*) FROM json_each(?) v WHERE COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id=json_extract(v.value,'$[0]')),0)=json_extract(v.value,'$[1]'))=?";
  params.push(pairs,films.length);
 }
 return [[assertSql(pin),params],...filmRevisionStatements(assertSql,{films,at,bumpOnly:true})];
}
export async function movingCreditFilms(db,recordIds){
 if(!recordIds.length)return [];
 const rows=await many(db,"SELECT c.film_id AS id, COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id=c.film_id),0) AS revision FROM film_person_credit_record c WHERE c.record_id IN (SELECT value FROM json_each(?)) GROUP BY c.film_id ORDER BY c.film_id",[JSON.stringify(recordIds)]);
 return rows.map(row=>({id:String(row.id),revision:Number(row.revision)}));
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
