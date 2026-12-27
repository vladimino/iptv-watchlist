// P11a W1 (ADR 0245 decisions 3, 6 and 7): the `membership`, `watched`, `recovery`, `need` and `basis` relations of the P5 planner, by canonical `film.id`. `admission` (AIR-896), `hot` and `start`
// (AIR-854) have their own modules. src/film-prediction-runtime.js composes them; this module only builds SELECT text: no write, no stored projection, no R2, no network. Values are written as escaped literals, so `binds` is empty
// (the planner repeats a relation in one statement and D1 allows 100 binds). Every relation gives at most one row per Film. A fact that cannot be proven in SQL is absent or `unknown`, never guessed.
import {BASIS_VERSION} from './prediction-model-input.js';

const literal=value=>typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const integer=(name,value)=>{if(!Number.isSafeInteger(value))throw new Error('work_provider_'+name);return value;};
const text=(name,value)=>{if(typeof value!=='string'||!value||value.includes('\u0000'))throw new Error('work_provider_'+name);return value;};
const msOf=column=>`CAST(ROUND((julianday(${column})-2440587.5)*86400000) AS INTEGER)`;
const relationOf=sql=>Object.freeze({sql,binds:Object.freeze([])});

// Current Watchlist membership (ADR 0203). Without a readable membership marker nobody is a member.
export function membershipProvider(){
 return relationOf("SELECT w.film_id AS film_id FROM watchlist_film w WHERE EXISTS (SELECT 1 FROM watchlist_membership_authority a WHERE a.id=1 AND a.mode IN ('producer','sync'))");
}

// The three-valued watched state from the relational Personal facts (ADR 0246), only while Stage A is open at its flip generation. `true` is an authoritative watched fact; a rating alone is not one.
// `false` is the explicit watched=0 fact AND complete coverage: no open source observation on any trusted claim of the Film (the open-observation rule of the Personal reader). Every other Film is absent, so `unknown`.
export function watchedProvider(){
 const open="EXISTS (SELECT 1 FROM film_external_id e CROSS JOIN personal_source_observation o ON o.claimed_scheme=e.scheme AND o.claimed_value=e.value AND o.status IN ('pending','conflict') WHERE e.film_id=p.film_id AND e.trusted=1 AND e.conflicting=0)";
 return relationOf(`SELECT p.film_id AS film_id, CASE WHEN p.value=1 THEN 'true' ELSE 'false' END AS state FROM personal_fact p WHERE p.kind='watched' AND (p.value=1 OR (p.value=0 AND NOT ${open})) AND EXISTS (SELECT 1 FROM personal_stage s WHERE s.stage='A' AND s.state='open' AND s.generation=s.flip_generation)`);
}

// Active owner-confirmed recovery intents (ADR 0165, 0197) by canonical Film: unexpired, of an active cohort, and denying exactly the CURRENT version. The stored token is
// `generatedAt|fingerprintHash|tasteProfileHash` of the version; an intent whose version has moved on matches nothing (satisfied).
export function recoveryProvider({nowMs}={}){
 const now=literal(new Date(integer('now',nowMs)).toISOString());
 const head="v.generated_at||'|'||v.bound_fingerprint_hash||'|'";
 return relationOf(`SELECT i.canonical_film_id AS film_id, ${msOf('c.created_at')} AS cohort_ms, p.version_id AS denied_version_id FROM prediction_recovery_intent i JOIN prediction_recovery_cohort c ON c.cohort_id=i.cohort_id AND c.state='active' JOIN film_prediction_pointer p ON p.film_id=i.canonical_film_id AND p.state='present' JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id WHERE i.state='active' AND i.expires_at>${now} AND i.prediction_token IN (${head}||ifnull(json_extract(v.payload_json,'$.tasteProfileHash'),''), ${head}||v.profile_hash)`);
}

