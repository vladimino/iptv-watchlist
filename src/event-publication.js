// AIR-714 / ADR 0230. The publication index and its schema probe. Not imported by the Worker bundle: until a later slice wires the
// shared publication function, nothing in a request reads or writes these statements. A proven absence (version below 57, the
// three carriers present, none of the new objects, no pub_mode column) is inert. Anything partial, mis-shaped or unreadable is a
// fault, never "absent".
export const PUBLICATION_SCHEMA_VERSION=57;
export const PUBLICATION_TABLE='event_publication';
export const PUB_MODE_TABLES=Object.freeze(['letterboxd_slot','canonical_producer_outcome','catalog_enrichment_tick']);
export const PUBLICATION_TRIGGERS=Object.freeze([
 'event_publication_insert_conflict','event_publication_no_update','event_publication_no_delete',
 'letterboxd_slot_pub_mode_frozen','pub_mode_frozen_producer_outcome','catalog_enrichment_tick_pub_mode_frozen',
]);
const norm=sql=>String(sql??'').replace(/\s+/g,' ').trim();
// The text SQLite stores for the objects 0057 creates. The probe accepts only these definitions, the whole table included.
export const PUBLICATION_TABLE_SQL=norm(`CREATE TABLE event_publication (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 id TEXT NOT NULL UNIQUE CHECK (length(id) BETWEEN 1 AND 120 AND id NOT GLOB '*[^a-zA-Z0-9_.:-]*'),
 type TEXT NOT NULL CHECK (length(type) BETWEEN 1 AND 40 AND type GLOB '[a-z]*' AND type NOT GLOB '*[^a-z0-9_]*'),
 occurred_at TEXT NOT NULL CHECK (
  length(occurred_at) = 24
  AND substr(occurred_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  AND substr(occurred_at, 11, 1) = 'T'
  AND substr(occurred_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]'
  AND substr(occurred_at, 20, 1) = '.'
  AND substr(occurred_at, 21, 3) GLOB '[0-9][0-9][0-9]'
  AND substr(occurred_at, 24, 1) = 'Z'
 ),
 published_at TEXT NOT NULL CHECK (
  length(published_at) = 24
  AND substr(published_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'
  AND substr(published_at, 11, 1) = 'T'
  AND substr(published_at, 12, 8) GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]'
  AND substr(published_at, 20, 1) = '.'
  AND substr(published_at, 21, 3) GLOB '[0-9][0-9][0-9]'
  AND substr(published_at, 24, 1) = 'Z'
 ),
 payload_key TEXT NOT NULL CHECK (payload_key GLOB 'events/pub/*.json' AND length(payload_key) BETWEEN 16 AND 180)
) STRICT`);
export const PUBLICATION_INDEX_SQL=norm('CREATE INDEX event_publication_by_type ON event_publication (type, seq)');
export const PUBLICATION_TRIGGER_SQL=Object.freeze({
 event_publication_insert_conflict:norm(`CREATE TRIGGER event_publication_insert_conflict BEFORE INSERT ON event_publication FOR EACH ROW BEGIN SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM event_publication WHERE id = NEW.id); SELECT RAISE(ABORT, 'event_publication_seq_taken') WHERE NEW.seq IS NOT NULL AND EXISTS (SELECT 1 FROM event_publication WHERE seq = NEW.seq); END`),
 event_publication_no_update:norm(`CREATE TRIGGER event_publication_no_update BEFORE UPDATE ON event_publication BEGIN SELECT RAISE(ABORT, 'event_publication_immutable'); END`),
 event_publication_no_delete:norm(`CREATE TRIGGER event_publication_no_delete BEFORE DELETE ON event_publication BEGIN SELECT RAISE(ABORT, 'event_publication_no_delete'); END`),
 letterboxd_slot_pub_mode_frozen:norm(`CREATE TRIGGER letterboxd_slot_pub_mode_frozen BEFORE UPDATE OF pub_mode ON letterboxd_slot FOR EACH ROW WHEN NEW.pub_mode IS NOT OLD.pub_mode BEGIN SELECT RAISE(ABORT, 'letterboxd_slot_pub_mode'); END`),
 pub_mode_frozen_producer_outcome:norm(`CREATE TRIGGER pub_mode_frozen_producer_outcome BEFORE UPDATE OF pub_mode ON canonical_producer_outcome FOR EACH ROW WHEN NEW.pub_mode IS NOT OLD.pub_mode BEGIN SELECT RAISE(ABORT, 'canonical_producer_outcome_pub_mode'); END`),
 catalog_enrichment_tick_pub_mode_frozen:norm(`CREATE TRIGGER catalog_enrichment_tick_pub_mode_frozen BEFORE UPDATE OF pub_mode ON catalog_enrichment_tick FOR EACH ROW WHEN NEW.pub_mode IS NOT OLD.pub_mode BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_tick_pub_mode'); END`),
});
const PUB_MODE_SQL='pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2)';

