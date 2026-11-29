// AIR-714 / ADR 0230. The publication index and its schema probe. Not imported by the Worker bundle: until a later slice wires the
// shared publication function, nothing in a request reads or writes these statements. Absent schema (migration 0057 not applied)
// is inert. An unreadable or partial schema is a fault, never "absent".
export const PUBLICATION_SCHEMA_VERSION=57;
export const PUBLICATION_TABLE='event_publication';
export const PUB_MODE_TABLES=Object.freeze(['letterboxd_slot','canonical_producer_outcome','catalog_enrichment_tick']);
export const PUBLICATION_TRIGGERS=Object.freeze([
 'event_publication_no_update','event_publication_no_delete',
 'letterboxd_slot_pub_mode_frozen','pub_mode_frozen_producer_outcome','catalog_enrichment_tick_pub_mode_frozen',
]);
const COLUMNS=Object.freeze(['seq','id','type','occurred_at','published_at','payload_key']);

function fault(code){const error=new Error(code);error.code=code;return error;}

// One statement. `absent` is proven: an integer version below 57, no publication object and no pub_mode column. `active` is the
// whole of 0057: the STRICT table, the type index, the five triggers and a nullable pub_mode on each carrier. Anything else is
// `invalid` (a partial install). A failed read is `event_publication_schema_unreadable`, never absent.
const PROBE_SQL="SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,"
 +"(SELECT typeof(version) FROM schema_contract WHERE id=1) AS version_type,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE name IN ('event_publication','event_publication_by_type',"
 +PUBLICATION_TRIGGERS.map(name=>"'"+name+"'").join(',')+")) AS objects,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='event_publication') AS table_sql,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='event_publication_by_type' AND tbl_name='event_publication') AS indexes,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name IN ("+PUBLICATION_TRIGGERS.map(name=>"'"+name+"'").join(',')+")) AS triggers,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ("+PUB_MODE_TABLES.map(name=>"'"+name+"'").join(',')+") AND sql LIKE '%pub_mode%') AS carriers";

export function publicationSchemaVerdict(row){
 if(!row||typeof row!=='object')return 'invalid';
 if(row.version_type!=='integer'||row.version===null||!Number.isInteger(Number(row.version)))return 'invalid';
 const version=Number(row.version),objects=Number(row.objects);
 if(!Number.isInteger(objects)||!Number.isInteger(Number(row.carriers)))return 'invalid';
 const carriers=Number(row.carriers);
 if(version<PUBLICATION_SCHEMA_VERSION)return objects===0&&carriers===0?'absent':'invalid';
 const sql=typeof row.table_sql==='string'?row.table_sql:'';
 const whole=/\)\s*STRICT\s*$/i.test(sql)&&COLUMNS.every(column=>new RegExp('(^|[\\s,(])'+column+'\\s+(TEXT|INTEGER)\\b').test(sql));
 const full=whole&&Number(row.indexes)===1&&Number(row.triggers)===PUBLICATION_TRIGGERS.length&&carriers===PUB_MODE_TABLES.length
  &&objects===1+1+PUBLICATION_TRIGGERS.length;
 return full?'active':'invalid';
}

export async function readPublicationSchema(env){
 let row;
 try{row=await env.DB.prepare(PROBE_SQL).first();}catch{throw fault('event_publication_schema_unreadable');}
 const verdict=publicationSchemaVerdict(row);
 if(verdict==='invalid')throw fault('event_publication_schema_invalid');
 return verdict;
}

// The insert of decision 2, monotone in seq (decision 4): published_at is the greater of the statement time and the published_at of
// the current highest seq, computed in the same statement. ON CONFLICT(id) DO NOTHING, then the caller reads the row back. A lost
// reply, a repeat and a concurrent writer all land on the first row. Not called from any writer in this slice.
export const PUBLICATION_INSERT="INSERT INTO event_publication (id, type, occurred_at, published_at, payload_key) "
 +"SELECT ?, ?, ?, max(?, coalesce((SELECT published_at FROM event_publication ORDER BY seq DESC LIMIT 1), ?)), ? "
 +"ON CONFLICT(id) DO NOTHING";
export const PUBLICATION_READBACK="SELECT seq, id, type, occurred_at, published_at, payload_key FROM event_publication WHERE id=?";

// The row read back is the only proof of publication. `run` does not report changes: a lost reply and a repeat both return the first row.
export async function recordPublication(env,{id,type,occurredAt,statementAt,payloadKey}){
 await env.DB.prepare(PUBLICATION_INSERT).bind(id,type,occurredAt,statementAt,statementAt,payloadKey).run();
 const row=await env.DB.prepare(PUBLICATION_READBACK).bind(id).first();
 if(!row)throw fault('event_publication_not_read_back');
 return row;
}