// The CURRENT material basis in BASIS_COLUMNS of prediction-model-input.js. SQLite computes no SHA-256, so a scalar is `present` only with the digest of its film_metadata_field row (`field_row`); a stored value that
// no row binds is `unknown` (the Film stays a candidate, nothing is proven), and so is a row without a value. Credits are the v1 signature of film_person_credit in (role, ordinal) order.
const WHITESPACE="' '||char(9)||char(10)||char(11)||char(12)||char(13)";
const SCALARS=[
 ['year','m.year IS NOT NULL'],
 ['runtime','m.runtime IS NOT NULL'],
 ['synopsis',`trim(COALESCE(m.synopsis,''),${WHITESPACE})<>''`],
 ['genres',"CASE WHEN json_valid(m.genres_json) THEN CASE WHEN json_type(m.genres_json)='array' THEN json_array_length(m.genres_json)>0 ELSE 0 END ELSE 0 END"],
];
export function basisProvider(){
 const columns=SCALARS.map(([name,has])=>{
  const row=`f_${name}.film_id IS NOT NULL`;
  return `CASE WHEN ${has} THEN CASE WHEN ${row} THEN 'present' ELSE 'unknown' END WHEN ${row} THEN 'unknown' ELSE 'missing' END AS ${name}_state, CASE WHEN ${has} THEN f_${name}.value_digest END AS ${name}_digest, CASE WHEN ${has} AND ${row} THEN 'field_row' END AS ${name}_digest_source`;
 });
 const title=`trim(COALESCE(f.original_title,''),${WHITESPACE})<>''`;
 const signature="(SELECT group_concat(x.token,'|') FROM (SELECT cr.role||':'||cr.person_id AS token FROM film_person_credit cr WHERE cr.film_id=f.id ORDER BY cr.role,cr.ordinal) x)";
 const joins=SCALARS.map(([name])=>`LEFT JOIN film_metadata_field f_${name} ON f_${name}.film_id=f.id AND f_${name}.field='${name}'`).join(' ');
 const of=from=>`SELECT f.id AS film_id, ${BASIS_VERSION} AS basis_version, ${columns.join(', ')}, CASE WHEN ${title} THEN 'present' ELSE 'missing' END AS original_title_state, CASE WHEN ${title} THEN f.original_title END AS original_title, CASE WHEN EXISTS (SELECT 1 FROM film_person_credit c1 WHERE c1.film_id=f.id) THEN 'present' ELSE 'missing' END AS credits_state, ${signature} AS credits_signature, m.people_version AS credits_people_version FROM ${from} LEFT JOIN film_metadata m ON m.film_id=f.id ${joins}`;
 // `full`: the stored basis is compared only with a present pointer, so a statement over many Films reads the current basis of the predicted Films and not of the catalog (AIR-891).
 return Object.freeze({...relationOf(of('film f')),full:relationOf(of("film_prediction_pointer pp CROSS JOIN film f ON f.id=pp.film_id AND pp.state='present'"))});
}

// When a REFRESH need arose (decision 3), for diagnostics of age only: the earliest of the causes that carry a recorded time: an invalidated current fingerprint, an active recovery cohort, the activation of the
// active profile or contract when the version differs from it (`activatedMs`, supplied by the caller; no stored contract activation time exists), and the history time at which a scalar material value that now differs
// from the stored basis was set. Credits and original title have no change time. A Film with no timed cause is absent: unknown age, never a substitute clock.
export function needProvider({nowMs,activatedMs=null,context=null}={}){
 const recovery=recoveryProvider({nowMs});
 const FAR='9000000000000000';
 const causes=[
  `(SELECT ${msOf('g.invalidated_at')} FROM film_prediction_fingerprint_generation g WHERE g.film_id=p.film_id AND g.generation_event_id=p.current_fingerprint_generation_id)`,
  `(SELECT rc.cohort_ms FROM (${recovery.sql}) rc WHERE rc.film_id=p.film_id ORDER BY rc.cohort_ms LIMIT 1)`,
 ];
 if(activatedMs!==null){
  const differs=[
   'v.profile_hash<>'+literal(text('profile_hash',context?.profileHash)),
   'v.profile_version<>'+integer('profile_version',context?.profileVersion),
   'v.bound_fingerprint_schema_version<>'+integer('fingerprint_schema',context?.fingerprintSchemaVersion),
   'v.prediction_prompt_version<>'+integer('prediction_prompt',context?.predictionPromptVersion),
   'EXISTS (SELECT 1 FROM film_prediction_fingerprint_generation g2 WHERE g2.film_id=p.film_id AND g2.generation_event_id=p.current_fingerprint_generation_id AND (g2.schema_version<>'+integer('fingerprint_schema',context?.fingerprintSchemaVersion)+' OR g2.prompt_version<>'+integer('fingerprint_prompt',context?.fingerprintPromptVersion)+'))',
  ];
  causes.push(`CASE WHEN ${differs.join(' OR ')} THEN ${integer('activated',activatedMs)} END`);
 }
 const basis="(SELECT b.id FROM film_prediction_basis b WHERE b.film_id=p.film_id AND b.version_id=p.version_id ORDER BY CASE b.role WHEN 'generated_with' THEN 0 ELSE 1 END LIMIT 1)";
 for(const [name] of SCALARS){
  causes.push(`(SELECT ${msOf('h.at')} FROM film_prediction_basis sb JOIN film_metadata_field cur ON cur.film_id=p.film_id AND cur.field='${name}' JOIN film_metadata_history h ON h.film_id=p.film_id AND h.field='${name}' AND h.new_value_digest=cur.value_digest WHERE sb.id=${basis} AND sb.basis_version=${BASIS_VERSION} AND sb.${name}_digest<>cur.value_digest ORDER BY h.at DESC LIMIT 1)`);
 }
 const earliest=`min(${causes.map(cause=>`COALESCE(${cause},${FAR})`).join(', ')})`;
 return relationOf(`SELECT n.film_id AS film_id, n.need_arose_ms AS need_arose_ms FROM (SELECT p.film_id AS film_id, ${earliest} AS need_arose_ms FROM film_prediction_pointer p JOIN film_prediction_version v ON v.film_id=p.film_id AND v.version_id=p.version_id WHERE p.state='present') n WHERE n.need_arose_ms<${FAR}`);
}
