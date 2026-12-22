import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-764 (cast A/B review, P1.2): what an actual reader call serves when the authority marker moves between the opening proof of catalogEmbeddedCast and its credit
// selection. Offline: scratch sqlite behind the D1 stand-in; the flip runs inside the stand-in's batch hook, before the credit statements execute, exactly where a concurrent
// writer would land. The contract: any move of mode or generation after the opening proof refuses with canonical_read_unavailable (the closing CAST_SQL fence, and with the
// guard-row candidate the credit statement itself); nothing is served from the legacy rows, from an empty cast, or from a flipped-back mode. A canonical Film with no credit at all succeeds.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {catalogEmbeddedCast} from '../src/canonical-catalog-reader.js';

const AT = '2026-12-05T10:00:00.000Z';
const FILM = 'film:tmdb:400';
const H = 'person:tmdb_actor/190', M = 'person:actor/clint-eastwood', B = 'person:tmdb_actor/191', S = 'person:tmdb_actor/192';
const q = value => value == null ? 'NULL' : "'" + String(value).replace(/'/g, "''") + "'";
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const aiProof = (value, scope) => JSON.stringify({validated: true, kind: 'ru_translation', model: '@cf/test/model', promptVersion: '2026-12-05', inputDigest: 'in:1', acceptedValue: value, confidence: 'high', quality: 'shape_only', scope});
const mode = (file, value) => exec(file, `UPDATE canonical_person_authority SET mode='${value}',generation=generation+1 WHERE id=1;`);
const page = async file => (await catalogCanonicalFilmFromD1({DB: d1Standin(file)}, '400')).film;

function world() {
  const file = migrated();
  const person = id => `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id)},${q(id.slice(7))},1,'${AT}');`;
  const record = (id, holder, source) => `INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (${q(id)},${q(holder)},'${source}','${AT}','${AT}');`;
  const original = (id, holder, value) => `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES (${q(id)},${q(holder)},'name',${q(value)},'legacy',NULL,'original','${AT}',NULL);INSERT INTO person_alias VALUES (${q(id)},'name',${q(value)},NULL);`;
  const shadow = (id, holder, source, ordinal) => `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${FILM}',${q(id)},${q(holder)},'actor','${source}',${ordinal},NULL,NULL,'${AT}');`;
  exec(file, `UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',1,'tmdb:400','Cast','${AT}');
    INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${FILM}','tmdb','400',1,0,NULL);
    ${[H, M, B, S].map(person).join('')}
    ${record(H, H, 'tmdb')}${record(M, H, 'letterboxd')}${record(B, B, 'tmdb')}${record(S, S, 'tmdb')}
    ${original(H, H, 'Clint Eastwood')}${original(B, B, 'Gene Hackman')}${original(S, S, 'Morgan Freeman')}
    INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,updated_at) VALUES ('${H}','localization','provisional','ai','Клинт (сырой ИИ)',NULL,'${AT}'),('${M}','localization','reviewed','owner','Клинт Иствуд!','owner','${AT}');
    INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('${B}','ai','Джин Хэкмен','m@p',${q(aiProof('Джин Хэкмен', [B, S]))},'r1','${AT}','${AT}');
    INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('${FILM}','${H}','actor',0),('${FILM}','${M}','actor',1),('${FILM}','${B}','actor',2);
    ${shadow(H, H, 'legacy', 0)}${shadow(M, H, 'legacy', 1)}${shadow(B, B, 'legacy', 2)}${shadow(S, S, 'tmdb', 0)}${shadow(H, H, 'tmdb', 5)}`);
  return file;
}


const FILMS = [{id: 'tmdb_400'}];
const flips = {
  'to legacy and stay': file => [mode(file, 'legacy')],
  'to legacy and back (generation +2)': file => [mode(file, 'legacy'), mode(file, 'canonical')],
};
const run = async (file, flip) => {
  let done = false;
  const env = {DB: d1Standin(file, {onBatch: async statements => {
    if (!done && flip && statements.some(item => /film_person_credit_record/.test(item.text))) {done = true; flip(file);}
  }})};
  return {result: await catalogEmbeddedCast(env, FILMS).then(value => ({value}), error => ({error})), flipped: done};
};
const canonicalWorld = () => {const file = world(); mode(file, 'canonical'); return file;};
const stripCredits = file => {
  exec(file, "DROP TRIGGER IF EXISTS film_person_credit_record_membership_guard;");
  for (const name of sql(file, "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('film_person_credit_record','film_person_credit')").map(row => row.name)) exec(file, 'DROP TRIGGER ' + name + ';');
  exec(file, 'DELETE FROM film_person_credit_record; DELETE FROM film_person_credit;');
};

// stable canonical success, with credits and with none
{
  const file = canonicalWorld();
  const {result, flipped} = await run(file, null);
  assert.equal(flipped, false);
  assert.ok(!result.error, String(result.error?.message));
  assert.equal(result.value.kind, 'fenced');
  assert.deepEqual(result.value.cast.get('tmdb_400').actors.map(item => item.id), ['tmdb_actor/190', 'tmdb_actor/191', 'tmdb_actor/192']);
  const empty = canonicalWorld(); stripCredits(empty);
  const none = await run(empty, null);
  assert.ok(!none.result.error, String(none.result.error?.message));
  assert.deepEqual([none.result.value.cast.get('tmdb_400').directors, none.result.value.cast.get('tmdb_400').actors], [[], []], 'a canonical Film with no credit succeeds with an empty cast');
}
// a flip after the opening proof and before the credit selection: with legacy credits and with none; the answer is always a refusal
for (const [label, flip] of Object.entries(flips)) for (const legacyCredits of [true, false]) {
  const file = canonicalWorld();
  if (!legacyCredits) stripCredits(file);
  const {result, flipped} = await run(file, flip);
  assert.equal(flipped, true, label + ': the flip ran before the credit selection');
  assert.equal(result.error?.code, 'canonical_read_unavailable', label + (legacyCredits ? ' with' : ' without') + ' legacy credits refuses, got ' + JSON.stringify(result.value ? 'a served cast' : result.error?.message));
}
console.log('air764-cast-flip-race: ok');
