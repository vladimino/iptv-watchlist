// The set-based name facts of the programme cast (CANONICAL_CAST_FACTS_SQL + canonicalCastFacts) give exactly what the two correlated subqueries of the other readers give
// (PERSON_NAME_FACTS_SQL, PERSON_ORIGINAL_SQL), and read about half the rows on D1's own engine. Offline: scratch sqlite and the local D1 engine of workerd.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {workerdD1} from './support/workerd-d1.mjs';
import {CANONICAL_CAST_FACTS_SQL, PERSON_NAME_FACTS_SQL, PERSON_ORIGINAL_SQL, canonicalCastFacts} from '../src/film-person-authority.js';

const AT = '2026-12-28T00:00:00.000Z', TYPES = ['variant', 'legacy', 'credit', 'original'], SOURCES = ['tmdb', 'ai', 'wikidata'];
const q = value => "'" + String(value).replaceAll("'", "''") + "'";
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=OFF;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
function world(count, shape) {
  const file = migrated(), ids = [], seed = [`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`];
  for (let n = 0; n < count; n += 1) {
    const holder = 'person:tmdb_actor/' + n, {records, aliases, sources, dimension, scope, revision} = shape(n);
    ids.push(holder);
    const members = [holder, 'person:actor/ё' + n, 'person:tmdb_director/' + n].slice(0, records);
    if (!records) seed.push(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${holder}','${holder.slice(7)}',1,'${AT}');`);
    // inserted last record first: the order of the facts must not follow the insertion order
    for (const [at, record] of [...members.entries()].reverse()) {
      seed.push(`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${record}','${record.slice(7)}',1,'${AT}');`);
      seed.push(`INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${record}','${holder}','${record.includes('tmdb') ? 'tmdb' : 'letterboxd'}','${AT}','${AT}');`);
      for (let a = 0; a < aliases; a += 1) {
        const value = ((n + at + a) % 3 === 0 ? 'Имя "' : 'Name \\ ') + ((n + a * 7) % 10) + ' ' + a;
        seed.push(`INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('${record}','${holder}','${a === 4 ? 'other' : 'name'}',${q(value)},'s${a}','${TYPES[(n + a) % TYPES.length]}','${AT}');`);
      }
      for (const source of SOURCES.slice(0, sources)) {
        // none, the record itself, a fellow member, a foreign record, a null entry, not an array
        const scopes = [undefined, [record], [record, members[(at + 1) % members.length]], [record, 'person:actor/foreign'], [null], 'x'];
        const body = {n, source, ...(scopes[scope % scopes.length] === undefined ? {} : {scope: scopes[scope % scopes.length]})};
        seed.push(`INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('${record}','${source}','Имя ${n}','1',${q(JSON.stringify(body))},'r','${AT}','${AT}');`);
      }
      if (dimension) seed.push(`INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,provenance_json,updated_at) VALUES ('${record}','localization','${at ? 'provisional' : 'reviewed'}','ai','Имя ${at}',NULL,${at ? 'NULL' : q('{"a":"ё"}')},'${AT}');`);
    }
    if (revision) seed.push(`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${holder}',${1 + n % 5},'${AT}');`);
  }
  exec(file, seed.join('\n'));
  return {file, ids};
}
const BEFORE = `SELECT u.person_id AS person_id,p.role_id AS role_id,(SELECT revision FROM canonical_revision WHERE kind='person' AND id=u.person_id) AS holder_revision,${PERSON_NAME_FACTS_SQL('u.person_id')} AS name_facts,${PERSON_ORIGINAL_SQL('u.person_id')} AS original FROM (SELECT value AS person_id FROM json_each(?)) u CROSS JOIN person p ON p.id=u.person_id`;
const byId = rows => rows.map(row => [row.person_id, row.role_id, row.holder_revision ?? null, row.name_facts, row.original ?? null]).sort((a, b) => (a[0] < b[0] ? -1 : 1));

// every shape: no record, one to three records, no alias, several sources, dimensions, every scope form, no revision row; and an id that is no Person
const mixed = world(360, n => ({records: n % 4, aliases: n % 6, sources: Math.floor(n / 4) % 4, dimension: n % 3 === 0, scope: Math.floor(n / 2), revision: n % 7 !== 0}));
const bound = q(JSON.stringify([...mixed.ids, 'person:tmdb_actor/absent']));
const run = text => sql(mixed.file, text.replace('json_each(?)', `json_each(${bound})`));
const expected = byId(run(BEFORE)), got = byId(canonicalCastFacts(run(CANONICAL_CAST_FACTS_SQL)));
assert.equal(expected.length, mixed.ids.length);
assert.deepEqual(got, expected, 'the same facts and original, byte for byte');
assert.ok(expected.some(row => row[3].includes('",1]')) && expected.some(row => row[3].includes('",0]')), 'both answers of the scope check are covered');
assert.deepEqual(byId(canonicalCastFacts(run(CANONICAL_CAST_FACTS_SQL).reverse())), expected, 'the row order does not matter');

// the usual shape (one record, a few aliases, one scoped source): rows read on D1's engine
const usual = world(500, () => ({records: 1, aliases: 3, sources: 1, dimension: false, scope: 1, revision: true}));
const d1 = await workerdD1(usual.file);
try {
  const read = async text => { d1.take(); const rows = (await d1.DB.prepare(text).bind(JSON.stringify(usual.ids)).all()).results; return {rows, rowsRead: d1.take().rowsRead}; };
  const old = await read(BEFORE), fresh = await read(CANONICAL_CAST_FACTS_SQL);
  assert.deepEqual(byId(canonicalCastFacts(fresh.rows)), byId(old.rows));
  assert.ok(fresh.rowsRead <= usual.ids.length * 10 && fresh.rowsRead * 1.8 < old.rowsRead, `rows read ${old.rowsRead} -> ${fresh.rowsRead}`);
  console.log(`cast facts statement: same facts, rows read for ${usual.ids.length} Persons ${old.rowsRead} -> ${fresh.rowsRead}`);
} finally { await d1.close(); }
