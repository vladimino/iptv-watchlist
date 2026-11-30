// AIR-735 / ADR 0233. Inert carriers for a Catalog Enrichment episode. The drain does not import this module.
// A proven absence (version below 59 and none of the new objects) is the legacy path. A partial or unreadable schema is a
// diagnostic and is not an active gate. The gate is active only when the schema is complete and the lease row holds both
// reporting_baseline_gen and last_closed_gen. This file never sets those columns and never joins an effect batch.
const episodeNorm=sql=>String(sql??'').replace(/\s+/g,' ').trim();
export const EPISODE_SCHEMA_VERSION=59;
export const EPISODE_OBJECTS=Object.freeze([
 'catalog_enrichment_episode_note','catalog_enrichment_episode_report',
 'catalog_enrichment_attempt_gen','catalog_enrichment_baseline_once','catalog_enrichment_last_closed_forward','catalog_enrichment_boundary_forward',
 'catalog_enrichment_episode_note_write_once','catalog_enrichment_episode_note_no_update','catalog_enrichment_episode_note_no_delete',
 'catalog_enrichment_episode_report_no_update','catalog_enrichment_episode_report_no_delete',
 'catalog_enrichment_tick_emission_frozen',
]);
const EPISODE_SQL=Object.freeze({
 catalog_enrichment_episode_note:episodeNorm(`CREATE TABLE catalog_enrichment_episode_note (
 attempt_gen INTEGER PRIMARY KEY CHECK (attempt_gen >= 1),
 partial INTEGER NOT NULL CHECK (partial IN (0, 1)),
 units INTEGER CHECK (units IS NULL OR units >= 0),
 film_steps INTEGER CHECK (film_steps IS NULL OR film_steps >= 0),
 errors INTEGER CHECK (errors IS NULL OR errors >= 0),
 failed_statements INTEGER CHECK (failed_statements IS NULL OR failed_statements >= 0),
 by_source_json TEXT CHECK (by_source_json IS NULL OR json_valid(by_source_json)),
 written_at TEXT NOT NULL CHECK (length(written_at) = 24)
) STRICT`),
 catalog_enrichment_episode_report:episodeNorm(`CREATE TABLE catalog_enrichment_episode_report (
 id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80 AND id NOT GLOB '*[^a-z0-9_-]*'),
 lower_gen INTEGER NOT NULL CHECK (lower_gen >= 1),
 closed_through INTEGER CHECK (closed_through IS NULL OR closed_through >= lower_gen),
 kind TEXT NOT NULL CHECK (kind IN ('transition', 'final')),
 transition TEXT CHECK (
  (kind = 'transition' AND transition IN ('sql_warning', 'enrichment_error'))
  OR (kind = 'final' AND transition IS NULL)
 ),
 pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2),
 occurred_at TEXT NOT NULL CHECK (length(occurred_at) = 24),
 counts_json TEXT NOT NULL CHECK (json_valid(counts_json))
) STRICT`),
 catalog_enrichment_attempt_gen:episodeNorm(`CREATE TRIGGER catalog_enrichment_attempt_gen BEFORE UPDATE OF attempt_gen ON projection_run FOR EACH ROW WHEN NEW.projection = 'catalog_enrichment' AND NOT ( NEW.attempt_gen IS OLD.attempt_gen OR (OLD.attempt_gen IS NULL AND NEW.attempt_gen = 1 AND NEW.lease_id IS NOT NULL AND OLD.lease_id IS NULL) OR (OLD.attempt_gen IS NOT NULL AND NEW.attempt_gen = OLD.attempt_gen + 1 AND NEW.lease_id IS NOT NULL AND (OLD.lease_id IS NULL OR OLD.lease_id <> NEW.lease_id)) ) BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_attempt_gen'); END`),
 catalog_enrichment_baseline_once:episodeNorm(`CREATE TRIGGER catalog_enrichment_baseline_once BEFORE UPDATE OF reporting_baseline_gen ON projection_run FOR EACH ROW WHEN NEW.projection = 'catalog_enrichment' AND OLD.reporting_baseline_gen IS NOT NULL AND NEW.reporting_baseline_gen IS NOT OLD.reporting_baseline_gen BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_baseline_frozen'); END`),
 catalog_enrichment_last_closed_forward:episodeNorm(`CREATE TRIGGER catalog_enrichment_last_closed_forward BEFORE UPDATE OF last_closed_gen ON projection_run FOR EACH ROW WHEN NEW.projection = 'catalog_enrichment' AND NOT ( NEW.last_closed_gen IS OLD.last_closed_gen OR (OLD.last_closed_gen IS NULL AND NEW.last_closed_gen IS NOT NULL) OR (OLD.last_closed_gen IS NOT NULL AND NEW.last_closed_gen > OLD.last_closed_gen) ) BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_last_closed'); END`),
 catalog_enrichment_boundary_forward:episodeNorm(`CREATE TRIGGER catalog_enrichment_boundary_forward BEFORE UPDATE OF boundary_through ON projection_run FOR EACH ROW WHEN NEW.projection = 'catalog_enrichment_run' AND NOT ( NEW.boundary_through IS OLD.boundary_through OR (OLD.boundary_through IS NULL AND NEW.boundary_through IS NOT NULL) OR (OLD.boundary_through IS NOT NULL AND NEW.boundary_through > OLD.boundary_through) ) BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_boundary'); END`),
 catalog_enrichment_episode_note_write_once:episodeNorm(`CREATE TRIGGER catalog_enrichment_episode_note_write_once BEFORE INSERT ON catalog_enrichment_episode_note FOR EACH ROW BEGIN SELECT RAISE(IGNORE) WHERE (SELECT reporting_baseline_gen FROM projection_run WHERE projection = 'catalog_enrichment') IS NULL OR NEW.attempt_gen <= COALESCE((SELECT last_closed_gen FROM projection_run WHERE projection = 'catalog_enrichment'), 0) OR EXISTS (SELECT 1 FROM catalog_enrichment_episode_note WHERE attempt_gen = NEW.attempt_gen); END`),
 catalog_enrichment_episode_note_no_update:episodeNorm(`CREATE TRIGGER catalog_enrichment_episode_note_no_update BEFORE UPDATE ON catalog_enrichment_episode_note FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_episode_note_immutable'); END`),
 catalog_enrichment_episode_note_no_delete:episodeNorm(`CREATE TRIGGER catalog_enrichment_episode_note_no_delete BEFORE DELETE ON catalog_enrichment_episode_note FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_episode_note_no_delete'); END`),
 catalog_enrichment_episode_report_no_update:episodeNorm(`CREATE TRIGGER catalog_enrichment_episode_report_no_update BEFORE UPDATE ON catalog_enrichment_episode_report FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_episode_report_immutable'); END`),
 catalog_enrichment_episode_report_no_delete:episodeNorm(`CREATE TRIGGER catalog_enrichment_episode_report_no_delete BEFORE DELETE ON catalog_enrichment_episode_report FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_episode_report_no_delete'); END`),
 catalog_enrichment_tick_emission_frozen:episodeNorm(`CREATE TRIGGER catalog_enrichment_tick_emission_frozen BEFORE UPDATE OF emission ON catalog_enrichment_tick FOR EACH ROW WHEN NEW.emission IS NOT OLD.emission BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_tick_emission'); END`),
});
const LEASE_TAIL=', attempt_gen INTEGER CHECK (attempt_gen IS NULL OR attempt_gen >= 1), reporting_baseline_gen INTEGER CHECK (reporting_baseline_gen IS NULL OR reporting_baseline_gen >= 0), last_closed_gen INTEGER CHECK (last_closed_gen IS NULL OR last_closed_gen >= 0), boundary_through INTEGER CHECK (boundary_through IS NULL OR boundary_through >= 1)) STRICT';
const EMISSION_TAIL=", emission TEXT CHECK (emission IS NULL OR emission = 'member')) STRICT";
const LEASE_COLUMNS=['attempt_gen','reporting_baseline_gen','last_closed_gen','boundary_through'];
const objectSelects=EPISODE_OBJECTS.map(name=>
 "(SELECT sql FROM sqlite_master WHERE name='"+name+"') AS "+name+"_sql,"
 +"(SELECT type FROM sqlite_master WHERE name='"+name+"') AS "+name+"_type").join(',');
