// AIR-1311: the query plans of the name link backlog, of the link's dismissal and TMDB-id checks and of «Возможные дубли», on the migrated schema without ANALYZE statistics, as D1 has none.
// The first backlog query read every `tmdb_person` id once per stored credit (`person_record_external_id_by_key (scheme=?)`), and every production run failed.
// Every statement the real code sends is captured and explained. Offline: the real migration chain and writers. No Cloudflare, TMDB or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {reindex, exec} from './support/person-search-fixture.mjs';
import {duplicatesWorld} from './support/person-duplicates-fixture.mjs';
import {mutateFilm, mutatePerson} from '../src/canonical-mutations.js';
import {readAdminLivePersonDuplicates} from '../src/admin-live-reader.js';
import {advanceNameLinkBacklog, failureMessage} from '../src/person-name-link-backlog.js';
import {mergeDuplicatePeople} from '../src/person-duplicate-sweep.js';
import {twoRulesWorld} from './support/person-two-rules-fixture.mjs';
import {russianNameWorld} from './support/person-russian-name-fixture.mjs';

const AT = '2026-12-22T10:00:00.000Z';
const chain = migrated();
let copies = 0;
const seen = new Set();
const hooks = {onQuery: text => { seen.add(text); }, onBatch: async statements => { for (const item of statements) seen.add(item.text); }};
const JL = 'person:actor/jet-li', JT = 'person:tmdb_actor/1336', NAMESAKE = 'person:tmdb_actor/999';

// One Letterboxd credit to link on a movie (or TV) Film, its TMDB record elsewhere, and a namesake with another TMDB id.
async function world(scheme) {
  const file = chain.replace(/\.sqlite$/, '-bp' + (copies++) + '.sqlite');
  fs.copyFileSync(chain, file);
  exec(file, `
    UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
    UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1;
    INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:a',1,'tmdb:79','A','${AT}'),('film:b',1,'tmdb:5','B','${AT}');
    INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:a','${scheme}','79',1,0),('film:b','tmdb','5',1,0);`);
  const env = {DB: d1Standin(file)};
  for (const [id, name] of [[JL, 'Jet Li'], [JT, 'Li Lianjie'], [NAMESAKE, 'Jet Li']]) await mutatePerson(env, {id, expectedRevision: 0, at: AT, person: {contractVersion: 1, roleId: id.slice(7), aliases: [{kind: 'name', value: name}]}});
  let revision = 0;
  for (const [film, identity, people] of [['film:a', 'tmdb:79', [JL]], ['film:b', 'tmdb:5', [JT, NAMESAKE]]]) {
    revision = Number(env.DB.sql(`SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id='${film}'),0) AS n`)[0].n);
    await mutateFilm(env, {id: film, expectedRevision: revision, at: AT, film: {contractVersion: 1, canonicalIdentity: identity, originalTitle: 'F', externalIds: [], aliases: []}, credits: {upsert: people.map(personId => ({personId, role: 'actor'}))}});
  }
  await reindex(file, [JL, JT, NAMESAKE]);
  exec(file, "INSERT OR REPLACE INTO person_search_state (id,state) VALUES (1,'open');");
  return file;
}

const cast = [{id: 1336, name: 'Jet Li', original_name: '李连杰', order: 0, roles: [{character: 'x'}]}];
const tmdb = async url => new Response(JSON.stringify(String(url).includes('/tv/') ? {id: 79, aggregate_credits: {cast, crew: []}, credits: {cast, crew: []}} : {id: 79, cast, crew: []}), {status: 200, headers: {'content-type': 'application/json'}});
const log = console.log;
console.log = () => {};
try {
  for (const scheme of ['tmdb', 'tmdb_tv']) {
    const file = await world(scheme);
    for (const mode of ['preview', 'on']) {
      const out = await advanceNameLinkBacklog({DB: d1Standin(file, hooks), PERSON_NAME_LINK_ENGLISH: mode}, {now: Date.parse(AT), fetchImpl: tmdb});
      assert.equal(out.state, 'done', scheme + ' ' + mode);
    }
  }
  // AIR-1311: the hourly merge with the no-Film rule, its reads and the writer's proof
  const merged = await mergeDuplicatePeople({DB: d1Standin(await twoRulesWorld(), hooks), PERSON_AUTO_MERGE: 'on'});
  assert.ok(merged.merged >= 1, JSON.stringify(merged));
  // AIR-1311: the Russian-name rule and one TMDB id on two People, with the full read of a new rule version
  const russian = await mergeDuplicatePeople({DB: d1Standin(await russianNameWorld(), hooks), PERSON_AUTO_MERGE: 'on'});
  assert.ok(russian.merged >= 6 && !russian.failed, JSON.stringify(russian));
} finally { console.log = log; }
const duplicates = await readAdminLivePersonDuplicates({DB: d1Standin(await duplicatesWorld(), hooks)});
assert.ok(duplicates.pairs.length, 'the duplicates queue read its facts');

