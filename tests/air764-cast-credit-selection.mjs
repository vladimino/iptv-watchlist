// AIR-764 (cast implementation of the A3 candidate): CANONICAL_CREDIT_SELECTION_SQL is the canonical-mode per-Film statement. Against the shared
// CREDIT_SELECTION_SQL in canonical mode it returns the same consumed rows (rank, ties, limit, partial probe, name facts, original, holders) in the same order; in any
// other mode it returns exactly one guard row (rank -1) instead of the legacy rows; name facts are computed once over the union of both role arms; a malformed fact list
// is an unusable read through the real reader. Offline: scratch sqlite only.
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import {catalogReaderScope} from './support/catalog-reader-scope.mjs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {CANONICAL_CAST_FACTS_SQL, CANONICAL_CAST_ROWS_SQL, canonicalCastFacts, CANONICAL_CREDIT_SELECTION_SQL, CREDIT_RAW_FACTOR, canonicalCastSelection, CREDIT_SELECTION_SQL, PERSON_NAME_FACTS_SQL, PERSON_ORIGINAL_SQL} from '../src/film-person-authority.js';
import {CAST_FILMS_CHUNK, catalogEmbeddedCast, projectCastRows} from '../src/canonical-catalog-reader.js';

const AT = '2026-12-05T10:00:00.000Z';
const FILM = 'film:tmdb:400';
const H = 'person:tmdb_actor/190', M = 'person:actor/clint-eastwood', B = 'person:tmdb_actor/191', S = 'person:tmdb_actor/192';
const q = value => value == null ? 'NULL' : "'" + String(value).replace(/'/g, "''") + "'";
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const aiProof = (value, scope) => JSON.stringify({validated: true, kind: 'ru_translation', model: '@cf/test/model', promptVersion: '2026-12-05', inputDigest: 'in:1', acceptedValue: value, confidence: 'high', quality: 'shape_only', scope});
const mode = (file, value) => exec(file, `UPDATE canonical_person_authority SET mode='${value}',generation=generation+1 WHERE id=1;`);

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
const select = (file, text, limit) => sql(file, text.replace('SELECT ?,?,?,?', `SELECT '${FILM}',${limit},'${FILM}',${limit}`));
const consumed = rows => rows.map(row => [row.rank, row.role, row.ordinal, row.person_id, row.role_id, row.name, row.probe_full, row.name_facts, row.original]);

const file = world();
// a director too, so that both arms of the union contribute and rank ties between roles stay ordered
exec(file, `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${FILM}','${M}','${H}','director','legacy',0,NULL,NULL,'${AT}'),('${FILM}','${S}','${S}','director','tmdb',1,NULL,NULL,'${AT}');`);
mode(file, 'canonical');
for (const limit of [1, 2, 3, 10, 201]) {
  const shared = select(file, CREDIT_SELECTION_SQL, limit), candidate = select(file, CANONICAL_CREDIT_SELECTION_SQL, limit);
  assert.ok(shared.length > 0 && candidate.length === shared.length, `limit ${limit}: same row count`);
  assert.deepEqual(consumed(candidate), consumed(shared), `limit ${limit}: same consumed rows in the same order`);
  assert.ok(candidate.every(row => Number(row.rank) >= 0), 'canonical mode has no guard row');
}
// a probe at its bound stays partial in the candidate too
exec(file, `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${FILM}','${S}','${S}','actor','legacy',3,NULL,NULL,'${AT}');`);
assert.deepEqual(consumed(select(file, CANONICAL_CREDIT_SELECTION_SQL, 1)), consumed(select(file, CREDIT_SELECTION_SQL, 1)));
assert.ok(select(file, CANONICAL_CREDIT_SELECTION_SQL, 1).some(row => Number(row.probe_full) === 1), 'the bound is still reported');
const many = Array.from({length: 200 * CREDIT_RAW_FACTOR + CREDIT_RAW_FACTOR}, (_, i) => `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${FILM}','${H}','${H}','actor','tmdb',${100 + i},NULL,NULL,'${AT}');`).join('');
exec(file, many);
assert.deepEqual(consumed(select(file, CANONICAL_CREDIT_SELECTION_SQL, 201)), consumed(select(file, CREDIT_SELECTION_SQL, 201)), 'hundreds of contributions of one holder: same rows and partial flag');

// The set-based cast read (catalogEmbeddedCast) selects what the per-Film statement selects, for every Film of one id list: same holders in the same order, same partial flag,
// names and revisions, hence the same projection. OTHER shares holders with FILM in another order and roles, NONE has no credit, ABSENT is not a Film.
const OTHER = 'film:tmdb:401', NONE = 'film:tmdb:402', ABSENT = 'film:tmdb:403';
function setEquivalence(file, limits, label) {
  const ids = [OTHER, FILM, NONE, ABSENT], list = q(JSON.stringify(ids));
  const rows = sql(file, CANONICAL_CAST_ROWS_SQL.replace('json_each(?)', `json_each(${list})`));
  const persons = q(JSON.stringify([...new Set(rows.map(row => row.person_id))]));
  const holders = new Map(canonicalCastFacts(sql(file, CANONICAL_CAST_FACTS_SQL.replace('json_each(?)', `json_each(${persons})`))).map(row => [row.person_id, row]));
  assert.ok(rows.every(row => Number(row.guard) === 0), label + ': canonical mode has no guard row');
  for (const limit of limits) {
    const set = new Map([...canonicalCastSelection(rows, limit)].map(([film, list]) => [film, list.filter(item => holders.has(item.person_id)).map(item => {
      const holder = holders.get(item.person_id);
      return {...item, role_id: holder.role_id, holder_revision: holder.holder_revision, name: null, name_facts: holder.name_facts, original: holder.original};
    })]));
    for (const id of ids) {
      const single = sql(file, `SELECT c.*,(SELECT revision FROM canonical_revision WHERE kind='person' AND id=c.person_id) AS holder_revision FROM (${CANONICAL_CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT '${id}',${limit},'${id}',${limit}`)}) c`);
      const got = set.get(id) || [];
      // the order between the two roles is irrelevant (projectCastRows reads each role on its own); within a role it is exact
      const shape = list => ['director', 'actor'].flatMap(role => list.filter(row => row.role === role)).map(row => [row.role, row.person_id, row.role_id, Number(row.probe_full), row.holder_revision, row.name_facts, row.original]);
      assert.deepEqual(shape(got), shape(single), `${label}, limit ${limit}, ${id}: same selected rows`);
      assert.deepEqual(projectCastRows(got), projectCastRows(single), `${label}, limit ${limit}, ${id}: same projection`);
    }
  }
}
exec(file, `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${OTHER}',1,'tmdb:401','Other','${AT}'),('${NONE}',1,'tmdb:402','None','${AT}');
INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${OTHER}','${S}','${S}','director','legacy',0,NULL,NULL,'${AT}'),('${OTHER}','${S}','${S}','actor','tmdb',0,NULL,NULL,'${AT}'),('${OTHER}','${H}','${H}','actor','tmdb',1,NULL,NULL,'${AT}'),('${OTHER}','${M}','${H}','actor','legacy',7,NULL,NULL,'${AT}'),('${OTHER}','${B}','${B}','actor','letterboxd',0,NULL,NULL,'${AT}');`);
setEquivalence(file, [1, 2, 3, 10, 201], 'two sources, shared holders');
// a full legacy probe hides the other sources; a full other probe only marks the role partial
const extra = (film, record, source, from, count) => exec(file, Array.from({length: count}, (_, i) => `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${film}','${record}','${record}','actor','${source}',${from + i},NULL,NULL,'${AT}');`).join(''));
extra(OTHER, S, 'legacy', 100, CREDIT_RAW_FACTOR);
setEquivalence(file, [1, 2], 'full legacy probe');
extra(OTHER, B, 'tmdb', 200, CREDIT_RAW_FACTOR * 3);
setEquivalence(file, [1, 2, 3, 201], 'full other probe');
mode(file, 'legacy');
assert.deepEqual(sql(file, CANONICAL_CAST_ROWS_SQL.replace('json_each(?)', `json_each(${q(JSON.stringify([FILM, OTHER]))})`)).map(row => Number(row.guard)), [1], 'legacy: exactly the guard row');
mode(file, 'canonical');

// the generator option: name facts and original appear once over the union, not once per role arm
const facts = PERSON_NAME_FACTS_SQL('u.person_id'), original = PERSON_ORIGINAL_SQL('u.person_id');
assert.equal(CANONICAL_CREDIT_SELECTION_SQL.split(facts).length - 1, 1);
assert.equal(CANONICAL_CREDIT_SELECTION_SQL.split(original).length - 1, 1);
assert.equal(CANONICAL_CREDIT_SELECTION_SQL.includes(PERSON_NAME_FACTS_SQL('g.holder')), false);
assert.equal(CANONICAL_CREDIT_SELECTION_SQL.includes('film_person_credit WHERE'), false, 'no legacy probe is sent');
assert.ok(CANONICAL_CREDIT_SELECTION_SQL.length < CREDIT_SELECTION_SQL.length);

// more than one set of CAST_FILMS_CHUNK Films, all sharing a holder: each Film gets what it gets when read alone
const wide = Array.from({length: CAST_FILMS_CHUNK + 20}, (_, i) => 1000 + i);
exec(file, wide.map(n => `INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:${n}',1,'tmdb:${n}','W','${AT}');INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('film:tmdb:${n}','${H}','${H}','actor','tmdb',0,NULL,NULL,'${AT}');`).join(''));
const whole = await catalogEmbeddedCast({DB: d1Standin(file)}, wide.map(n => ({id: 'tmdb_' + n})));
const alone = await catalogEmbeddedCast({DB: d1Standin(file)}, [{id: 'tmdb_' + wide.at(-1)}]);
assert.deepEqual(whole.cast.get('tmdb_' + wide.at(-1)), alone.cast.get('tmdb_' + wide.at(-1)));
assert.ok(whole.cast.get('tmdb_' + wide.at(-1)), 'a Film of the second set has its cast');
assert.equal(whole.cast.size, wide.length);
// legacy mode: one guard row, never the legacy rows or nothing
for (const value of ['legacy']) {
  mode(file, value);
  const rows = select(file, CANONICAL_CREDIT_SELECTION_SQL, 10);
  assert.equal(rows.length, 1, `${value}: exactly the guard row`);
  assert.deepEqual([rows[0].rank, rows[0].role], [-1, 'guard']);
}
mode(file, 'canonical');

// a malformed fact list is an unusable read through the real reader, never a guessed name
const broken = {DB: d1Standin(file, {rewrite: text => text.split('json_array(a.value,a.type,a.record_id)').join("'{bad'")})};
await assert.rejects(() => catalogEmbeddedCast(broken, [{id: 'tmdb_400'}]), error => error.code === 'canonical_read_unavailable');

// the reader as the Worker bundle scopes it (build.mjs preamble, mirrored by the test loader): the canonical cast read must not die on a missing name
const ctx = vm.createContext({Response, Request, Headers, URL, URLSearchParams, Date, Intl, Map, Set, JSON, TextEncoder, TextDecoder, Uint8Array, crypto: webcrypto, console});
vm.runInContext(scoped('src/film-person-authority.js', 'FilmPersonAuthority'), ctx);
vm.runInContext(catalogReaderScope(ctx), ctx);
const scopedCast = await vm.runInContext('CanonicalCatalogReader', ctx).catalogEmbeddedCast({DB: d1Standin(file)}, [{id: 'tmdb_400'}]);
assert.equal(scopedCast.kind, 'fenced');
assert.ok(scopedCast.cast, 'the scoped canonical cast is served, not canonical_read_unavailable');
console.log('air764-cast-credit-selection: ok');
