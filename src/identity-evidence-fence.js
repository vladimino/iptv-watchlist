// AIR-702 / ADR 0227 (Accepted, option A): the Worker side of the commit-time compatibility fence of the three identity evidence writers (migration 0056, a file only until a separate L3 apply).
// The database refuses the scoped commits of code that predates the fence (migration 0056 triggers); this module is how fence-aware code authorizes its own scoped commit: ONE single-use witness
// per effect, inserted in the same D1 batch immediately before the guarded statement, consumed by the trigger and verified consumed by a defense-in-depth assertion right after it.
//
// - A witness is inserted ONLY while the writer of its effect is `pending` or `on` (in-statement, at commit time), with that writer's CURRENT control generation, so a writer that is `off` leaves
//   no witness (the trigger is inert and a surviving witness would fail the batch at COMMIT through the deferred foreign key) and a flip between planning and commit never strands one.
// - It names the exact effect tuple the trigger compares with the row being written, and either the evidence key(s) that must exist (`evidence`) or one of the two closed exempt reasons
//   (`ineligible` for a history effect that states no checked identity, `rootless` for a claim handed over without its page-check root). A valid duplicate names its existing key (`evidence`).
// - The statements are built here so that only this module and src/identity-evidence-writer.js name the witness and control tables. Nothing here reads the ledger to decide anything (ADR 0213 decision 8).
// - Fence-aware paths never run `PRAGMA defer_foreign_keys = off`: it would discard the very violation that rejects an orphan witness.
import {database,failed,many,one,reuseSchemaFact} from './film-person-authority.js';

export const FENCE_SCHEMA=56;
export const FENCED_WRITERS=Object.freeze(['discovery_decision','discovery_owner','claim_alias_bridge']);
// The closed map from each `discovery_decision_history.writer` value written by the code to the control writer that gates it, or null when the value is deliberately not gated:
// `catalog_policy_exclude` states no identity (ADR 0215 decision 5) and `import` is the historical R2 copy, never written by a Worker path. tests/identity-evidence-fence.mjs proves that every
// writer value the code writes is a key of this map and that the migration trigger gates exactly the non-null keys.
export const HISTORY_WRITER_CONTROL=Object.freeze({
 resolver_chunk:'discovery_decision',
 owner:'discovery_owner',
 discovery_identity_correct:'discovery_owner',
 discovery_identity_revoke:'discovery_owner',
 discovery_reconsider:'discovery_owner',
 catalog_policy_exclude:null,
 import:null,
});
export const EXEMPT_REASONS=Object.freeze({history:'ineligible',claim:'rootless'});
// The triggers whose exact definition text migration 0056 pins (and the activation gate compares); the gate trigger itself is not pinned (it cannot pin itself).
export const FENCE_TRIGGERS=Object.freeze(['discovery_decision_history_commit_fence','film_external_id_bridge_claim_commit_fence','identity_evidence_commit_witness_no_update','identity_evidence_commit_guard_no_insert','discovery_transfer_open_commit_fence']);
export const FENCE_GATE_TRIGGER='identity_evidence_writer_change_fence_gate';

const HEX64=/^[0-9a-f]{64}$/;
// AIR-968: one sqlite_master scan of the fence and control table names. The previous statement scanned the catalog twice.
// The historical Letterboxd claim operator audits SELECT lists and refuses SUM/CASE expressions, so the names stay a simple column
// and `readFenceStatus` counts the same LIKE prefixes in process. Classification is unchanged.
export const FENCE_STATUS_SQL="SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'identity_evidence_writer%' OR name LIKE 'identity_evidence_commit_%')";
const FENCE_VERSION_SQL='SELECT version FROM schema_contract WHERE id=1';
// SQLite LIKE: `%` and `_` are wildcards, ASCII letters are case-insensitive, and there is no default ESCAPE.
const sqliteLike=(value,pattern)=>{
 let source='^';
 for(const char of pattern){
  if(char==='%')source+='.*';
  else if(char==='_')source+='.';
  else source+=char.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
 }
 return new RegExp(source+'$','i').test(String(value??''));
};
const WITNESS='INSERT INTO identity_evidence_commit_witness (effect_kind,ref1,ref2,ref3,payload,writer,control_generation,mode,exempt_reason,key1,key2)';
const ACTIVE="c.writer=? AND c.state IN ('pending','on')";

