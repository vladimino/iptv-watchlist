// AIR-764 (ADR 0236 decisions 1, 4, 6, 9 and 11.6): the shared credit selection follows canonical_person_authority in the same statement, and its real consumer, the
// canonical Film page, serves it. Legacy mode: the legacy rows and names exactly as before. Canonical mode: one effective credit per holder and role in the decision 1
// order, named by the shared Person name policy over ALL member records; a probe that hit its bound is partial even when grouping left fewer Persons. A rollback of the
// mode serves the legacy rows again. Offline: scratch sqlite only. The FilmAggregate consumer is covered in tests/film-aggregate.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {CREDIT_RAW_FACTOR, CREDIT_SELECTION_SQL, PERSON_NAME_FACTS_SQL} from '../src/film-person-authority.js';
import {catalogCanonicalFilmFromD1} from '../src/canonical-catalog-reader.js';
import {mutateFilm, mutatePerson} from '../src/canonical-mutations.js';

const AT = '2026-12-05T10:00:00.000Z';
const FILM = 'film:tmdb:400';
const H = 'person:tmdb_actor/190', M = 'person:actor/clint-eastwood', B = 'person:tmdb_actor/191', S = 'person:tmdb_actor/192';
const q = value => value == null ? 'NULL' : "'" + String(value).replace(/'/g, "''") + "'";
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const aiProof = (value, scope) => JSON.stringify({validated: true, kind: 'ru_translation', model: '@cf/test/model', promptVersion: '2026-12-05', inputDigest: 'in:1', acceptedValue: value, confidence: 'high', quality: 'shape_only', scope});
const select = (file, limit) => sql(file, CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT '${FILM}',${limit},'${FILM}',${limit}`));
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

// ---- 1. legacy: the legacy rows and the legacy names, unchanged ----
{
  const file = world();
  assert.equal(Object.values(sql(file, 'SELECT mode FROM canonical_person_authority WHERE id=1')[0])[0], 'legacy');
  const film = await page(file);
  assert.deepEqual(film.actors, [{id: 'tmdb_actor/190', name: 'Клинт (сырой ИИ)'}, {id: 'actor/clint-eastwood', name: 'Клинт Иствуд!'}, {id: 'tmdb_actor/191', name: 'Gene Hackman'}]);
  assert.equal(film.personReader.mode,'legacy','legacy carries its own fence and no holder');
  assert.equal(film.creditsPartial, undefined);
  assert.ok(select(file, 10).every(row => row.name_facts === null && row.original === null && Number(row.probe_full) === 0), 'a legacy row carries no canonical name facts');

  // ---- 2. canonical: one effective credit per holder, decision 1 order, the shared name policy over all member records ----
  mode(file, 'canonical');
  const canonical = await page(file);
  assert.deepEqual(canonical.actors.map(item => item.id), ['tmdb_actor/190', 'tmdb_actor/191', 'tmdb_actor/192'],
    'the two legacy records of one holder are one credit; the tmdb-source row of ordinal 0 ranks after every legacy contribution');
  assert.deepEqual(canonical.actors.map(item => item.holder), [H, B, S], 'the credit carries the holder, not a second role id');
  assert.equal(canonical.actors[0].name, 'Клинт Иствуд!', 'a member record\'s owner name outranks the holder\'s raw provisional value and its English alias');
  assert.equal(canonical.actors[1].name, 'Gene Hackman', 'a validated AI name whose scope spans another Person is no name: missing displays the original-alphabet name');
  assert.equal(canonical.actors[2].name, 'Morgan Freeman');
  assert.equal(canonical.creditsPartial, undefined, 'a complete cast is not partial');
  // a split: the member record becomes its own Person; each side is one credit, in its first contribution's place, named by its OWN member facts
  exec(file, `UPDATE person_record SET person_id='${M}' WHERE record_id='${M}';`);
  assert.deepEqual((await page(file)).actors, [{id: 'tmdb_actor/190', holder: H, name: 'Clint Eastwood'}, {id: 'actor/clint-eastwood', holder: M, name: 'Клинт Иствуд!'}, {id: 'tmdb_actor/191', holder: B, name: 'Gene Hackman'}, {id: 'tmdb_actor/192', holder: S, name: 'Morgan Freeman'}],
    'after the split the holder keeps no name of the departed record (its raw AI value is no name: the original displays)');
  exec(file, `UPDATE person_record SET person_id='${H}' WHERE record_id='${M}';`);
  // the same AI value scoped to the holder alone is a provisional name: the scope check, not the value, refused it above
  exec(file, `UPDATE person_localization_source SET provenance_json=${q(aiProof('Джин Хэкмен', [B]))} WHERE person_id='${B}';`);
  assert.equal((await page(file)).actors[1].name, 'Джин Хэкмен');
  // a malformed fact list is an unusable read, never a guessed name
  const facts = PERSON_NAME_FACTS_SQL('g.holder') + ' AS name_facts';
  assert.ok(CREDIT_SELECTION_SQL.includes(facts));
  const broken = {DB: d1Standin(file, {rewrite: text => text.split(facts).join("'{bad' AS name_facts")})};
  await assert.rejects(() => catalogCanonicalFilmFromD1(broken, '400'), error => error.code === 'canonical_read_unavailable');

  // ---- 3. bounded: a probe at its bound is partial though grouping leaves fewer Persons; a full legacy probe hides later-rank rows ----
  const tiny = select(file, 1).filter(row => row.role === 'actor');
  assert.deepEqual(tiny.map(row => [row.person_id, Number(row.probe_full)]), [[H, 0]], `at most limit holders; ${CREDIT_RAW_FACTOR} raw rows per rank are not reached by 3 legacy and 2 tmdb rows`);
  exec(file, `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${FILM}','${S}','${S}','actor','legacy',3,NULL,NULL,'${AT}');`);
  const full = select(file, 1).filter(row => row.role === 'actor');
  assert.deepEqual(full.map(row => [row.person_id, Number(row.probe_full)]), [[H, 1]], 'the legacy probe is full: the served row is marked full');
  assert.deepEqual(select(file, 2).filter(row => row.role === 'actor').map(row => row.person_id), [H, B], 'legacy contributions precede every later-rank row');
  const cap = 200, extra = cap * CREDIT_RAW_FACTOR + CREDIT_RAW_FACTOR;
  exec(file, Array.from({length: extra}, (_, i) => `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${FILM}','${H}','${H}','actor','tmdb',${100 + i},NULL,NULL,'${AT}');`).join(''));
  const big = await page(file);
  assert.deepEqual(big.actors.map(item => item.id), ['tmdb_actor/190', 'tmdb_actor/191', 'tmdb_actor/192'], 'hundreds of contributions of one holder are still one credit');
  assert.equal(big.creditsPartial, true, 'a raw probe past its bound is partial even with three Persons');

  // ---- 4. rollback: the legacy rows and names again ----
  mode(file, 'legacy');
  assert.deepEqual((await page(file)).actors, film.actors, 'the rollback serves exactly the legacy page');
  fs.rmSync(file, {force: true});
}

// ---- 5. the statement: unchanged parameters, a SELECT, both representations behind indexed per-rank probes ----
{
  assert.equal((CREDIT_SELECTION_SQL.match(/\?/g) || []).length, 4, 'the parameters are unchanged');
  assert.ok(/^\s*SELECT/i.test(CREDIT_SELECTION_SQL));
  const file = world();
  const plan = sqliteSync([file], {input: 'EXPLAIN QUERY PLAN ' + CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT '${FILM}',10,'${FILM}',10`) + ';', encoding: 'utf8'}).stdout.split('\n').map(line => line.replace(/^[\s|`-]+/, '').trim());
  assert.equal(plan.filter(line => /^SEARCH film_person_credit_record USING INDEX film_person_credit_record_by_film \(film_id=\? AND role=\?\)/.test(line)).length, 4, 'two ranks x two roles, each an indexed range probe\n' + plan.join('\n'));
  assert.ok(!plan.some(line => /^SCAN (film_person_credit_record|film_person_credit|person_record|person)\b/.test(line)), 'no base table is scanned\n' + plan.join('\n'));
  fs.rmSync(file, {force: true});
}
// ---- 6. one order through probe, dedup and result: ties at the probe boundary (decision 1: rank, ordinal, record id; source breaks a tie of one record) ----
{
  const file = world();
  exec(file, 'DELETE FROM film_person_credit_record;');
  const ids = Array.from({length: 6}, (_, i) => 'person:tmdb_actor/t' + i);
  exec(file, ids.map(id => `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${id.slice(7)}',1,'${AT}');INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${id}','${id}','tmdb','${AT}','${AT}');`).join('')
    // five non-legacy rows tied at ordinal 0 (records t0..t3 from source z, t4 from source a) and one record with two sources at one ordinal
    + ids.slice(0, 4).map(id => `INSERT INTO film_person_credit_record VALUES ('${FILM}','${id}','${id}','actor','z',0,NULL,NULL,'${AT}');`).join('')
    + `INSERT INTO film_person_credit_record VALUES ('${FILM}','${ids[4]}','${ids[4]}','actor','a',0,NULL,NULL,'${AT}');`
    + `INSERT INTO film_person_credit_record VALUES ('${FILM}','${ids[5]}','${ids[5]}','actor','b',1,NULL,NULL,'${AT}'),('${FILM}','${ids[5]}','${ids[5]}','actor','a',1,NULL,NULL,'${AT}');`);
  mode(file, 'canonical');
  const all = sql(file, `SELECT record_id,source,source_ordinal,CASE WHEN source='legacy' THEN 0 ELSE 1 END AS sr FROM film_person_credit_record WHERE film_id='${FILM}' AND role='actor'`);
  const cmp = (a, b) => a.sr - b.sr || a.source_ordinal - b.source_ordinal || (a.record_id < b.record_id ? -1 : a.record_id > b.record_id ? 1 : 0) || (a.source < b.source ? -1 : a.source > b.source ? 1 : 0);
  const effective = [...new Set(all.sort(cmp).map(row => row.record_id))];
  for (let limit = 1; limit <= 7; limit++) {
    const rows = select(file, limit).filter(row => row.role === 'actor');
    assert.deepEqual(rows.map(row => row.person_id), effective.slice(0, Math.min(limit, effective.length)), 'limit ' + limit + ': the returned prefix is the prefix of the full decision 1 order');
    assert.deepEqual(rows.map(row => Number(row.ordinal)), rows.map((_, i) => i));
  }
  fs.rmSync(file, {force: true});
}

