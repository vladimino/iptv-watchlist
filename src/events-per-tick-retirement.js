// AIR-928 (owner decision 12 Dec 2026, simplified variant B): OFFLINE PROTOTYPE of the one atomic D1 maintenance batch that PHYSICALLY retires the already-imported technical Catalog Enrichment
// per-tick cohort from the D1 archive. This module is PURE: it builds statements and interprets reads, it opens no connection, sends nothing and is wired to no route, task or operator.
// It is evidence for a later, separately reviewed and separately owner-authorised operation; it authorises nothing and a live DELETE or DDL needs its own exact GO.
//
// What it does, in ONE D1 `batch` (D1 runs a batch as a single transaction that rolls back whole when a statement fails; D1's transactional DDL and the transport's atomicity are NOT proven offline,
// see the evidence document and the reconcile below):
//   1. fence   : the Events authority is `r2`, generation 0 (the existing `event_authority_assert` sink), so no reader can see an archive row and no live Event exists.
//   2. premises: every row that will be touched is the proven cohort and nothing else, through the existing `event_assert` sink: exact counts, the manifest tuple (key, event id, etag, digest of the R2 body
//                the classifier proved), the admission generation of the archive row equal to the `applied_gen` the manifest recorded for it, zero children and zero index/exception/disposition rows, the pinned text of each guard,
//                the totals of every retained table, the sequence counter and the schema version. A false premise aborts the batch and rolls everything back.
//   3. drop only the three `no_delete` guards of the tables that hold cohort rows, delete in foreign-key order (alias key, manifest row, record), assert each row count.
//   4. restore the three guards with the byte-identical text read from `sqlite_master` BEFORE the batch, in the same transaction, before any commit, and assert that `sqlite_master` holds exactly
//      that text again. Guards are never dropped in a transaction of their own.
//   5. postconditions: cohort gone, retained totals reduced by exactly the cohort, `max(seq)` and the `sqlite_sequence` counter unchanged, object count and schema version unchanged, authority unchanged.
// It introduces no table, state, column, tombstone, filter or general delete: the three statements below delete the exact ids and keys of a proven list and nothing else.
//
// Scope held on purpose: the per-tick Event carries no refs and no sources (`tickEventInput`), and a clean cohort has no exception or disposition rows, so those tables are asserted EMPTY for the cohort
// and are not touched. A cohort that has any of them is refused ('incomplete'): the minimal alternative is to extend this plan with that table's guard, with its own review.
// The bound of THIS operation, not a product limit. Every statement binds the whole cohort as ONE JSON value (D1: 100 bound values and 100 KB per statement); an entry is at most ~700 bytes (id <= 160, key <= 240,
// etag <= 200, digest 64), so 100 entries stay under 70 KB with headroom. A larger proven cohort is not truncated: it is refused ('cohort_too_large') and either split into separately fenced, separately reviewed
// batches or this bound is re-derived from a transport check. The dated cohort is 44 rows.
export const MAX_COHORT=100;
export const RETIREMENT_GUARDS=Object.freeze(['event_record_no_delete','event_legacy_key_no_delete','event_import_manifest_no_delete']);
const GUARD_TABLE=Object.freeze({event_record_no_delete:'event_record',event_legacy_key_no_delete:'event_legacy_key',event_import_manifest_no_delete:'event_import_manifest'});
const ID=/^[a-zA-Z0-9_.:-]{1,160}$/,KEY=/^events\/items\/[0-9]{13}-[a-zA-Z0-9_.:-]{1,160}\.json$/,HEX64=/^[0-9a-f]{64}$/;

export class RetirementRefused extends Error{constructor(code,detail=null){super(code);this.name='RetirementRefused';this.code=code;this.detail=detail;}}
const refuse=(code,detail)=>{throw new RetirementRefused(code,detail);};

