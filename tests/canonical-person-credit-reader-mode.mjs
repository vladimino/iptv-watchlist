// AIR-764 (ADR 0236 decisions 9 and 11.6): the shared credit selection follows canonical_person_authority in the same statement. Legacy mode serves the legacy credit
// rows exactly as before; canonical mode serves the record-keyed credits under each record's current holder (one row per Person and role, the surviving id, its name);
// a rollback of the mode serves the legacy rows again, including credits written after the flip. Offline: scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm, mutatePerson} from '../src/canonical-mutations.js';
import {CREDIT_SELECTION_SQL} from '../src/film-person-authority.js';

const AT = '2026-12-05T10:00:00.000Z';
const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', TB = 'person:tmdb_actor/191', FILM = 'film:tmdb:1';
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const one = (file, text) => Object.values(sql(file, text)[0] || {})[0];
const rev = (file, kind, id) => Number(one(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='${kind}' AND id='${id}'),0)`));
const nativeKey = id => ({scheme: 'tmdb_person', value: id.split('/')[1], trusted: true});
const writePerson = (file, id, name) => mutatePerson({DB: d1Standin(file)}, {id, expectedRevision: rev(file, 'person', id), at: AT, person: {contractVersion: 1, roleId: id.slice(7), externalIds: [nativeKey(id)], aliases: [{kind: 'name', value: name}]}});
const writeCredits = (file, credits) => mutateFilm({DB: d1Standin(file)}, {id: FILM, expectedRevision: rev(file, 'film', FILM), at: AT, film: {contractVersion: 1, canonicalIdentity: 'tmdb:1', originalTitle: 'F', externalIds: [], aliases: []}, credits});
const select = (file, limit = 10) => sql(file, CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT '${FILM}',${limit},'${FILM}',${limit}`));
const mode = (file, value) => exec(file, `UPDATE canonical_person_authority SET mode='${value}',generation=generation+1 WHERE id=1;`);
const view = rows => rows.map(row => [row.role, row.person_id, row.name]);

const file = migrated();
exec(file, `UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;`);
await writePerson(file, TA, 'Clint Eastwood');
await writePerson(file, TD, 'Clint Eastwood');
await writePerson(file, TB, 'Gene Hackman');
assert.equal(one(file, `SELECT person_id FROM person_record WHERE record_id='${TD}'`), TA, 'the director record of one TMDB id is held by the actor record holder');
await writeCredits(file, {upsert: [{personId: TD, role: 'director', ordinal: 0}, {personId: TA, role: 'actor', ordinal: 0}, {personId: TB, role: 'actor', ordinal: 1}]});

// legacy: the legacy rows and ids, unchanged in shape
assert.equal(one(file, 'SELECT mode FROM canonical_person_authority WHERE id=1'), 'legacy');
const legacy = select(file);
assert.deepEqual(view(legacy), [['director', TD, 'Clint Eastwood'], ['actor', TA, 'Clint Eastwood'], ['actor', TB, 'Gene Hackman']]);
assert.deepEqual(legacy.map(row => row.role_id), ['tmdb_director/190', 'tmdb_actor/190', 'tmdb_actor/191']);
assert.ok(legacy.every(row => Number(row.probe_rows) >= 1));

// canonical: the director credit is served under the holder of its record, one Person per role
mode(file, 'canonical');
const canonical = select(file);
assert.deepEqual(view(canonical), [['director', TA, 'Clint Eastwood'], ['actor', TA, 'Clint Eastwood'], ['actor', TB, 'Gene Hackman']]);
assert.deepEqual(canonical.map(row => row.role_id), ['tmdb_actor/190', 'tmdb_actor/190', 'tmdb_actor/191']);

// a probe cut by the budget is reported through probe_rows, even when grouping leaves fewer Persons than the budget
const cut = select(file, 1);
assert.deepEqual(cut.filter(row => row.role === 'actor').map(row => Number(row.probe_rows)), [1]);
assert.equal(select(file, 2).filter(row => row.role === 'actor').length, 2);

// a credit written after the flip is present in both shapes; a rollback serves the legacy rows again
const TC = 'person:tmdb_actor/192';
await writePerson(file, TC, 'Morgan Freeman');
await writeCredits(file, {upsert: [{personId: TC, role: 'actor', ordinal: 2}]});
assert.deepEqual(view(select(file)).at(-1), ['actor', TC, 'Morgan Freeman'], 'canonical serves the post-flip credit');
mode(file, 'legacy');
assert.deepEqual(view(select(file)), [['director', TD, 'Clint Eastwood'], ['actor', TA, 'Clint Eastwood'], ['actor', TB, 'Gene Hackman'], ['actor', TC, 'Morgan Freeman']], 'the rollback serves the legacy rows, the post-flip credit included');

// one statement: the mode and the rows are read together (no separate mode read a flip could interleave with)
assert.equal((CREDIT_SELECTION_SQL.match(/\?/g) || []).length, 4, 'the parameters are unchanged');
assert.ok(/^\s*SELECT/i.test(CREDIT_SELECTION_SQL));
fs.rmSync(file, {force: true});
console.log('canonical person credit reader mode: legacy rows in legacy mode, holders in canonical mode, rollback restores legacy reads: ok');