// `control`: whether the control tables of migration 0042 exist; `fence`: whether the witness tables of migration 0056 exist. Schema 56 or later with a table missing is a damaged schema and
// fails closed, never read as "no fence".
export async function readFenceStatus(env){
 // AIR-968: a ready fence schema only moves FORWARD. A positive ready answer is reused inside an existing operation-scoped gateReuse; absent, inconsistent and unreadable answers are not kept.
 return reuseSchemaFact(env,'identity_evidence_fence',async()=>{
  const db=database(env);
  if(!db)throw failed('film_person_unavailable');
  let version,rows;
  try{
   version=(await one(db,FENCE_VERSION_SQL))?.version;
   rows=await many(db,FENCE_STATUS_SQL);
  }catch(error){throw failed('film_person_unavailable',error);}
  const names=rows.map(row=>row?.name);
  const tables=names.filter(name=>sqliteLike(name,'identity_evidence_commit_%')).length,control=names.filter(name=>sqliteLike(name,'identity_evidence_writer%')).length===2;
  const numeric=Number(version);
  if(tables===2&&control&&numeric>=FENCE_SCHEMA)return {control:'ready',fence:true};
  if(tables===0&&Number.isFinite(numeric)&&numeric<FENCE_SCHEMA)return {control:control?'ready':'absent',fence:false};
  throw failed('film_person_unavailable',new Error('identity_evidence_fence_inconsistent_at_schema_'+version));
 },value=>value?.fence===true&&value?.control==='ready');
}

const invalid=reason=>{const error=failed('identity_evidence_writer_invalid');error.reason=reason;return error;};
const keys=list=>{
 if(!Array.isArray(list)||list.length<1||list.length>2||!list.every(key=>typeof key==='string'&&HEX64.test(key)))throw invalid('witness_keys');
 return list;
};
const when=condition=>{
 if(condition===null||condition===undefined)return {sql:'',params:[]};
 if(!condition||typeof condition.sql!=='string'||!condition.sql||!Array.isArray(condition.params))throw invalid('when');
 return {sql:' AND ('+condition.sql+')',params:condition.params};
};
const consume=(assertSql,kind,ref1)=>[assertSql('NOT EXISTS (SELECT 1 FROM identity_evidence_commit_witness WHERE effect_kind=? AND ref1=?)'),[kind,ref1]];

// The witness and the consume assertion of ONE `discovery_decision_history` insert.
// `controlWriter` is the control writer that gates `historyWriter` (HISTORY_WRITER_CONTROL), `key` the observation key, `payload` the exact `payload_json` the insert binds,
// `evidenceKeys` the one or two evidence keys of an evidence effect (omit with `exempt: true` for an effect that states no checked identity), `historyWhen` the very condition the history
// insert is written under (`{sql,params}`: the witness is inserted only when the guarded statement will run, so no orphan is created for a write that records nothing).
// The revision is computed in-statement exactly as the history insert computes it, so the witness binds the revision the row will take.
// Returns {before:[witness insert], after:[consume assertion]}: `before` goes immediately before the history insert and AFTER the evidence rows it names, `after` right after the insert.
export function historyFence({controlWriter,historyWriter,key,payload,evidenceKeys=null,exempt=false,historyWhen=null,assertSql}={}){
 if(HISTORY_WRITER_CONTROL[historyWriter]!==controlWriter||!FENCED_WRITERS.includes(controlWriter)||controlWriter==='claim_alias_bridge')throw invalid('history_writer');
 if(typeof key!=='string'||!key||typeof payload!=='string'||typeof assertSql!=='function')throw invalid('history_effect');
 if(exempt===(evidenceKeys!==null&&evidenceKeys!==undefined))throw invalid('witness_mode');
 const [first,second]=exempt?[null,null]:keys(evidenceKeys);
 if(second&&controlWriter!=='discovery_owner')throw invalid('witness_keys');
 const gate=when(historyWhen);
 const sql=WITNESS+" SELECT 'history',?,CAST(COALESCE((SELECT MAX(revision)+1 FROM discovery_decision_history WHERE observation_key=?),1) AS TEXT),?,?,c.writer,c.generation,?,?,?,? FROM identity_evidence_writer AS c WHERE "+ACTIVE+gate.sql;
 return {
  before:[[sql,[key,key,historyWriter,payload,exempt?'exempt':'evidence',exempt?EXEMPT_REASONS.history:null,first,second??null,controlWriter,...gate.params]]],
  after:[consume(assertSql,'history',key)],
 };
}