// cohort: [{id, key, etag, digest}], one legacy key per Event. -> the JSON text every statement binds once (D1 limits a statement to 100 bound values, one JSON value carries the whole list).
export function cohortJson(cohort){
 if(!Array.isArray(cohort)||!cohort.length)refuse('cohort_empty');
 if(cohort.length>MAX_COHORT)refuse('cohort_too_large',{max:MAX_COHORT});
 const ids=new Set(),keys=new Set();
 for(const entry of cohort){
  if(!entry||typeof entry!=='object'||Object.keys(entry).sort().join()!=='digest,etag,id,key')refuse('cohort_entry_shape');
  if(!ID.test(entry.id)||!KEY.test(entry.key)||typeof entry.etag!=='string'||!entry.etag.length||entry.etag.length>200||!HEX64.test(entry.digest))refuse('cohort_entry_value');
  if(!entry.key.endsWith('-'+entry.id+'.json'))refuse('cohort_key_id_mismatch');
  if(ids.has(entry.id)||keys.has(entry.key))refuse('cohort_duplicate');
  ids.add(entry.id);keys.add(entry.key);
 }
 return JSON.stringify(cohort.map(({id,key,etag,digest})=>({id,key,etag,digest})));
}
const EACH='json_each(?) j';
const J_ID="json_extract(j.value,'$.id')",J_KEY="json_extract(j.value,'$.key')",J_ETAG="json_extract(j.value,'$.etag')",J_DIGEST="json_extract(j.value,'$.digest')";
const IDS="(SELECT json_extract(value,'$.id') FROM json_each(?))",KEYS="(SELECT json_extract(value,'$.key') FROM json_each(?))";

// ---- the read: SELECT-only statements for the operator's `readBatch`, and their interpretation ----
export function stateStatements(cohort){
 const json=cohortJson(cohort);
 const count=(from,where)=>`(SELECT count(*) FROM ${from} WHERE ${where})`;
 return [
  {sql:'SELECT mode, generation FROM event_authority WHERE id = 1',params:[]},
  {sql:'SELECT version FROM schema_contract WHERE id = 1',params:[]},
  {sql:"SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN (?,?,?) ORDER BY name",params:[...RETIREMENT_GUARDS]},
  {sql:'SELECT count(*) AS objects FROM sqlite_master',params:[]},
  {sql:`SELECT (SELECT count(*) FROM event_record) AS records, (SELECT count(*) FROM event_legacy_key) AS keys, (SELECT count(*) FROM event_import_manifest) AS manifest,
   (SELECT max(seq) FROM event_record) AS max_seq, (SELECT seq FROM sqlite_sequence WHERE name = 'event_record') AS counter`,params:[]},
  {sql:`SELECT
   ${count(`event_record r, ${EACH}`,`r.id = ${J_ID} AND r.type = 'catalog_enrichment' AND r.origin = 'archive'`)} AS records,
   ${count(`event_legacy_key k, ${EACH}`,`k.event_id = ${J_ID} AND k.legacy_key = ${J_KEY}`)} AS keys,
   ${count(`event_import_manifest m, ${EACH}`,`m.legacy_key = ${J_KEY} AND m.event_id = ${J_ID} AND m.state = 'imported' AND m.etag = ${J_ETAG} AND m.read_digest = ${J_DIGEST} AND m.applied_etag = ${J_ETAG}`)} AS manifest,
   ${count(`event_record r, event_import_manifest m, ${EACH}`,`r.id = ${J_ID} AND m.event_id = r.id AND m.legacy_key = ${J_KEY} AND r.gen = m.applied_gen`)} AS bound,
   ${count(`event_legacy_key k, ${EACH}`,`k.event_id = ${J_ID}`)} AS key_rows,
   ${count(`event_ref c, ${EACH}`,`c.event_id = ${J_ID}`)} AS refs,
   ${count(`event_source c, ${EACH}`,`c.event_id = ${J_ID}`)} AS sources,
   ${count(`event_publication p, ${EACH}`,`p.id = ${J_ID}`)} AS publications,
   ${count(`event_import_exception x, ${EACH}`,`x.legacy_key = ${J_KEY}`)} AS exceptions,
   ${count(`event_import_disposition d, ${EACH}`,`d.legacy_key = ${J_KEY}`)} AS dispositions,
   ${count('event_import_manifest m',`m.event_id IN ${IDS}`)} AS manifest_rows`,params:Array(11).fill(json)},
  {sql:`SELECT count(*) AS n FROM event_record WHERE type = 'catalog_enrichment' AND id NOT IN ${IDS}`,params:[json]},
 ];
}
// results: one row array per statement, in order. -> the interpreted state, or null parts when a read came back empty (a missing row is never a known value).
export function interpretState(results){
 const one=index=>results[index]?.[0]??null;
 const authority=one(0),schema=one(1),objects=one(3),totals=one(4),cohort=one(5),other=one(6);
 const guards={};for(const row of results[2]??[])guards[row.name]=row.sql;
 const num=value=>value===null||value===undefined?null:Number(value);
 return {authority:authority?{mode:authority.mode,generation:num(authority.generation)}:null,schemaVersion:num(schema?.version),guards,objects:num(objects?.objects),
  totals:totals?{records:num(totals.records),keys:num(totals.keys),manifest:num(totals.manifest),maxSeq:num(totals.max_seq),counter:num(totals.counter)}:null,
  cohort:cohort?Object.fromEntries(Object.entries(cohort).map(([name,value])=>[name,num(value)])):null,otherCatalogEnrichment:num(other?.n)};
}