// the statements the plans are about were really captured
const statements = [...seen].filter(text => !/^\s*PRAGMA/i.test(text));
for (const [what, part] of [['the backlog credits', 'AS unlinked FROM json_each'], ['the TMDB ids of the namesakes', 'SELECT r.person_id AS person_id,e.value AS value FROM json_each'],
  ['the TV anchor', "scheme='tmdb_tv' AND trusted=1"], ['the holders of a TMDB id', 'SELECT e.value,r.person_id FROM person_record_external_id'],
  ['the dismissals read', 'CROSS JOIN person_duplicate_dismissal'], ['the dismissal guard of the merge', 'FROM person_duplicate_dismissal d JOIN json_each'],
  ['the TMDB id guard of the merge', "AND scheme='tmdb_person' AND trusted=1 AND conflicting=0 AND value<>"], ['the duplicate facts', 'e.conflicting AS conflicting FROM json_each'],
  ['the holders of a name who have a Film', 'CROSS JOIN person_search_term t ON'],
  ['the claims held elsewhere', 'WHERE e.record_id>='], ['the TMDB spellings', "WHERE r.record_id GLOB 'person:tmdb_*'"], ['the holders of a spelling', 'SELECT t.term AS term,t.person_id AS person_id FROM json_each'],
  ['the Films and roles of the namesakes', 'c.film_id AS film_id,c.role AS role FROM json_each'], ['the third-namesake guard of the merge', 'CROSS JOIN film_person_credit_record c ON c.person_id=t.person_id WHERE t.person_id NOT IN'],
  ['the no-Film guard of the merge', 'NOT EXISTS (SELECT 1 FROM film_person_credit_record WHERE person_id='], ['the one-holder guard of the merge', 'COUNT(DISTINCT t.person_id) FROM person_search_term']]) {
  assert.ok(statements.some(text => text.includes(part)), 'captured: ' + what);
}

// Allowed scans: bound lists, materialized results, the catalog, the one-row probes of the search index, and `s`, the owner's few TMDB retirement decisions.
const SCAN_OK = /^SCAN (?:\S+ VIRTUAL TABLE INDEX|(?:\d+ )?CONSTANT ROWS?|\d+-ROW VALUES CLAUSE|\(subquery-\d+\)|a$|kf$|s$|sqlite_master$|person_search_(?:term|sort) USING COVERING INDEX)/;
const schema = migrated();
const planOf = text => {
  const result = sqliteSync(['-bail', schema], {input: 'EXPLAIN QUERY PLAN ' + text + ';', encoding: 'utf8', maxBuffer: 1 << 26});
  assert.equal(result.status, 0, result.stderr);
  return String(result.stdout).split('\n').map(line => line.replace(/^[|`\-\s]+/, '').trim()).filter(line => line && line !== 'QUERY PLAN');
};
// Scans are judged on reads and on the guards (INSERT INTO film_person_cas); a newer SQLite also reports the foreign-key checks of the merge writer's plain INSERTs.
const reads = text => /^\s*(?:SELECT|WITH|INSERT INTO film_person_cas)\b/i.test(text);
for (const text of statements) {
  for (const line of planOf(text)) {
    assert.ok(!/\(scheme=\?\)/.test(line), 'an index is searched by a scheme alone: ' + line + '\n' + text);
    assert.ok(!reads(text) || !line.startsWith('SCAN ') || SCAN_OK.test(line), 'a full scan: ' + line + '\n' + text);
  }
}

assert.equal(failureMessage(new Error("D1_ERROR: D1 DB exceeded its CPU time limit and was reset.")), 'D1_ERROR: D1 DB exceeded its CPU time limit and was reset.');
assert.equal(failureMessage(new Error("bad 'Jet Li' for person:actor/jet-li, film:a at https://x.test/y?z")), 'bad ? for ?, ? at ?');
assert.equal(failureMessage(new Error('x'.repeat(500))).length, 200);
console.log('person name link backlog plans: ok');