// The witness and the consume assertion of ONE bridge claim insert (`film_external_id`, scheme `letterboxd`). `tmdb` is the `provenance_json.tmdb` the claim writes; a rooted claim names the
// evidence key of its bridge row (`evidenceKey`), a rootless one is exempt (ADR 0215 decision 5). Same placement as `historyFence`: `before` after the bridge row, before the claim's
// `film_external_id` insert; `after` right after it.
export function claimFence({filmId,lid,tmdb,evidenceKey=null,assertSql}={}){
 if(typeof filmId!=='string'||!filmId||typeof lid!=='string'||!lid||typeof tmdb!=='string'||!tmdb||typeof assertSql!=='function')throw invalid('claim_effect');
 const exempt=evidenceKey===null||evidenceKey===undefined;
 if(!exempt&&(typeof evidenceKey!=='string'||!HEX64.test(evidenceKey)))throw invalid('witness_keys');
 const sql=WITNESS+" SELECT 'claim',?,?,?,'',c.writer,c.generation,?,?,?,NULL FROM identity_evidence_writer AS c WHERE "+ACTIVE;
 return {
  before:[[sql,[filmId,lid,tmdb,exempt?'exempt':'evidence',exempt?EXEMPT_REASONS.claim:null,exempt?null:evidenceKey,'claim_alias_bridge']]],
  after:[consume(assertSql,'claim',filmId)],
 };
}

// The witness and the consume assertion of ONE transfer opening (`discovery_transfer` into `loading`): `before` goes immediately before the opening update, `after` right after it. The ref2 value is read in the
// same statement, so the witness names the pre-update `batches` the trigger compares with. Nothing is inserted unless `discovery_decision` is `pending` or `on` (nothing to fence otherwise).
export function openFence({assertSql}={}){
 if(typeof assertSql!=='function')throw invalid('open_effect');
 const sql=WITNESS+" SELECT 'open','transfer',CAST((SELECT batches FROM discovery_transfer WHERE id=1) AS TEXT),'open','',c.writer,c.generation,'open',NULL,NULL,NULL FROM identity_evidence_writer AS c WHERE "+ACTIVE;
 return {before:[[sql,['discovery_decision']]],after:[consume(assertSql,'open','transfer')]};
}