// ---- 7. the real writers after the flip: a credit written by mutateFilm in canonical mode is served, and the rollback serves it from the legacy rows ----
{
  const file = migrated();
  exec(file, `UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;`);
  const rev = (kind, id) => Number(Object.values(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='${kind}' AND id='${id}'),0) AS r`)[0])[0]);
  const writePerson = (id, name) => mutatePerson({DB: d1Standin(file)}, {id, expectedRevision: rev('person', id), at: AT, person: {contractVersion: 1, roleId: id.slice(7), externalIds: [{scheme: 'tmdb_person', value: id.split('/')[1], trusted: true}], aliases: [{kind: 'name', value: name}]}});
  const writeCredits = credits => mutateFilm({DB: d1Standin(file)}, {id: 'film:tmdb:1', expectedRevision: rev('film', 'film:tmdb:1'), at: AT, film: {contractVersion: 1, canonicalIdentity: 'tmdb:1', originalTitle: 'F', externalIds: [], aliases: []}, credits});
  const pick = () => sql(file, CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT 'film:tmdb:1',10,'film:tmdb:1',10`)).map(row => [row.role, row.person_id]);
  const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', TB = 'person:tmdb_actor/191', TC = 'person:tmdb_actor/192';
  await writePerson(TA, 'Clint Eastwood'); await writePerson(TD, 'Clint Eastwood'); await writePerson(TB, 'Gene Hackman');
  await writeCredits({upsert: [{personId: TD, role: 'director', ordinal: 0}, {personId: TA, role: 'actor', ordinal: 0}, {personId: TB, role: 'actor', ordinal: 1}]});
  assert.deepEqual(pick(), [['director', TD], ['actor', TA], ['actor', TB]], 'legacy mode: the legacy ids');
  mode(file, 'canonical');
  assert.deepEqual(pick(), [['director', TA], ['actor', TA], ['actor', TB]], 'canonical mode: the director record is served under its holder');
  await writePerson(TC, 'Morgan Freeman');
  await writeCredits({upsert: [{personId: TC, role: 'actor', ordinal: 2}]});
  assert.deepEqual(pick().at(-1), ['actor', TC], 'a credit written by the real writer after the flip is served');
  mode(file, 'legacy');
  assert.deepEqual(pick(), [['director', TD], ['actor', TA], ['actor', TB], ['actor', TC]], 'the rollback serves the legacy rows, the post-flip credit included');
  fs.rmSync(file, {force: true});
}
// ---- 8. the staged rank index: every rank probe is a bounded seek, measured as VM steps over skewed sources and large duplicate groups ----
{
  const RANK_INDEX = fs.readFileSync('migrations/staged/film-person-credit-record-rank.sql', 'utf8');
  const steps = (file, limit) => { const r = sqliteSync([file], {input: '.stats vmstep\n' + CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT '${FILM}',${limit},'${FILM}',${limit}`) + ';\n', encoding: 'utf8', maxBuffer: 1 << 28}); const m = /VM-steps: (\d+)/.exec(String(r.stdout)); assert.ok(m, 'the sqlite3 shell reports VM steps'); return Number(m[1]); };
  const castOf = (rows, source) => {
    const file = world();
    exec(file, RANK_INDEX);
    mode(file, 'canonical');
    // one holder's large duplicate group of one source: the other rank's probe finds nothing, the own rank's probe finds a huge group
    exec(file, 'WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<' + (rows - 1) + `) INSERT INTO film_person_credit_record SELECT '${FILM}','${H}','${H}','actor','${source}',1000+i,NULL,NULL,'${AT}' FROM n;`);
    return file;
  };
  {
    // without the index the result is the same but the empty rank's probe walks the range: the index is what bounds the work
    const unindexed = rows => { const file = castOf(rows, 'legacy'); exec(file, 'DROP INDEX film_person_credit_record_by_rank;'); return file; };
    const small = unindexed(200), large = unindexed(20000);
    assert.ok(steps(large, 11) > steps(small, 11) * 5, 'without the rank index the work grows with the cast');
    assert.deepEqual(select(large, 11), select(castOf(20000, 'legacy'), 11), 'the index changes the work, not the result');
    fs.rmSync(small, {force: true}); fs.rmSync(large, {force: true});
  }
  for (const source of ['legacy', 'tmdb']) {
    const small = castOf(200, source), large = castOf(20000, source);
    const a = steps(small, 11), b = steps(large, 11);
    assert.ok(b <= a * 1.2 + 500, `${source}-skewed cast: the work does not grow with the stored cast (${a} VM steps at 200 rows, ${b} at 20000)`);
    const served = select(large, 11).filter(row => row.role === 'actor');
    assert.deepEqual(served.map(row => [row.person_id, Number(row.probe_full)]), source === 'legacy' ? [[H, 1], [B, 1]] : [[H, 1], [B, 1], [S, 1]], 'the decision 1 order; a full legacy probe hides the later-rank row; both are partial');
    const plan = sqliteSync([large], {input: 'EXPLAIN QUERY PLAN ' + CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT '${FILM}',11,'${FILM}',11`) + ';', encoding: 'utf8'}).stdout;
    assert.equal((plan.match(/SEARCH film_person_credit_record USING (COVERING )?INDEX film_person_credit_record_by_rank \(film_id=\? AND role=\? AND <expr>=\?\)/g) || []).length, 4, 'each rank probe seeks its rank\n' + plan);
    fs.rmSync(small, {force: true}); fs.rmSync(large, {force: true});
  }
  {
    const sparse = castOf(1, 'tmdb');
    const plan = sqliteSync([sparse], {input: 'EXPLAIN QUERY PLAN ' + CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT '${FILM}',11,'${FILM}',11`) + ';', encoding: 'utf8'}).stdout;
    assert.equal((plan.match(/SEARCH film_person_credit_record USING (COVERING )?INDEX film_person_credit_record_by_rank \(film_id=\? AND role=\? AND <expr>=\?\)/g) || []).length, 4, 'a sparse cast still seeks each rank\n' + plan);
    const dense = (rows) => {
      const file = world();
      exec(file, RANK_INDEX);
      mode(file, 'canonical');
      exec(file, 'WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<' + (rows - 1) + `) INSERT INTO film_person_credit_record SELECT '${FILM}','${H}','${H}','actor',CASE WHEN i%2=0 THEN 'legacy' ELSE 'tmdb' END,1000+i,NULL,NULL,'${AT}' FROM n;`);
      return file;
    };
    const small = dense(200), large = dense(20000);
    const a = steps(sparse, 11), b = steps(small, 11), c = steps(large, 11);
    assert.ok(c <= b * 1.2 + 500, `dense cast: the work does not grow with both ranks filled (${b} VM steps at 200 rows, ${c} at 20000; sparse ${a})`);
    fs.rmSync(sparse, {force: true}); fs.rmSync(small, {force: true}); fs.rmSync(large, {force: true});
  }
}
// ---- 9. the inactive representation reads nothing, WITHOUT the staged index: legacy mode over a large shadow cast, canonical mode over a large legacy cast ----
{
  const steps = (file, limit) => { const r = sqliteSync([file], {input: '.stats vmstep\n' + CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT '${FILM}',${limit},'${FILM}',${limit}`) + ';\n', encoding: 'utf8', maxBuffer: 1 << 28}); const m = /VM-steps: (\d+)/.exec(String(r.stdout)); assert.ok(m); return Number(m[1]); };
  const shadowCast = rows => { const file = world(); exec(file, 'WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<' + (rows - 1) + `) INSERT INTO film_person_credit_record SELECT '${FILM}','${H}','${H}','actor','legacy',1000+i,NULL,NULL,'${AT}' FROM n;`); return file; };
  const legacyCast = rows => { const file = world(); exec(file, 'WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<' + (rows - 1) + `) INSERT INTO person (id,role_id,contract_version,updated_at) SELECT 'person:actor/x'||i,'actor/x'||i,1,'${AT}' FROM n;`
    + 'WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<' + (rows - 1) + `) INSERT INTO film_person_credit (film_id,person_id,role,ordinal) SELECT '${FILM}','person:actor/x'||i,'actor',1000+i FROM n;`); mode(file, 'canonical'); return file; };
  for (const [name, build] of [['legacy mode, shadow cast', shadowCast], ['canonical mode, legacy cast', legacyCast]]) {
    const small = build(200), large = build(20000);
    assert.equal(sql(large, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name='film_person_credit_record_by_rank'")[0].n, 0, 'the staged index is not installed');
    const a = steps(small, 11), b = steps(large, 11);
    assert.ok(b <= a * 1.2 + 500, `${name}: the inactive branch reads nothing (${a} VM steps at 200 rows, ${b} at 20000)`);
    fs.rmSync(small, {force: true}); fs.rmSync(large, {force: true});
  }
}
console.log('canonical person credit reader mode: legacy unchanged, canonical effective credits named by the shared policy, bounded partial, rollback: ok');