const columnSelects=LEASE_COLUMNS.map(name=>
 "(SELECT type FROM pragma_table_info('projection_run') WHERE name='"+name+"') AS "+name+"_type,"
 +"(SELECT \"notnull\" FROM pragma_table_info('projection_run') WHERE name='"+name+"') AS "+name+"_notnull,"
 +"(SELECT dflt_value FROM pragma_table_info('projection_run') WHERE name='"+name+"') AS "+name+"_default").join(',');
const EPISODE_PROBE_SQL="SELECT (SELECT version FROM schema_contract WHERE id=1) AS version,"
 +"(SELECT typeof(version) FROM schema_contract WHERE id=1) AS version_type,"
 +"(SELECT COUNT(*) FROM schema_contract) AS contract_rows,"
 +"(SELECT COUNT(*) FROM sqlite_master WHERE name IN ("+EPISODE_OBJECTS.map(name=>"'"+name+"'").join(',')+")) AS reserved,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='projection_run') AS lease_sql,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='catalog_enrichment_tick') AS tick_sql,"
 +"(SELECT type FROM pragma_table_info('catalog_enrichment_tick') WHERE name='emission') AS emission_type,"
 +"(SELECT \"notnull\" FROM pragma_table_info('catalog_enrichment_tick') WHERE name='emission') AS emission_notnull,"
 +"(SELECT dflt_value FROM pragma_table_info('catalog_enrichment_tick') WHERE name='emission') AS emission_default,"
 +objectSelects+","+columnSelects;