// ADR 0227 decisions 6 and 7: the live definitions of every enforcement object against the EXPECTED definitions in this module (not against the pin table, which is only the database gate's own copy), plus the witness
// table being empty. `{ready, schema, missing, altered, witnessRows, gate}`: `missing` and `altered` name any of the ten objects (tables, boundary triggers, the activation gate, the pin table and its guards).
// Read-only. The operator's `--status` and the preflight of an activation use it; a damaged protection never blocks `break` or `deactivate`. It reports the state at the time of the read and does not attest continuous presence.
export async function readFenceDefinitions(env){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const names=Object.keys(FENCE_DEFINITIONS);
 let version,live,witnessRows=null,pinRows=null;
 try{
  version=Number((await one(db,'SELECT version FROM schema_contract WHERE id=1'))?.version);
  live=(await db.prepare('SELECT name,sql FROM sqlite_master WHERE name IN ('+names.map(()=>'?').join(',')+')').bind(...names).all()).results||[];
  const present=new Set(live.map(row=>row.name));
  if(present.has('identity_evidence_commit_witness'))witnessRows=Number((await one(db,'SELECT COUNT(*) AS n FROM identity_evidence_commit_witness'))?.n);
  if(present.has('identity_evidence_fence_pin'))pinRows=(await db.prepare('SELECT name,definition FROM identity_evidence_fence_pin ORDER BY name').bind().all()).results||[];
 }catch(error){throw failed('film_person_unavailable',error);}
 const byName=new Map(live.map(row=>[row.name,row.sql]));
 const missing=names.filter(name=>!byName.has(name)),altered=names.filter(name=>byName.has(name)&&byName.get(name)!==FENCE_DEFINITIONS[name]);
 const pinsOk=Array.isArray(pinRows)&&pinRows.length===FENCE_TRIGGERS.length&&FENCE_TRIGGERS.every(name=>pinRows.some(row=>row.name===name&&row.definition===FENCE_DEFINITIONS[name]));
 const gate=byName.get(FENCE_GATE_TRIGGER)===FENCE_DEFINITIONS[FENCE_GATE_TRIGGER];
 return {ready:version>=FENCE_SCHEMA&&!missing.length&&!altered.length&&witnessRows===0&&pinsOk,schema:version>=FENCE_SCHEMA,missing,altered,witnessRows,pinsOk,gate};
}