// ---- the complete before/after image (outside the batch) ----
// The in-batch premises are aggregates, because one D1 statement cannot hold a whole image. The proof of what changed is this image: EVERY column of EVERY row of every table the operation could touch, read in a
// deterministic primary-key order and in bounded pages, plus every schema object definition and the sequence counters. It is private (it holds Event bodies): it lives in the operator's memory or a local 0600 file,
// never in a repository, a comment or a log. It is read through `query(sql, params) -> rows`; any transport error propagates and is treated by the caller as 'uncertain'.
export const IMAGE_TABLES=Object.freeze(['event_record','event_ref','event_source','event_legacy_key','event_import_pass','event_import_manifest','event_import_exception','event_import_disposition','event_publication','event_authority','schema_contract']);
export const IMAGE_PAGE=200;
export async function readImage(query,{pageSize=IMAGE_PAGE}={}){
 const image={tables:{},columns:{},counts:{},master:null,sequence:null};
 for(const table of IMAGE_TABLES){
  const info=await query('SELECT name, pk FROM pragma_table_info(?) ORDER BY cid',[table]);
  const columns=info.map(row=>row.name),keys=info.filter(row=>Number(row.pk)>0).sort((a,b)=>Number(a.pk)-Number(b.pk)).map(row=>row.name);
  image.columns[table]=columns;
  const countOf=async()=>Number((await query(`SELECT count(*) AS n FROM ${table}`,[]))[0]?.n);
  const first=await countOf();
  const rows=[];
  if(keys.length&&Number.isInteger(first))for(let offset=0;offset<first;offset+=pageSize){
   const page=await query(`SELECT * FROM ${table} ORDER BY ${keys.join(', ')} LIMIT ? OFFSET ?`,[pageSize,offset]);
   rows.push(...page);
   if(page.length<Math.min(pageSize,first-offset))break;
  }
  image.tables[table]=rows;
  image.counts[table]=first;
  // a count that moved while the pages were read is not a consistent image: leave it visible, the validation below refuses it
  const last=await countOf();
  if(last!==first)image.counts[table]=null;
 }
 // the two metadata reads follow the same discipline as the tables: an independent count, bounded ordered pages, a count that must not move
 const paged=async(from,columns,order)=>{
  const countOf=async()=>Number((await query(`SELECT count(*) AS n FROM ${from}`,[]))[0]?.n);
  const first=await countOf(),rows=[];
  if(Number.isInteger(first))for(let offset=0;offset<first;offset+=pageSize){
   const page=await query(`SELECT ${columns} FROM ${from} ORDER BY ${order} LIMIT ? OFFSET ?`,[pageSize,offset]);
   rows.push(...page);
   if(page.length<Math.min(pageSize,first-offset))break;
  }
  const last=await countOf();
  return {rows,count:last===first?first:null};
 };
 const master=await paged('sqlite_master','type, name, tbl_name, sql','type, name');
 const sequence=await paged('sqlite_sequence','name, seq','name');
 image.master=master.rows;image.counts.sqlite_master=master.count;
 image.sequence=sequence.rows;image.counts.sqlite_sequence=sequence.count;
 return image;
}
// The problems that make an image unusable as a proof. Empty = complete. Never trusts a flag: it re-derives completeness from the data.
export function imageProblems(image){
 const problems=[];
 if(!image||typeof image!=='object')return ['image_missing'];
 for(const table of IMAGE_TABLES){
  const rows=image.tables?.[table],columns=image.columns?.[table];
  if(!Array.isArray(rows)||!Array.isArray(columns)||!columns.length){problems.push('table_missing:'+table);continue;}
  if(!Number.isInteger(image.counts?.[table])||image.counts[table]!==rows.length){problems.push('table_incomplete:'+table);continue;}
  const names=[...columns].sort().join(',');
  if(!rows.every(row=>row&&typeof row==='object'&&Object.keys(row).sort().join(',')===names))problems.push('row_incomplete:'+table);
 }
 // schema objects and sequence counters: the row count must equal an independent count, each row its full shape, and the totals must agree with the separately read aggregates of captureState
 const shaped=(rows,names)=>Array.isArray(rows)&&rows.every(row=>row&&typeof row==='object'&&Object.keys(row).sort().join(',')===names);
 if(!shaped(image.master,'name,sql,tbl_name,type')||!image.master.length||!Number.isInteger(image.counts?.sqlite_master)||image.counts.sqlite_master!==image.master.length)problems.push('schema_incomplete');
 if(!Number.isInteger(image.objects)||!Array.isArray(image.master)||image.objects!==image.master.length)problems.push('schema_object_count');
 if(!shaped(image.sequence,'name,seq')||!Number.isInteger(image.counts?.sqlite_sequence)||image.counts.sqlite_sequence!==image.sequence.length)problems.push('sequence_incomplete');
 const counter=Array.isArray(image.sequence)?image.sequence.find(row=>row.name==='event_record'):null;
 if(!counter||!Number.isInteger(image.counter)||Number(counter.seq)!==image.counter)problems.push('sequence_counter');
 return problems;
}
// The state read of the operation: the aggregate premises plus the complete image.
export async function captureState(query,cohort){
 const results=[];
 for(const item of stateStatements(cohort))results.push(await query(item.sql,item.params));
 const state=interpretState(results);
 // the aggregates read separately from the image are the independent counts the image is checked against: the object count and the event_record counter
 const image=await readImage(query);
 image.objects=state.objects;image.counter=state.totals?.counter??null;
 return {...state,image};
}
// The image the database must have after a clean apply: the before-image minus exactly the cohort's rows. Null when the cohort is not in the before-image as proven.
export function expectedAfterImage(before,cohort){
 const ids=new Set(cohort.map(entry=>entry.id)),keys=new Set(cohort.map(entry=>entry.key));
 const image=JSON.parse(JSON.stringify(before));
 const drop=(table,test)=>{const kept=image.tables[table].filter(row=>!test(row));const removed=image.tables[table].length-kept.length;image.tables[table]=kept;image.counts[table]=kept.length;return removed;};
 const n=cohort.length;
 if(drop('event_record',row=>ids.has(row.id))!==n||drop('event_legacy_key',row=>ids.has(row.event_id)&&keys.has(row.legacy_key))!==n||drop('event_import_manifest',row=>ids.has(row.event_id)&&keys.has(row.legacy_key))!==n)return null;
 return image;
}

