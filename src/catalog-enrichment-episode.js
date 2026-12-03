// AIR-735 / ADR 0233. The carriers of a Catalog Enrichment episode (the schema probe, the id helpers, the acquire/seal/note statements) and, from AIR-737, the PRODUCER: the gate-aware acquire, the best-effort note, the owed
// transition, the boundary witness, the close and the delivery of the report rows. The Worker bundle concatenates this file (no imports); the store, drain and workflow call it as globals behind `typeof` guards, exactly as they
// call the publication functions, so a bundle or a test without it keeps the legacy per-tick path. Nothing here sets `reporting_baseline_gen`: the gate stays off until the owner's separate activation.
// A proven absence (version below 61, the repair outcome present, and none of the new objects) is the legacy path. A partial or unreadable schema is a
// diagnostic and is not an active gate. The gate is active only when the schema is complete and the lease row holds both
// reporting_baseline_gen and last_closed_gen. This file never sets those columns and never joins an effect batch.
const episodeNorm=sql=>String(sql??'').replace(/\s+/g,' ').trim();
export const EPISODE_SCHEMA_VERSION=61;
export const EPISODE_OBJECTS=Object.freeze([
 'catalog_enrichment_episode_note','catalog_enrichment_episode_report',
 'catalog_enrichment_attempt_gen','catalog_enrichment_baseline_once','catalog_enrichment_last_closed_forward','catalog_enrichment_boundary_forward','catalog_enrichment_boundary_revision_forward',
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
 closed_through INTEGER,
 kind TEXT NOT NULL CHECK (kind IN ('transition', 'final')),
 transition TEXT,
 pub_mode INTEGER CHECK (pub_mode IS NULL OR pub_mode = 2),
 occurred_at TEXT NOT NULL CHECK (length(occurred_at) = 24),
 counts_json TEXT NOT NULL CHECK (json_valid(counts_json)),
 CHECK (CASE
  WHEN kind = 'final' AND transition IS NULL AND closed_through IS NOT NULL AND closed_through >= lower_gen AND id = 'ceep-' || lower_gen || '-final' THEN 1
  WHEN kind = 'transition' AND closed_through IS NULL AND transition = 'sql_warning' AND id = 'ceep-' || lower_gen || '-sql_warning-1' THEN 1
  WHEN kind = 'transition' AND closed_through IS NULL AND transition = 'enrichment_error' AND id = 'ceep-' || lower_gen || '-enrichment_error-1' THEN 1
  ELSE 0
 END)
) STRICT`),
 catalog_enrichment_attempt_gen:episodeNorm(`CREATE TRIGGER catalog_enrichment_attempt_gen BEFORE UPDATE OF attempt_gen ON projection_run FOR EACH ROW WHEN NEW.projection = 'catalog_enrichment' AND NOT ( NEW.attempt_gen IS OLD.attempt_gen OR ( NEW.lease_id IS NOT NULL AND NEW.started_at IS NOT NULL AND (OLD.lease_id IS NULL OR (OLD.lease_until IS NOT NULL AND OLD.lease_until <= NEW.started_at)) AND ( (OLD.attempt_gen IS NULL AND NEW.attempt_gen = 1) OR (OLD.attempt_gen IS NOT NULL AND NEW.attempt_gen = OLD.attempt_gen + 1) ) ) ) BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_attempt_gen'); END`),
 catalog_enrichment_baseline_once:episodeNorm(`CREATE TRIGGER catalog_enrichment_baseline_once BEFORE UPDATE OF reporting_baseline_gen ON projection_run FOR EACH ROW WHEN NEW.projection = 'catalog_enrichment' AND OLD.reporting_baseline_gen IS NOT NULL AND NEW.reporting_baseline_gen IS NOT OLD.reporting_baseline_gen BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_baseline_frozen'); END`),
 catalog_enrichment_last_closed_forward:episodeNorm(`CREATE TRIGGER catalog_enrichment_last_closed_forward BEFORE UPDATE OF last_closed_gen ON projection_run FOR EACH ROW WHEN NEW.projection = 'catalog_enrichment' AND NOT ( NEW.last_closed_gen IS OLD.last_closed_gen OR ( NEW.last_closed_gen IS NOT NULL AND NEW.last_closed_gen <= COALESCE(NEW.attempt_gen, 0) AND ( (OLD.last_closed_gen IS NULL AND NEW.last_closed_gen IS NOT NULL) OR (OLD.last_closed_gen IS NOT NULL AND NEW.last_closed_gen > OLD.last_closed_gen) ) ) ) BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_last_closed'); END`),
 catalog_enrichment_boundary_forward:episodeNorm(`CREATE TRIGGER catalog_enrichment_boundary_forward BEFORE UPDATE OF boundary_through ON projection_run FOR EACH ROW WHEN NEW.projection = 'catalog_enrichment_run' AND NOT ( NEW.boundary_through IS OLD.boundary_through OR (OLD.boundary_through IS NULL AND NEW.boundary_through IS NOT NULL) OR (OLD.boundary_through IS NOT NULL AND NEW.boundary_through > OLD.boundary_through) ) BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_boundary'); END`),
 catalog_enrichment_boundary_revision_forward:episodeNorm(`CREATE TRIGGER catalog_enrichment_boundary_revision_forward BEFORE UPDATE OF boundary_revision ON projection_run FOR EACH ROW WHEN NEW.projection = 'catalog_enrichment_run' AND NOT ( NEW.boundary_revision IS OLD.boundary_revision OR (OLD.boundary_revision IS NULL AND NEW.boundary_revision IS NOT NULL) OR (OLD.boundary_revision IS NOT NULL AND NEW.boundary_revision > OLD.boundary_revision) ) BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_boundary_revision'); END`),
 catalog_enrichment_episode_note_write_once:episodeNorm(`CREATE TRIGGER catalog_enrichment_episode_note_write_once BEFORE INSERT ON catalog_enrichment_episode_note FOR EACH ROW BEGIN SELECT RAISE(IGNORE) WHERE (SELECT reporting_baseline_gen FROM projection_run WHERE projection = 'catalog_enrichment') IS NULL OR NEW.attempt_gen > COALESCE((SELECT attempt_gen FROM projection_run WHERE projection = 'catalog_enrichment'), 0) OR NEW.attempt_gen <= COALESCE((SELECT last_closed_gen FROM projection_run WHERE projection = 'catalog_enrichment'), 0) OR EXISTS (SELECT 1 FROM catalog_enrichment_episode_note WHERE attempt_gen = NEW.attempt_gen); END`),
 catalog_enrichment_episode_note_no_update:episodeNorm(`CREATE TRIGGER catalog_enrichment_episode_note_no_update BEFORE UPDATE ON catalog_enrichment_episode_note FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_episode_note_immutable'); END`),
 catalog_enrichment_episode_note_no_delete:episodeNorm(`CREATE TRIGGER catalog_enrichment_episode_note_no_delete BEFORE DELETE ON catalog_enrichment_episode_note FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_episode_note_no_delete'); END`),
 catalog_enrichment_episode_report_no_update:episodeNorm(`CREATE TRIGGER catalog_enrichment_episode_report_no_update BEFORE UPDATE ON catalog_enrichment_episode_report FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_episode_report_immutable'); END`),
 catalog_enrichment_episode_report_no_delete:episodeNorm(`CREATE TRIGGER catalog_enrichment_episode_report_no_delete BEFORE DELETE ON catalog_enrichment_episode_report FOR EACH ROW BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_episode_report_no_delete'); END`),
 catalog_enrichment_tick_emission_frozen:episodeNorm(`CREATE TRIGGER catalog_enrichment_tick_emission_frozen BEFORE UPDATE OF emission ON catalog_enrichment_tick FOR EACH ROW WHEN NEW.emission IS NOT OLD.emission BEGIN SELECT RAISE(ABORT, 'catalog_enrichment_tick_emission'); END`),
});
const LEASE_TAIL=', attempt_gen INTEGER CHECK (attempt_gen IS NULL OR attempt_gen >= 1), reporting_baseline_gen INTEGER CHECK (reporting_baseline_gen IS NULL OR reporting_baseline_gen >= 0), last_closed_gen INTEGER CHECK (last_closed_gen IS NULL OR last_closed_gen >= 0), boundary_through INTEGER CHECK (boundary_through IS NULL OR boundary_through >= 1), boundary_revision INTEGER CHECK (boundary_revision IS NULL OR boundary_revision >= 1)) STRICT';
const EMISSION_TAIL=", emission TEXT CHECK (emission IS NULL OR emission = 'member')) STRICT";
const LEASE_COLUMNS=['attempt_gen','reporting_baseline_gen','last_closed_gen','boundary_through','boundary_revision'];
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
 +"(SELECT type FROM sqlite_master WHERE type='table' AND name='event_publication') AS publication_kind,"
 +"(SELECT type FROM sqlite_master WHERE type='table' AND name='watchlist_discovery_wake') AS wake_kind,"
 +"(SELECT type FROM sqlite_master WHERE type='table' AND name='watchlist_discovery_ack') AS ack_kind,"
 +"(SELECT type FROM sqlite_master WHERE type='table' AND name='watchlist_discovery_watermark') AS watermark_kind,"
 +"(SELECT sql FROM sqlite_master WHERE type='table' AND name='canonical_producer_outcome') AS outcome_sql,"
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
 const predecessors=typeof row.lease_sql==='string'&&row.lease_sql.includes('CREATE TABLE projection_run')&&typeof row.tick_sql==='string'&&row.tick_sql.includes('catalog_enrichment_tick')&&row.publication_kind==='table'&&row.wake_kind==='table'&&row.ack_kind==='table'&&row.watermark_kind==='table'&&typeof row.outcome_sql==='string'&&row.outcome_sql.includes('n_recovered_sources');
 const leaseBare=LEASE_COLUMNS.every(name=>columnState(row,name)==='missing')&&emissionState(row)==='missing'&&!String(row.lease_sql||'').includes('attempt_gen');
 if(version<EPISODE_SCHEMA_VERSION)return reserved===0&&leaseBare&&predecessors?'absent':'invalid';
 if(reserved!==EPISODE_OBJECTS.length)return 'invalid';
 if(LEASE_COLUMNS.some(name=>columnState(row,name)!=='ok')||emissionState(row)!=='ok')return 'invalid';
 if(!episodeNorm(row.lease_sql).endsWith(episodeNorm(LEASE_TAIL))||!episodeNorm(row.tick_sql).endsWith(episodeNorm(EMISSION_TAIL)))return 'invalid';
 for(const name of EPISODE_OBJECTS){
  const type=name==='catalog_enrichment_episode_note'||name==='catalog_enrichment_episode_report'?'table':'trigger';
  if(row[name+'_type']!==type||episodeNorm(row[name+'_sql'])!==EPISODE_SQL[name])return 'invalid';
 }
 return 'ready';
}
// A zero baseline with no generation yet is the initial gate. A close ahead of the generations actually taken is not an active gate.
export function episodeGateActive(lease){
 const baseline=lease?.reporting_baseline_gen,closed=lease?.last_closed_gen,attempt=lease?.attempt_gen;
 if(!Number.isInteger(baseline)||baseline<0||!Number.isInteger(closed)||closed<baseline)return false;
 if(attempt==null)return closed===0;
 return Number.isInteger(attempt)&&attempt>=closed;
}
// Never throws. An unreadable binding is a diagnostic, and the gate stays off, so enrichment is not blocked.
export async function readEpisodeSchema(env){
 try{
  const row=await env.DB.prepare(EPISODE_PROBE_SQL).first();
  const verdict=episodeSchemaVerdict(row);
  if(verdict!=='ready')return {verdict,gateActive:false};
  const lease=await env.DB.prepare("SELECT attempt_gen,reporting_baseline_gen,last_closed_gen FROM projection_run WHERE projection='catalog_enrichment'").first();
  return {verdict:'ready',gateActive:episodeGateActive(lease)};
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
// Takes a free or expired lease. The following read is what a D1 batch returns: changes() is 1 only when this statement allocated the generation.
export const EPISODE_ACQUIRE_SQL="UPDATE projection_run SET lease_id=?, lease_until=?, started_at=?, attempt_gen=COALESCE(attempt_gen,0)+1 WHERE projection='catalog_enrichment' AND reporting_baseline_gen IS NOT NULL AND last_closed_gen IS NOT NULL AND (lease_id IS NULL OR lease_until<=?)";
export const EPISODE_ACQUIRE_READ="SELECT changes() AS changed, attempt_gen FROM projection_run WHERE projection='catalog_enrichment'";
export function episodeAcquireBatch(leaseId,until,now){
 return [[EPISODE_ACQUIRE_SQL,[leaseId,until,now,now]],[EPISODE_ACQUIRE_READ,[]]];
}
// Quiescence closes only to the stored cutoff of the expected revision, and only through a generation already taken.
export const EPISODE_SEAL_QUIESCENCE="UPDATE projection_run SET last_closed_gen=(SELECT boundary_through FROM projection_run WHERE projection='catalog_enrichment_run' AND boundary_through=? AND boundary_revision=?) WHERE projection='catalog_enrichment' AND reporting_baseline_gen IS NOT NULL AND last_closed_gen=? AND (SELECT boundary_through FROM projection_run WHERE projection='catalog_enrichment_run' AND boundary_through=? AND boundary_revision=?) BETWEEN last_closed_gen+1 AND COALESCE(attempt_gen,0)";
// A stopped control closes through the generations taken, and only while no lease is live. It does not read the cutoff.
export const EPISODE_SEAL_STOPPED="UPDATE projection_run SET last_closed_gen=attempt_gen WHERE projection='catalog_enrichment' AND reporting_baseline_gen IS NOT NULL AND last_closed_gen=? AND attempt_gen=? AND attempt_gen>=last_closed_gen+1 AND (lease_id IS NULL OR lease_until<=?) AND EXISTS (SELECT 1 FROM catalog_enrichment_control WHERE id=1 AND state IN ('paused','inactive'))";
// The final names the interval this batch just sealed. A zero-row update inserts nothing.
export const EPISODE_SEAL_INSERT="INSERT INTO catalog_enrichment_episode_report (id, lower_gen, closed_through, kind, transition, pub_mode, occurred_at, counts_json) SELECT 'ceep-'||(?+1)||'-final', ?+1, ?, 'final', NULL, ?, ?, ? WHERE changes()=1 AND (SELECT last_closed_gen FROM projection_run WHERE projection='catalog_enrichment')=?";
export function episodeQuiescenceBatch({previousClosed,cutoff,revision,pubMode,at,countsJson}){
 return [[EPISODE_SEAL_QUIESCENCE,[cutoff,revision,previousClosed,cutoff,revision]],[EPISODE_SEAL_INSERT,[previousClosed,previousClosed,cutoff,pubMode,at,countsJson,cutoff]]];
}
export function episodeStoppedBatch({previousClosed,closedThrough,now,pubMode,at,countsJson}){
 return [[EPISODE_SEAL_STOPPED,[previousClosed,closedThrough,now]],[EPISODE_SEAL_INSERT,[previousClosed,previousClosed,closedThrough,pubMode,at,countsJson,closedThrough]]];
}
export const EPISODE_NOTE_INSERT="INSERT INTO catalog_enrichment_episode_note (attempt_gen, partial, units, film_steps, errors, failed_statements, by_source_json, written_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";

// ---- AIR-737: the producer ----
// Every function takes the env (`env.DB`, `env.BUCKET`), never throws into the drain unless stated, and writes only the episode tables, the two lease/run columns the schema reserves and the Events payload of a report row.
const epWhole=value=>{const n=Number(value);return value!==null&&value!==undefined&&Number.isInteger(n)&&n>=0?n:null;};
const epSources=['letterboxd','tmdb','wikidata'];
const epInstant=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value);
export const EPISODE_STATE_SQL="SELECT (SELECT reporting_baseline_gen FROM projection_run WHERE projection='catalog_enrichment') AS baseline,(SELECT last_closed_gen FROM projection_run WHERE projection='catalog_enrichment') AS last_closed,(SELECT attempt_gen FROM projection_run WHERE projection='catalog_enrichment') AS attempt_gen,(SELECT boundary_through FROM projection_run WHERE projection='catalog_enrichment_run') AS boundary_through,(SELECT boundary_revision FROM projection_run WHERE projection='catalog_enrichment_run') AS boundary_revision";
// The schema verdict alone, one read-only probe. `ready` means the report/note/emission objects exist: a `member` tick is then never a user event, with the gate on or off.
export async function readEpisodeVerdict(env){
 try{return episodeSchemaVerdict(await env.DB.prepare(EPISODE_PROBE_SQL).first());}catch{return 'unreadable';}
}
// The gate-aware acquire. -> {acquired:true, leaseId, until, gen} (gen is the generation this statement allocated, or null: a read-back that only finds our reused lease id is the same incarnation, and a lost reply is not guessed)
// or {acquired:false}. It throws only when the read-back itself fails, as `acquireLease` does.
export async function acquireEpisodeLease(env,{leaseId,now,ttlMs=300000}){
 const until=new Date(Date.parse(now)+ttlMs).toISOString();
 let gen=null;
 try{
  const out=await env.DB.batch(episodeAcquireBatch(leaseId,until,now).map(([sql,params])=>env.DB.prepare(sql).bind(...params)));
  const read=out?.[1]?.results?.[0];
  if(Number(read?.changed)===1)gen=episodeObservedGeneration(Number(read.attempt_gen));
 }catch{gen=null;}
 const row=await env.DB.prepare("SELECT lease_id,lease_until FROM projection_run WHERE projection='catalog_enrichment'").first();
 return row?.lease_id===leaseId?{acquired:true,leaseId,until:row.lease_until,gen}:{acquired:false,gen:null};
}
// The owed transition of one class: one immutable row per class and episode, frozen from the FIRST note of the open interval that observed a positive counter of that class. A later note, a second call and a reconcile
// insert nothing more. Derived from the stored note, so a process that stopped after the note finds the same row on the next call.
function episodeTransitionSql(klass){
 const column=klass==='sql_warning'?'failed_statements':'errors';
 return "INSERT INTO catalog_enrichment_episode_report (id, lower_gen, closed_through, kind, transition, pub_mode, occurred_at, counts_json) SELECT 'ceep-'||(p.lc+1)||'-"+klass+"-1', p.lc+1, NULL, 'transition', '"+klass+"', ?, ?, json_object('observation',json_object('failedStatements',n.failed_statements,'errors',n.errors,'partial',n.partial)) FROM (SELECT last_closed_gen AS lc FROM projection_run WHERE projection='catalog_enrichment') p JOIN catalog_enrichment_episode_note n ON n.attempt_gen=(SELECT MIN(attempt_gen) FROM catalog_enrichment_episode_note WHERE attempt_gen>p.lc AND "+column+">0) WHERE p.lc IS NOT NULL ON CONFLICT(id) DO NOTHING";
}
export const EPISODE_TRANSITION_CLASSES=Object.freeze(['sql_warning','enrichment_error']);
export function owedTransitionStatements({pubMode,now}){
 return EPISODE_TRANSITION_CLASSES.map(klass=>[episodeTransitionSql(klass),[pubMode===2?2:null,now]]);
}
// The note of the attempt that observed `gen`, then the owed transitions, in ONE batch that is never part of an effect batch. A partial note keeps only what it knows for certain (the two failure counters).
// counts: the drain's counters. partial: the attempt cannot claim that the counters include every effect it committed. -> true when the batch committed.
export async function writeEpisodeNote(env,{gen,counts,partial,now,pubMode}){
 if(!Number.isInteger(gen)||gen<1||!epInstant(now))return false;
 const c=counts||{};
 const units=partial?null:epWhole(c.units),steps=partial?null:epWhole(c.films),errors=epWhole(c.errors),failed=epWhole(c.failedStatements);
 const complete=!partial&&units!==null&&steps!==null&&errors!==null&&failed!==null;
 const bySource=complete&&c.bySource&&typeof c.bySource==='object'?JSON.stringify(c.bySource):null;
 const statements=[[EPISODE_NOTE_INSERT,[gen,complete?0:1,complete?units:null,complete?steps:null,errors,failed,bySource,now]],...owedTransitionStatements({pubMode,now})];
 try{await env.DB.batch(statements.map(([sql,params])=>env.DB.prepare(sql).bind(...params)));return true;}catch{return false;}
}
// The reconcile path of the same rule: a note was stored and the process stopped before the transition insert.
export async function insertOwedTransitions(env,{pubMode,now}){
 try{await env.DB.batch(owedTransitionStatements({pubMode,now}).map(([sql,params])=>env.DB.prepare(sql).bind(...params)));return true;}catch{return false;}
}
export async function readEpisodeState(env){
 try{
  const row=await env.DB.prepare(EPISODE_STATE_SQL).first();
  if(!row||!Number.isInteger(row.baseline)||!Number.isInteger(row.last_closed))return null;
  return {baseline:row.baseline,lastClosed:row.last_closed,attemptGen:Number.isInteger(row.attempt_gen)?row.attempt_gen:0,boundaryThrough:Number.isInteger(row.boundary_through)?row.boundary_through:null,boundaryRevision:Number.isInteger(row.boundary_revision)?row.boundary_revision:null};
 }catch{return null;}
}
// The confirmed witness, stored only after the workflow's recheck found nothing runnable. It is the generation THIS instance's last drain observed, so a lease taken by another instance after our release is not folded in. It moves
// forward only, and only above the last close. -> {through, revision} or null (an unstored witness leaves the generations in the open interval: they coalesce into a later one).
export async function storeEpisodeBoundary(env,{gen}){
 if(!Number.isInteger(gen)||gen<1)return null;
 try{
  await env.DB.prepare("UPDATE projection_run SET boundary_revision=COALESCE(boundary_revision,0)+1, boundary_through=? WHERE projection='catalog_enrichment_run' AND (boundary_through IS NULL OR boundary_through<=?) AND ?>COALESCE((SELECT last_closed_gen FROM projection_run WHERE projection='catalog_enrichment'),2147483647) AND ?<=COALESCE((SELECT attempt_gen FROM projection_run WHERE projection='catalog_enrichment'),0)").bind(gen,gen,gen,gen).run();
  const state=await readEpisodeState(env);
  return state&&state.boundaryThrough===gen?{through:state.boundaryThrough,revision:state.boundaryRevision}:null;
 }catch{return null;}
}
// The totals of an interval from its notes. Known only when EVERY generation of [lower, through] has a complete note; otherwise every total is null (unknown is not zero) and the positive observations of the notes that exist are kept
// as a lower bound. -> {complete, empty, counts}
export function episodeTotals(notes,lower,through){
 const wanted=through-lower+1,seen=new Map();
 for(const note of notes||[])if(Number.isInteger(Number(note.attempt_gen))&&note.attempt_gen>=lower&&note.attempt_gen<=through)seen.set(Number(note.attempt_gen),note);
 const list=[...seen.values()];
 const complete=wanted>=1&&list.length===wanted&&list.every(note=>Number(note.partial)===0&&['units','film_steps','errors','failed_statements'].every(key=>epWhole(note[key])!==null));
 const sum=key=>list.reduce((total,note)=>total+(epWhole(note[key])||0),0);
 if(complete){
  const bySource={};
  for(const note of list){
   let parsed=null;try{parsed=note.by_source_json?JSON.parse(note.by_source_json):null;}catch{parsed=null;}
   for(const source of epSources){const entry=parsed?.[source];if(entry&&typeof entry==='object'){const into=(bySource[source]||={requests:0,transport:0,failed:0,cooldownSkips:0});for(const key of Object.keys(into))into[key]+=epWhole(entry[key])||0;}}
  }
  const counts={units:sum('units'),filmSteps:sum('film_steps'),errors:sum('errors'),failedStatements:sum('failed_statements'),bySource};
  return {complete:true,empty:counts.units===0&&counts.filmSteps===0&&counts.errors===0&&counts.failedStatements===0,counts};
 }
 const observation={errors:sum('errors'),failedStatements:sum('failed_statements')};
 return {complete:false,empty:false,counts:{units:null,filmSteps:null,errors:null,failedStatements:null,bySource:null,...(observation.errors>0||observation.failedStatements>0?{observation}:{})}};
}
async function episodeNotes(env,lower,through){
 const out=await env.DB.prepare('SELECT attempt_gen,partial,units,film_steps,errors,failed_statements,by_source_json FROM catalog_enrichment_episode_note WHERE attempt_gen BETWEEN ? AND ? ORDER BY attempt_gen').bind(lower,through).all();
 return out?.results||[];
}
// Closes the open interval, best effort. kind 'quiescence' needs the stored witness of the expected revision; 'stopped' needs a paused or inactive control and no live lease. The interval's reports are inserted in the same batch
// as the move of `last_closed_gen`; an EMPTY interval moves it and inserts nothing; a zero-length one (no generation above the last close) does nothing. A lost reply is settled by reading the row.
// -> {closed, through, empty?, reason?}. Never throws.
export async function closeEpisode(env,{kind,now,pubMode}){
 try{
  const state=await readEpisodeState(env);
  if(!state)return {closed:false,reason:'gate_off'};
  const lower=state.lastClosed+1;
  const through=kind==='stopped'?state.attemptGen:state.boundaryThrough;
  if(through===null||through<lower||through>state.attemptGen)return {closed:false,reason:'zero_length'};
  if(kind==='quiescence'&&state.boundaryRevision===null)return {closed:false,reason:'no_witness'};
  const totals=episodeTotals(await episodeNotes(env,lower,through),lower,through);
  const countsJson=JSON.stringify({...totals.counts,boundary:kind==='stopped'?'stopped':'quiescence',generations:{from:lower,through}});
  const mode=pubMode===2?2:null;
  let batch;
  if(kind==='stopped')batch=totals.empty?[[EPISODE_SEAL_STOPPED,[state.lastClosed,through,now]]]:episodeStoppedBatch({previousClosed:state.lastClosed,closedThrough:through,now,pubMode:mode,at:now,countsJson});
  else batch=totals.empty?[[EPISODE_SEAL_QUIESCENCE,[through,state.boundaryRevision,state.lastClosed,through,state.boundaryRevision]]]:episodeQuiescenceBatch({previousClosed:state.lastClosed,cutoff:through,revision:state.boundaryRevision,pubMode:mode,at:now,countsJson});
  try{await env.DB.batch(batch.map(([sql,params])=>env.DB.prepare(sql).bind(...params)));}catch{/* settled by the read below */}
  const after=await readEpisodeState(env);
  return after&&after.lastClosed>=through?{closed:true,through,empty:totals.empty,complete:totals.complete}:{closed:false,reason:'not_closed'};
 }catch{return {closed:false,reason:'error'};}
}
// PURE. The Events payload of one report row, or null when the row is not a valid report. `at` is the occurrence time frozen on the row; a partial or missing total is null and a positive observation is named as one.
export function episodeReportEvent(row){
 if(!row||typeof row.id!=='string'||!['transition','final'].includes(row.kind)||!epInstant(row.occurred_at))return null;
 let stored=null;try{stored=JSON.parse(row.counts_json);}catch{stored=null;}
 if(!stored||typeof stored!=='object')return null;
 const base={id:row.id,type:'catalog_enrichment',at:row.occurred_at,report:row.kind,...(Number(row.pub_mode)===2?{pub:2}:{})};
 if(row.kind==='transition'){
  if(!EPISODE_TRANSITION_CLASSES.includes(row.transition))return null;
  const o=stored.observation&&typeof stored.observation==='object'?stored.observation:{};
  return {...base,transition:row.transition,episode:{from:Number(row.lower_gen)},observation:{failedStatements:epWhole(o.failedStatements),errors:epWhole(o.errors),partial:Number(o.partial)===1}};
 }
 const bySource={};
 for(const source of epSources){const entry=stored.bySource?.[source];if(entry&&typeof entry==='object')bySource[source]={requests:epWhole(entry.requests)??0,transport:epWhole(entry.transport)??0,failed:epWhole(entry.failed)??0,cooldownSkips:epWhole(entry.cooldownSkips)??0};}
 const o=stored.observation&&typeof stored.observation==='object'?{errors:epWhole(stored.observation.errors),failedStatements:epWhole(stored.observation.failedStatements)}:null;
 return {...base,boundary:stored.boundary==='stopped'?'stopped':'quiescence',episode:{from:Number(row.lower_gen),through:Number(row.closed_through)},counts:{units:epWhole(stored.units),filmSteps:epWhole(stored.filmSteps),errors:epWhole(stored.errors),failedStatements:epWhole(stored.failedStatements)},...(o?{observation:o}:{}),bySource};
}
export const episodeLegacyKey=event=>'events/items/'+String(9999999999999-Date.parse(event.at)).padStart(13,'0')+'-'+event.id+'.json';
async function putEpisodeLegacy(env,event){
 for(let attempt=0;attempt<2;attempt++){
  try{await env.BUCKET.put(episodeLegacyKey(event),JSON.stringify(event),{httpMetadata:{contentType:'application/json'},onlyIf:{etagDoesNotMatch:'*'}});return true;}
  catch(error){if(/precondition|412|already exists/i.test(String(error?.message||error)))return true;}
 }
 return false;
}
export const EPISODE_DELIVERY_WINDOW=24,EPISODE_DELIVERY_MAX=8;
// Delivers the owed report rows, oldest first, bounded. The report table is immutable and has no delivered marker: a row is delivered when its publication index row exists (new mode) or its legacy object exists (legacy mode).
// Only the newest EPISODE_DELIVERY_WINDOW rows are examined, so a pass reads a bounded number of objects. A failed row never blocks the others. -> {taken, delivered, failed}
export async function deliverEpisodeReports(env,{limit=EPISODE_DELIVERY_MAX}={}){
 const stats={taken:0,delivered:0,failed:0};
 try{
  const out=await env.DB.prepare('SELECT id,lower_gen,closed_through,kind,transition,pub_mode,occurred_at,counts_json FROM catalog_enrichment_episode_report ORDER BY occurred_at DESC, id DESC LIMIT ?').bind(EPISODE_DELIVERY_WINDOW).all();
  const rows=(out?.results||[]).slice().reverse();
  if(!rows.length||typeof env?.BUCKET?.put!=='function')return stats;
  const modeTwo=rows.filter(row=>Number(row.pub_mode)===2).map(row=>row.id);
  let indexed=new Set();
  if(modeTwo.length){try{indexed=new Set(((await env.DB.prepare('SELECT id FROM event_publication WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(modeTwo)).all())?.results||[]).map(row=>row.id));}catch{indexed=new Set();}}
  for(const row of rows){
   if(stats.taken>=limit)break;
   const event=episodeReportEvent(row);
   if(!event)continue;
   if(Number(row.pub_mode)===2){
    if(indexed.has(row.id))continue;
    stats.taken++;
    if(typeof commitPublishedPayload!=='function'){stats.failed++;continue;}
    try{await commitPublishedPayload(env,event);stats.delivered++;}catch{stats.failed++;}
    continue;
   }
   let there=null;try{there=await env.BUCKET.get(episodeLegacyKey(event));}catch{there=null;}
   if(there)continue;
   stats.taken++;
   if(await putEpisodeLegacy(env,event))stats.delivered++;else stats.failed++;
  }
 }catch{/* delivery is retried by the next close or reconcile */}
 return stats;
}
// The confirmed boundary of the workflow (after its recheck found nothing runnable): store the witness, close, deliver. Best effort, never blocks the instance.
export async function episodeBoundary(env,{gen,now,pubMode}){
 const witness=await storeEpisodeBoundary(env,{gen});
 const closed=witness?await closeEpisode(env,{kind:'quiescence',now,pubMode}):{closed:false,reason:'no_witness'};
 const delivery=await deliverEpisodeReports(env);
 return {witness,closed,delivery};
}
// The reconcile / control-stop path: owed transitions, a close at a stored witness or a control stop, and the delivery of owed rows. It runs while the control is paused, inactive or active, and it needs no runnable work.
// controlState: the control's state. Only a gate that is active does anything; a schema that is absent or partial is a no-op.
export async function episodeMaintenance(env,{now,pubMode,controlState}){
 const state=await readEpisodeState(env);
 if(!state)return {gate:false};
 const transitions=await insertOwedTransitions(env,{pubMode,now});
 const closed=await closeEpisode(env,{kind:controlState==='paused'||controlState==='inactive'?'stopped':'quiescence',now,pubMode});
 const delivery=await deliverEpisodeReports(env);
 return {gate:true,transitions,closed,delivery};
}