export const FENCE_DEFINITIONS=Object.freeze({
 identity_evidence_commit_guard:"CREATE TABLE identity_evidence_commit_guard (\n id INTEGER PRIMARY KEY CHECK (id = 0)\n) STRICT",
 identity_evidence_commit_witness:"CREATE TABLE identity_evidence_commit_witness (\n effect_kind TEXT NOT NULL CHECK (effect_kind IN ('history', 'claim', 'open')),\n ref1 TEXT NOT NULL CHECK (length(ref1) BETWEEN 1 AND 500),\n ref2 TEXT NOT NULL CHECK (length(ref2) BETWEEN 1 AND 500),\n ref3 TEXT NOT NULL CHECK (length(ref3) BETWEEN 1 AND 500),\n payload TEXT NOT NULL,\n writer TEXT NOT NULL CHECK (writer IN ('discovery_decision', 'discovery_owner', 'claim_alias_bridge')),\n control_generation INTEGER NOT NULL CHECK (control_generation >= 1),\n mode TEXT NOT NULL CHECK (mode IN ('evidence', 'exempt', 'open')),\n exempt_reason TEXT CHECK (exempt_reason IS NULL OR exempt_reason IN ('ineligible', 'rootless')),\n key1 TEXT CHECK (key1 IS NULL OR length(key1) = 64),\n key2 TEXT CHECK (key2 IS NULL OR length(key2) = 64),\n unconsumed INTEGER NOT NULL DEFAULT 1 CHECK (unconsumed = 1) REFERENCES identity_evidence_commit_guard (id) DEFERRABLE INITIALLY DEFERRED,\n PRIMARY KEY (effect_kind, ref1, ref2, ref3),\n CHECK ((mode = 'evidence' AND key1 IS NOT NULL AND exempt_reason IS NULL) OR (mode = 'exempt' AND key1 IS NULL AND key2 IS NULL AND exempt_reason IS NOT NULL) OR (mode = 'open' AND key1 IS NULL AND key2 IS NULL AND exempt_reason IS NULL)),\n CHECK ((effect_kind = 'open') = (mode = 'open')),\n CHECK (key2 IS NULL OR (key1 IS NOT NULL AND writer = 'discovery_owner')),\n CHECK ((effect_kind = 'history' AND writer IN ('discovery_decision', 'discovery_owner') AND (exempt_reason IS NULL OR exempt_reason = 'ineligible'))\n  OR (effect_kind = 'claim' AND writer = 'claim_alias_bridge' AND (exempt_reason IS NULL OR exempt_reason = 'rootless'))\n  OR (effect_kind = 'open' AND writer = 'discovery_decision' AND ref1 = 'transfer' AND ref3 = 'open' AND payload = ''))\n) STRICT",
 discovery_decision_history_commit_fence:"CREATE TRIGGER discovery_decision_history_commit_fence\nBEFORE INSERT ON discovery_decision_history\nFOR EACH ROW\nWHEN NEW.writer IN ('resolver_chunk', 'owner', 'discovery_identity_correct', 'discovery_identity_revoke', 'discovery_reconsider')\n AND EXISTS (\n  SELECT 1 FROM identity_evidence_writer AS control\n  WHERE control.state IN ('pending', 'on')\n   AND control.writer = CASE NEW.writer WHEN 'resolver_chunk' THEN 'discovery_decision' ELSE 'discovery_owner' END\n )\nBEGIN\n SELECT RAISE(ABORT, 'identity_evidence_commit_witness_missing')\n WHERE NOT EXISTS (\n  SELECT 1 FROM identity_evidence_commit_witness AS w\n  JOIN identity_evidence_writer AS control ON control.writer = w.writer\n  WHERE w.effect_kind = 'history' AND w.ref1 = NEW.observation_key AND w.ref2 = CAST(NEW.revision AS TEXT) AND w.ref3 = NEW.writer AND w.payload = NEW.payload_json\n   AND w.writer = CASE NEW.writer WHEN 'resolver_chunk' THEN 'discovery_decision' ELSE 'discovery_owner' END\n   AND w.control_generation = control.generation\n   AND (w.mode = 'exempt' OR (\n    EXISTS (SELECT 1 FROM film_identity_evidence AS e WHERE e.evidence_key = w.key1)\n    AND (w.key2 IS NULL OR EXISTS (SELECT 1 FROM film_identity_evidence AS e WHERE e.evidence_key = w.key2))\n   ))\n );\n DELETE FROM identity_evidence_commit_witness\n WHERE effect_kind = 'history' AND ref1 = NEW.observation_key AND ref2 = CAST(NEW.revision AS TEXT) AND ref3 = NEW.writer;\nEND",
 film_external_id_bridge_claim_commit_fence:"CREATE TRIGGER film_external_id_bridge_claim_commit_fence\nBEFORE INSERT ON film_external_id\nFOR EACH ROW\nWHEN NEW.scheme = 'letterboxd' AND NEW.trusted = 1 AND NEW.conflicting = 0\n AND CASE WHEN json_valid(NEW.provenance_json) THEN json_extract(NEW.provenance_json, '$.source') END = 'ratings_alias_bridge'\n AND CASE WHEN json_valid(NEW.provenance_json) THEN json_extract(NEW.provenance_json, '$.adr') END = '0184'\n AND EXISTS (SELECT 1 FROM identity_evidence_writer AS control WHERE control.writer = 'claim_alias_bridge' AND control.state IN ('pending', 'on'))\nBEGIN\n SELECT RAISE(ABORT, 'identity_evidence_commit_witness_missing')\n WHERE NOT EXISTS (\n  SELECT 1 FROM identity_evidence_commit_witness AS w\n  JOIN identity_evidence_writer AS control ON control.writer = w.writer\n  WHERE w.effect_kind = 'claim' AND w.ref1 = NEW.film_id AND w.ref2 = NEW.value\n   AND w.ref3 = CASE WHEN json_valid(NEW.provenance_json) THEN CAST(json_extract(NEW.provenance_json, '$.tmdb') AS TEXT) END\n   AND w.payload = '' AND w.writer = 'claim_alias_bridge' AND w.control_generation = control.generation\n   AND (w.mode = 'exempt' OR EXISTS (SELECT 1 FROM film_identity_evidence AS e WHERE e.evidence_key = w.key1))\n );\n DELETE FROM identity_evidence_commit_witness\n WHERE effect_kind = 'claim' AND ref1 = NEW.film_id AND ref2 = NEW.value\n  AND ref3 = CASE WHEN json_valid(NEW.provenance_json) THEN CAST(json_extract(NEW.provenance_json, '$.tmdb') AS TEXT) END;\nEND",
 identity_evidence_commit_witness_no_update:"CREATE TRIGGER identity_evidence_commit_witness_no_update\nBEFORE UPDATE ON identity_evidence_commit_witness\nBEGIN\n SELECT RAISE(ABORT, 'identity_evidence_commit_witness_insert_only');\nEND",
 identity_evidence_commit_guard_no_insert:"CREATE TRIGGER identity_evidence_commit_guard_no_insert\nBEFORE INSERT ON identity_evidence_commit_guard\nBEGIN\n SELECT RAISE(ABORT, 'identity_evidence_commit_guard_empty');\nEND",
 discovery_transfer_open_commit_fence:"CREATE TRIGGER discovery_transfer_open_commit_fence\nBEFORE UPDATE ON discovery_transfer\nFOR EACH ROW\nWHEN NEW.state = 'loading' AND OLD.state <> 'loading'\n AND EXISTS (SELECT 1 FROM identity_evidence_writer AS control WHERE control.writer = 'discovery_decision' AND control.state IN ('pending', 'on'))\nBEGIN\n SELECT RAISE(ABORT, 'identity_evidence_commit_witness_missing')\n WHERE NOT EXISTS (\n  SELECT 1 FROM identity_evidence_commit_witness AS w\n  JOIN identity_evidence_writer AS control ON control.writer = w.writer\n  WHERE w.effect_kind = 'open' AND w.ref1 = 'transfer' AND w.ref2 = CAST(OLD.batches AS TEXT) AND w.ref3 = 'open'\n   AND w.writer = 'discovery_decision' AND w.control_generation = control.generation\n );\n DELETE FROM identity_evidence_commit_witness WHERE effect_kind = 'open' AND ref1 = 'transfer' AND ref2 = CAST(OLD.batches AS TEXT) AND ref3 = 'open';\nEND",
 identity_evidence_writer_change_fence_gate:"CREATE TRIGGER identity_evidence_writer_change_fence_gate\nBEFORE INSERT ON identity_evidence_writer_change\nFOR EACH ROW\nWHEN NEW.writer IN ('discovery_decision', 'discovery_owner', 'claim_alias_bridge') AND NEW.kind IN ('activate', 'drain_complete')\nBEGIN\n SELECT RAISE(ABORT, 'identity_evidence_fence_definition')\n WHERE COALESCE((SELECT version FROM schema_contract WHERE id = 1), 0) < 56\n  OR (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('identity_evidence_commit_witness', 'identity_evidence_commit_guard')) <> 2\n  OR (SELECT COUNT(*) FROM identity_evidence_fence_pin) <> 5\n  OR (\n   SELECT COUNT(*) FROM sqlite_master AS m\n   JOIN identity_evidence_fence_pin AS p ON p.name = m.name AND p.definition = m.sql\n   WHERE m.type = 'trigger'\n  ) <> 5;\n -- An outstanding `loading` transfer is ambiguous (its opener is unknown and cannot be fenced after the fact): E2a is not activated over it.\n SELECT RAISE(ABORT, 'identity_evidence_fence_transfer_loading')\n WHERE NEW.writer = 'discovery_decision' AND NEW.kind = 'activate' AND EXISTS (SELECT 1 FROM discovery_transfer WHERE state = 'loading');\nEND",
 identity_evidence_fence_pin:"CREATE TABLE identity_evidence_fence_pin (\n name TEXT PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 100),\n definition TEXT NOT NULL CHECK (length(definition) > 0)\n) STRICT",
 identity_evidence_fence_pin_no_update:"CREATE TRIGGER identity_evidence_fence_pin_no_update\nBEFORE UPDATE ON identity_evidence_fence_pin\nBEGIN\n SELECT RAISE(ABORT, 'identity_evidence_fence_pin_append_only');\nEND",
 identity_evidence_fence_pin_no_delete:"CREATE TRIGGER identity_evidence_fence_pin_no_delete\nBEFORE DELETE ON identity_evidence_fence_pin\nBEGIN\n SELECT RAISE(ABORT, 'identity_evidence_fence_pin_append_only');\nEND",
});