// ---- the write: one atomic batch ----
const assertWitness=(condition,params,code='witness')=>({sql:`INSERT INTO event_assert (ok, code) SELECT (${condition}), '${code}'`,params});
const SQL_DDL_TEXT=name=>new RegExp('^CREATE TRIGGER '+name+'\\b');
// before: interpretState() of the read taken immediately before. Refuses to build a batch from a state that cannot be a clean premise; the in-batch premises are still the authority.
export function retirementBatch({cohort,before}){
 const json=cohortJson(cohort),n=cohort.length;
 if(!before||!before.authority||before.authority.mode!=='r2'||before.authority.generation!==0)refuse('authority_not_r2_gen0');
 if(imageProblems(before.image).length)refuse('image_incomplete',{problems:imageProblems(before.image)});
 if(!Number.isInteger(before.schemaVersion)||!before.totals||Object.values(before.totals).some(value=>!Number.isInteger(value))||!Number.isInteger(before.objects))refuse('state_incomplete');
 for(const name of RETIREMENT_GUARDS)if(typeof before.guards?.[name]!=='string'||!SQL_DDL_TEXT(name).test(before.guards[name]))refuse('guard_text_missing',{guard:name});
 const c=before.cohort;
 if(!c||c.records!==n||c.keys!==n||c.manifest!==n||c.bound!==n||c.key_rows!==n||c.manifest_rows!==n)refuse('cohort_not_exact',{expected:n});
 if(c.refs!==0||c.sources!==0||c.publications!==0||c.exceptions!==0||c.dispositions!==0)refuse('incomplete',{children:true});
 if(!Number.isInteger(before.otherCatalogEnrichment))refuse('state_incomplete');
 // At authority r2/0 the archive holds only imported legacy objects, so a `catalog_enrichment` row outside the proven cohort is an UNPROVEN row (never assumed to be an episode report): refuse, do not retire around it.
 if(before.otherCatalogEnrichment!==0)refuse('unproven_catalog_enrichment_rows',{count:before.otherCatalogEnrichment});
 const {totals}=before;
 const present=(from,where)=>`(SELECT count(*) FROM ${from} WHERE ${where})`;
 const statements=[];
 // 1. fence: the existing authority sink aborts the batch unless the marker is `r2`/0 at THIS statement.
 statements.push({sql:"INSERT INTO event_authority_assert (ok) SELECT ((SELECT count(*) FROM event_authority WHERE id = 1 AND mode = 'r2' AND generation = 0) = 1)",params:[]});
 // 2. premises, all of them true now or the batch aborts.
 statements.push(assertWitness('(SELECT version FROM schema_contract WHERE id = 1) = ?',[before.schemaVersion]));
 statements.push(assertWitness('(SELECT count(*) FROM sqlite_master) = ?',[before.objects]));
 for(const name of RETIREMENT_GUARDS)statements.push(assertWitness("(SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?) = ?",[name,before.guards[name]]));
 statements.push(assertWitness(`(SELECT count(*) FROM event_record) = ? AND (SELECT count(*) FROM event_legacy_key) = ? AND (SELECT count(*) FROM event_import_manifest) = ?
  AND (SELECT max(seq) FROM event_record) = ? AND (SELECT seq FROM sqlite_sequence WHERE name = 'event_record') = ?`,[totals.records,totals.keys,totals.manifest,totals.maxSeq,totals.counter]));
 // every table the operation could touch has exactly the row count of the before-image (the field-level proof is the image read outside; a count is what one statement can assert)
 statements.push(assertWitness(IMAGE_TABLES.map(table=>`(SELECT count(*) FROM ${table}) = ?`).join(' AND '),IMAGE_TABLES.map(table=>before.image.counts[table])));
 statements.push(assertWitness(present(`event_record r, ${EACH}`,`r.id = ${J_ID} AND r.type = 'catalog_enrichment' AND r.origin = 'archive'`)+' = ?',[json,n]));
 statements.push(assertWitness(present(`event_legacy_key k, ${EACH}`,`k.event_id = ${J_ID} AND k.legacy_key = ${J_KEY}`)+' = ? AND '+present(`event_legacy_key k, ${EACH}`,`k.event_id = ${J_ID}`)+' = ?',[json,n,json,n]));
 statements.push(assertWitness(present(`event_import_manifest m, ${EACH}`,`m.legacy_key = ${J_KEY} AND m.event_id = ${J_ID} AND m.state = 'imported' AND m.etag = ${J_ETAG} AND m.read_digest = ${J_DIGEST} AND m.applied_etag = ${J_ETAG}`)+' = ? AND '+present('event_import_manifest m',`m.event_id IN ${IDS}`)+' = ?',[json,n,json,n]));
 statements.push(assertWitness(present(`event_record r, event_import_manifest m, ${EACH}`,`r.id = ${J_ID} AND m.event_id = r.id AND m.legacy_key = ${J_KEY} AND r.gen = m.applied_gen`)+' = ?',[json,n]));
 statements.push(assertWitness(`${present('event_record',`type = 'catalog_enrichment' AND id NOT IN ${IDS}`)} = 0`,[json]));
 for(const [table,column,list] of [['event_ref','event_id',IDS],['event_source','event_id',IDS],['event_publication','id',IDS],['event_import_exception','legacy_key',KEYS],['event_import_disposition','legacy_key',KEYS]])
  statements.push(assertWitness(`${present(table,`${column} IN ${list}`)} = 0`,[json],'incomplete'));
 // 3. drop the three guards, delete in foreign-key order, assert each count.
 for(const name of RETIREMENT_GUARDS)statements.push({sql:`DROP TRIGGER ${name}`,params:[]});
 statements.push({sql:`DELETE FROM event_legacy_key WHERE event_id IN ${IDS} AND legacy_key IN ${KEYS}`,params:[json,json]},assertWitness('changes() = ?',[n],'incomplete'));
 statements.push({sql:`DELETE FROM event_import_manifest WHERE legacy_key IN ${KEYS} AND event_id IN ${IDS} AND state = 'imported'`,params:[json,json]},assertWitness('changes() = ?',[n],'incomplete'));
 statements.push({sql:`DELETE FROM event_record WHERE id IN ${IDS} AND type = 'catalog_enrichment' AND origin = 'archive'`,params:[json]},assertWitness('changes() = ?',[n],'incomplete'));
 // 4. restore the guards byte for byte, in this transaction, and prove the stored text is the one read before.
 for(const name of RETIREMENT_GUARDS)statements.push({sql:before.guards[name],params:[]});
 for(const name of RETIREMENT_GUARDS)statements.push(assertWitness("(SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?) = ?",[name,before.guards[name]]));
 // 5. postconditions.
 statements.push(assertWitness(`(SELECT count(*) FROM event_record) = ? AND (SELECT count(*) FROM event_legacy_key) = ? AND (SELECT count(*) FROM event_import_manifest) = ?
  AND (SELECT max(seq) FROM event_record) = ? AND (SELECT seq FROM sqlite_sequence WHERE name = 'event_record') = ?`,[totals.records-n,totals.keys-n,totals.manifest-n,totals.maxSeq,totals.counter],'incomplete'));
 statements.push(assertWitness(`${present(`event_record r, ${EACH}`,`r.id = ${J_ID}`)} + ${present(`event_legacy_key k, ${EACH}`,`k.event_id = ${J_ID}`)} + ${present(`event_import_manifest m, ${EACH}`,`m.event_id = ${J_ID}`)} = 0`,[json,json,json],'incomplete'));
 statements.push(assertWitness("(SELECT count(*) FROM sqlite_master) = ? AND (SELECT version FROM schema_contract WHERE id = 1) = ? AND (SELECT count(*) FROM event_authority WHERE id = 1 AND mode = 'r2' AND generation = 0) = 1",[before.objects,before.schemaVersion],'incomplete'));
 return {statements,expected:{removed:n,totals:{records:totals.records-n,keys:totals.keys-n,manifest:totals.manifest-n,maxSeq:totals.maxSeq,counter:totals.counter}}};
}