function fault(code){const error=new Error(code);error.code=code;return error;}

const RESERVED=[PUBLICATION_TABLE,'event_publication_by_type',...PUBLICATION_TRIGGERS];
const triggerSelects=PUBLICATION_TRIGGERS.map(name=>
 "(SELECT sql FROM sqlite_master WHERE type='trigger' AND name='"+name+"') AS "+name+"_sql,"
 +"(SELECT tbl_name FROM sqlite_master WHERE type='trigger' AND name='"+name+"') AS "+name+"_table").join(',');
const carrierSelects=PUB_MODE_TABLES.map(name=>
 "(SELECT type FROM sqlite_master WHERE name='"+name+"') AS "+name+"_kind,"
 +"(SELECT COUNT(*) FROM pragma_table_info('"+name+"')) AS "+name+"_cols,"
 +"(SELECT type FROM pragma_table_info('"+name+"') WHERE name='pub_mode') AS "+name+"_pub_type,"
 +"(SELECT \"notnull\" FROM pragma_table_info('"+name+"') WHERE name='pub_mode') AS "+name+"_pub_notnull,"
 +"(SELECT dflt_value FROM pragma_table_info('"+name+"') WHERE name='pub_mode') AS "+name+"_pub_default,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='"+name+"') AS "+name+"_sql").join(',');
// `reserved` counts every sqlite_master row of a reserved name, whatever its type or the table it sits on. A view or an index of
// that name is therefore not an absence.
const PROBE_SQL="SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,"
 +"(SELECT typeof(version) FROM schema_contract WHERE id=1) AS version_type,"
 +"(SELECT COUNT(*) FROM schema_contract) AS contract_rows,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE name IN ("+RESERVED.map(name=>"'"+name+"'").join(',')+")) AS reserved,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='event_publication') AS table_sql,"
 +"(SELECT sql FROM sqlite_master WHERE type='index' AND name='event_publication_by_type' AND tbl_name='event_publication') AS index_sql,"
 +triggerSelects+","+carrierSelects;

// The column clause must be exactly the nullable check, and what follows it in the stored CREATE must be the next column or the
// end of the table. A DEFAULT, including DEFAULT 2, is a different column.
function pubModeClause(sql){
 const text=norm(sql),at=text.indexOf(PUB_MODE_SQL);
 if(at<0)return false;
 const rest=text.slice(at+PUB_MODE_SQL.length).replace(/^\s+/,'');
 return rest.startsWith(',')||rest.startsWith(')');
}
function pubMode(row,name){
 const type=row[name+'_pub_type'],notNull=row[name+'_pub_notnull'],dflt=row[name+'_pub_default'];
 if((type==null||type===undefined)&&(notNull==null||notNull===undefined)&&(dflt==null||dflt===undefined))return 'missing';
 const bare=dflt==null||dflt===undefined;
 return row[name+'_kind']==='table'&&type==='INTEGER'&&Number(notNull)===0&&bare&&pubModeClause(row[name+'_sql'])?'ok':'wrong';
}