function columnState(row,name){
 const type=row[name+'_type'],notNull=row[name+'_notnull'],dflt=row[name+'_default'];
 if((type==null||type===undefined)&&(notNull==null||notNull===undefined)&&(dflt==null||dflt===undefined))return 'missing';
 const bare=dflt==null||dflt===undefined;
 return type==='INTEGER'&&Number(notNull)===0&&bare?'ok':'wrong';
}
function emissionState(row){
 if((row.emission_type==null||row.emission_type===undefined)&&(row.emission_notnull==null||row.emission_notnull===undefined)&&(row.emission_default==null||row.emission_default===undefined))return 'missing';
 const bare=row.emission_default==null||row.emission_default===undefined;
 return row.emission_type==='TEXT'&&Number(row.emission_notnull)===0&&bare?'ok':'wrong';
}
export function episodeSchemaVerdict(row){
 if(!row||typeof row!=='object')return 'invalid';
 if(Number(row.contract_rows)!==1||row.version_type!=='integer'||row.version===null||!Number.isInteger(Number(row.version)))return 'invalid';
 if(!Number.isInteger(Number(row.reserved)))return 'invalid';
 const version=Number(row.version),reserved=Number(row.reserved);
 const leaseBare=LEASE_COLUMNS.every(name=>columnState(row,name)==='missing')&&emissionState(row)==='missing'&&!String(row.lease_sql||'').includes('attempt_gen');
 if(version<EPISODE_SCHEMA_VERSION)return reserved===0&&leaseBare?'absent':'invalid';
 if(reserved!==EPISODE_OBJECTS.length)return 'invalid';
 if(LEASE_COLUMNS.some(name=>columnState(row,name)!=='ok')||emissionState(row)!=='ok')return 'invalid';
 if(!episodeNorm(row.lease_sql).endsWith(episodeNorm(LEASE_TAIL))||!episodeNorm(row.tick_sql).endsWith(episodeNorm(EMISSION_TAIL)))return 'invalid';
 for(const name of EPISODE_OBJECTS){
  const type=name==='catalog_enrichment_episode_note'||name==='catalog_enrichment_episode_report'?'table':'trigger';
  if(row[name+'_type']!==type||episodeNorm(row[name+'_sql'])!==EPISODE_SQL[name])return 'invalid';
 }
 return 'ready';
}
function gateActive(lease){
 const baseline=lease?.reporting_baseline_gen,closed=lease?.last_closed_gen;
 return Number.isInteger(baseline)&&Number.isInteger(closed)&&closed>=baseline;
}
// Never throws. An unreadable binding is a diagnostic, and the gate stays off, so enrichment is not blocked.
export async function readEpisodeSchema(env){
 try{
  const row=await env.DB.prepare(EPISODE_PROBE_SQL).first();
  const verdict=episodeSchemaVerdict(row);
  if(verdict!=='ready')return {verdict,gateActive:false};
  const lease=await env.DB.prepare("SELECT reporting_baseline_gen,last_closed_gen FROM projection_run WHERE projection='catalog_enrichment'").first();
  return {verdict:'ready',gateActive:gateActive(lease)};
 }catch{
  return {verdict:'unreadable',gateActive:false};
 }
}
export function episodeLower(lastClosed){return lastClosed+1;}
export function episodeId(lower){return 'ceep-'+lower;}
export function episodeFinalId(lower){return 'ceep-'+lower+'-final';}
export function episodeTransitionId(lower,transition){return 'ceep-'+lower+'-'+transition+'-1';}
// A lost acquire reply does not invent a generation. The next close treats the moved generation as a missing note.
export function episodeObservedGeneration(returned){
 return Number.isInteger(returned)?returned:null;
}
// Takes a free lease and returns the new generation. A reused lease id matches no row. The gate must already be set.
export const EPISODE_ACQUIRE_SQL="UPDATE projection_run SET lease_id=?, lease_until=?, started_at=?, attempt_gen=COALESCE(attempt_gen,0)+1 WHERE projection='catalog_enrichment' AND reporting_baseline_gen IS NOT NULL AND last_closed_gen IS NOT NULL AND (lease_id IS NULL OR lease_until<=?) RETURNING attempt_gen";
// The close and the owed final are one batch. A zero-row update inserts nothing.
export const EPISODE_SEAL_UPDATE="UPDATE projection_run SET last_closed_gen=? WHERE projection='catalog_enrichment' AND reporting_baseline_gen IS NOT NULL AND last_closed_gen=? AND ?>=last_closed_gen+1";
export const EPISODE_SEAL_INSERT="INSERT INTO catalog_enrichment_episode_report (id, lower_gen, closed_through, kind, transition, pub_mode, occurred_at, counts_json) SELECT ?, ?, ?, 'final', NULL, ?, ?, ? WHERE changes()=1";
export const EPISODE_NOTE_INSERT="INSERT INTO catalog_enrichment_episode_note (attempt_gen, partial, units, film_steps, errors, failed_statements, by_source_json, written_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