// ---- after a lost response or a failed batch: read again and classify. The only legitimate answers are the whole before-image or the whole after-image. ----
// Attribution of the database after an uncertain response (lost response, timeout, transport error). Three answers only:
//   'applied'    the after-image equals the before-image minus exactly the cohort's rows, every column of every other row, every child and pass/exception/disposition/publication row, every schema object definition and the
//                sequence counters included; plus the aggregate premises (authority, schema version, guards, totals, max seq and counter) as expected;
//   'unchanged'  the after-image equals the before-image, cohort rows included, field by field;
//   'uncertain'  anything else: any drift, a partial cohort, an incomplete or truncated image on either side, an unreadable part. The attribution is then NOT proven: do not retry, do not repair, stop and take the
//                evidence to the owner. A comparison that is not complete is never called proven.
export function reconcile({before,after,cohort}){
 const n=cohort.length,diffs=[];
 const same=(name,a,b)=>{if(a===null||a===undefined||JSON.stringify(a)!==JSON.stringify(b))diffs.push(name);};
 const beforeProblems=imageProblems(before?.image),afterProblems=imageProblems(after?.image);
 if(beforeProblems.length)diffs.push('before_image_incomplete');
 if(afterProblems.length)diffs.push('after_image_incomplete');
 same('authority',after.authority,before.authority);same('schema_version',after.schemaVersion,before.schemaVersion);same('guards',after.guards,before.guards);same('objects',after.objects,before.objects);
 same('other_catalog_enrichment',after.otherCatalogEnrichment,before.otherCatalogEnrichment);
 if(diffs.includes('before_image_incomplete')||diffs.includes('after_image_incomplete'))return {state:'uncertain',diffs};
 const expected=expectedAfterImage(before.image,cohort);
 if(!expected)return {state:'uncertain',diffs:[...diffs,'before_cohort_not_in_image']};
 const applied=JSON.stringify(after.image)===JSON.stringify(expected),unchanged=JSON.stringify(after.image)===JSON.stringify(before.image);
 if(!applied&&!unchanged)diffs.push('image');
 if(!after.totals||!before.totals)diffs.push('totals');
 else if(applied)same('totals_after_image',after.totals,{records:before.totals.records-n,keys:before.totals.keys-n,manifest:before.totals.manifest-n,maxSeq:before.totals.maxSeq,counter:before.totals.counter});
 else if(unchanged)same('totals_before_image',after.totals,before.totals);
 if(diffs.length)return {state:'uncertain',diffs};
 return {state:applied?'applied':'unchanged',diffs:[]};
}