export function publicationSchemaVerdict(row){
 if(!row||typeof row!=='object')return 'invalid';
 if(Number(row.contract_rows)!==1||row.version_type!=='integer'||row.version===null||!Number.isInteger(Number(row.version)))return 'invalid';
 if(!Number.isInteger(Number(row.reserved)))return 'invalid';
 const version=Number(row.version),reserved=Number(row.reserved);
 const carriersAreTables=PUB_MODE_TABLES.every(name=>row[name+'_kind']==='table'&&Number(row[name+'_cols'])>0);
 if(version<PUBLICATION_SCHEMA_VERSION)return reserved===0&&carriersAreTables&&PUB_MODE_TABLES.every(name=>pubMode(row,name)==='missing')?'absent':'invalid';
 if(reserved!==RESERVED.length||!carriersAreTables)return 'invalid';
 if(norm(row.table_sql)!==PUBLICATION_TABLE_SQL||norm(row.index_sql)!==PUBLICATION_INDEX_SQL)return 'invalid';
 for(const name of PUBLICATION_TRIGGERS){
  if(norm(row[name+'_sql'])!==PUBLICATION_TRIGGER_SQL[name]||row[name+'_table']!==(name.startsWith('event_publication')?'event_publication':name.startsWith('letterboxd')?'letterboxd_slot':name.startsWith('pub_mode_frozen_producer')?'canonical_producer_outcome':'catalog_enrichment_tick'))return 'invalid';
 }
 if(PUB_MODE_TABLES.some(name=>pubMode(row,name)!=='ok'))return 'invalid';
 return 'active';
}

export async function readPublicationSchema(env){
 let row;
 try{row=await env.DB.prepare(PROBE_SQL).first();}catch{throw fault('event_publication_schema_unreadable');}
 const verdict=publicationSchemaVerdict(row);
 if(verdict==='invalid')throw fault('event_publication_schema_invalid');
 return verdict;
}

// occurred_at is the event's own time, normalised to the 24-character millisecond form the column stores. Seconds-only UTC
// (`…T13:00:00Z`, what some writers emit) becomes `…T13:00:00.000Z`. Anything else inserts no row. published_at is the database
// clock of this statement, raised to the current head so it never sorts behind an earlier seq.
const OCCURRED="CASE"
 +" WHEN length(?)=24 AND substr(?,20,1)='.' AND substr(?,-1)='Z' THEN ?"
 +" WHEN length(?)=20 AND substr(?,-1)='Z' THEN substr(?,1,19)||'.000Z'"
 +" ELSE NULL END";
export const PUBLICATION_INSERT="INSERT INTO event_publication (id, type, occurred_at, published_at, payload_key) "
 +"SELECT id, type, occurred_at, max(strftime('%Y-%m-%dT%H:%M:%fZ','now'), coalesce((SELECT published_at FROM event_publication ORDER BY seq DESC LIMIT 1), strftime('%Y-%m-%dT%H:%M:%fZ','now'))), payload_key "
 +"FROM (SELECT ? AS id, ? AS type, "+OCCURRED+" AS occurred_at, ? AS payload_key) "
 +"WHERE occurred_at IS NOT NULL ON CONFLICT(id) DO NOTHING";
export const PUBLICATION_READBACK="SELECT seq, id, type, occurred_at, published_at, payload_key FROM event_publication WHERE id=?";

// The row read back is the only proof of publication. There is no caller clock: published_at is the database statement time.
export async function recordPublication(env,{id,type,occurredAt,payloadKey}){
 const occurred=[occurredAt,occurredAt,occurredAt,occurredAt,occurredAt,occurredAt,occurredAt];
 await env.DB.prepare(PUBLICATION_INSERT).bind(id,type,...occurred,payloadKey).run();
 const row=await env.DB.prepare(PUBLICATION_READBACK).bind(id).first();
 if(!row)throw fault('event_publication_not_read_back');
 return row;
}
