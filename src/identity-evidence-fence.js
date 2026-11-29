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
import {database,failed,one} from './film-person-authority.js';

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
export const FENCE_TRIGGERS=Object.freeze(['discovery_decision_history_commit_fence','film_external_id_bridge_claim_commit_fence','identity_evidence_commit_witness_no_update','identity_evidence_commit_guard_no_insert']);
export const FENCE_GATE_TRIGGER='identity_evidence_writer_change_fence_gate';

const HEX64=/^[0-9a-f]{64}$/;
const STATUS="SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name LIKE 'identity_evidence_writer%') AS control,(SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name LIKE 'identity_evidence_commit_%') AS fence,(SELECT version FROM schema_contract WHERE id=1) AS version";
const WITNESS='INSERT INTO identity_evidence_commit_witness (effect_kind,ref1,ref2,ref3,payload,writer,control_generation,mode,exempt_reason,key1,key2)';
const ACTIVE="c.writer=? AND c.state IN ('pending','on')";

// `control`: whether the control tables of migration 0042 exist; `fence`: whether the witness tables of migration 0056 exist. Schema 56 or later with a table missing is a damaged schema and
// fails closed, never read as "no fence".
export async function readFenceStatus(env){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 let row;
 try{row=await one(db,STATUS);}catch(error){throw failed('film_person_unavailable',error);}
 const version=Number(row?.version),tables=Number(row?.fence),control=Number(row?.control)===2;
 if(tables===2&&control&&version>=FENCE_SCHEMA)return {control:'ready',fence:true};
 if(tables===0&&Number.isFinite(version)&&version<FENCE_SCHEMA)return {control:control?'ready':'absent',fence:false};
 throw failed('film_person_unavailable',new Error('identity_evidence_fence_inconsistent_at_schema_'+row?.version));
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

// The live definitions of the pinned triggers against the pin table (the migration's own text) and the activation gate's presence: `{ready, missing, altered, witnessRows, gate}`. Read-only.
// The operator's `--status` readback and the preflight of an activation stage use it; it does not replace the database gate, which refuses the change row itself.
export async function readFenceDefinitions(env){
 const db=database(env);
 if(!db)throw failed('film_person_unavailable');
 const status=await readFenceStatus(env);
 if(!status.fence)return {ready:false,schema:false,missing:[...FENCE_TRIGGERS],altered:[],witnessRows:0,gate:false};
 const pins=(await db.prepare('SELECT name,definition FROM identity_evidence_fence_pin ORDER BY name').bind().all()).results||[];
 const live=(await db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN ("+[...FENCE_TRIGGERS,FENCE_GATE_TRIGGER].map(()=>'?').join(',')+')').bind(...FENCE_TRIGGERS,FENCE_GATE_TRIGGER).all()).results||[];
 const byName=new Map(live.map(row=>[row.name,row.sql]));
 const pinned=new Map(pins.map(row=>[row.name,row.definition]));
 const missing=FENCE_TRIGGERS.filter(name=>!byName.has(name)),altered=FENCE_TRIGGERS.filter(name=>byName.has(name)&&byName.get(name)!==pinned.get(name));
 const rows=Number((await one(db,'SELECT COUNT(*) AS n FROM identity_evidence_commit_witness'))?.n||0);
 const complete=pins.length===FENCE_TRIGGERS.length&&FENCE_TRIGGERS.every(name=>pinned.has(name));
 return {ready:complete&&!missing.length&&!altered.length&&byName.has(FENCE_GATE_TRIGGER),schema:true,missing,altered,witnessRows:rows,gate:byName.has(FENCE_GATE_TRIGGER)};
}
