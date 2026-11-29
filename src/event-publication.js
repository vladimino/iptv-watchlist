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
// The text SQLite stores for the objects 0057 creates. The probe accepts only these definitions (target, body, index keys).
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

const triggerSelects=PUBLICATION_TRIGGERS.map(name=>
 "(SELECT sql FROM sqlite_master WHERE type='trigger' AND name='"+name+"') AS "+name+"_sql,"
 +"(SELECT tbl_name FROM sqlite_master WHERE type='trigger' AND name='"+name+"') AS "+name+"_table").join(',');
const carrierSelects=PUB_MODE_TABLES.map(name=>
 "(SELECT COUNT(*) FROM pragma_table_info('"+name+"')) AS "+name+"_cols,"
 +"(SELECT type FROM pragma_table_info('"+name+"') WHERE name='pub_mode') AS "+name+"_pub_type,"
 +"(SELECT \"notnull\" FROM pragma_table_info('"+name+"') WHERE name='pub_mode') AS "+name+"_pub_notnull,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='"+name+"') AS "+name+"_sql").join(',');
const PROBE_SQL="SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,"
 +"(SELECT typeof(version) FROM schema_contract WHERE id=1) AS version_type,"
 +"(SELECT COUNT(*) FROM schema_contract) AS contract_rows,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='event_publication') AS table_sql,"
 +"(SELECT sql FROM sqlite_master WHERE type='index' AND name='event_publication_by_type' AND tbl_name='event_publication') AS index_sql,"
 +triggerSelects+","+carrierSelects;

function columnShape(sql){
 const text=norm(sql);
 if(!/\) STRICT$/i.test(text))return false;
 const column=name=>{
  const match=text.match(new RegExp('(?:^|[,(]) '+name+' ([A-Z]+)( NOT NULL)?( PRIMARY KEY AUTOINCREMENT| UNIQUE)?'));
  return match?{type:match[1],notNull:match[2]===' NOT NULL',tail:match[3]||''}:null;
 };
 const seq=column('seq'),id=column('id'),type=column('type'),occurred=column('occurred_at'),published=column('published_at'),key=column('payload_key');
 return seq?.type==='INTEGER'&&seq.tail===' PRIMARY KEY AUTOINCREMENT'
  &&id?.type==='TEXT'&&id.notNull&&id.tail===' UNIQUE'
  &&type?.type==='TEXT'&&type.notNull&&occurred?.type==='TEXT'&&occurred.notNull
  &&published?.type==='TEXT'&&published.notNull&&key?.type==='TEXT'&&key.notNull
  &&/length\(occurred_at\) = 24/.test(text)&&/length\(published_at\) = 24/.test(text);
}

export function publicationSchemaVerdict(row){
 if(!row||typeof row!=='object')return 'invalid';
 if(Number(row.contract_rows)!==1||row.version_type!=='integer'||row.version===null||!Number.isInteger(Number(row.version)))return 'invalid';
 const version=Number(row.version);
 const carriersOk=PUB_MODE_TABLES.every(name=>Number(row[name+'_cols'])>0);
 const pubMode=name=>{
  const type=row[name+'_pub_type'],notNull=Number(row[name+'_pub_notnull']);
  return type==null&&(row[name+'_pub_notnull']===null||row[name+'_pub_notnull']===undefined)
   ?'missing':type==='INTEGER'&&notNull===0&&norm(row[name+'_sql']).includes(PUB_MODE_SQL)?'ok':'wrong';
 };
 const anyPublication=row.table_sql!=null||row.index_sql!=null||PUBLICATION_TRIGGERS.some(name=>row[name+'_sql']!=null);
 const anyMode=PUB_MODE_TABLES.some(name=>pubMode(name)!=='missing');
 if(version<PUBLICATION_SCHEMA_VERSION)return !anyPublication&&!anyMode&&carriersOk?'absent':'invalid';
 if(!carriersOk||!columnShape(row.table_sql)||norm(row.index_sql)!==PUBLICATION_INDEX_SQL)return 'invalid';
 for(const name of PUBLICATION_TRIGGERS){
  if(norm(row[name+'_sql'])!==PUBLICATION_TRIGGER_SQL[name])return 'invalid';
 }
 if(PUB_MODE_TABLES.some(name=>pubMode(name)!=='ok'))return 'invalid';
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
