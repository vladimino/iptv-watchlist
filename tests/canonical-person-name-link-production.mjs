// AIR-1013: the operator of the name link over already enriched Films, on the real migration chain and writers, modelled on
// TMDB movie 31017. Injected Letterboxd and TMDB responses; no Cloudflare, TMDB, Letterboxd or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {tools, movie, upstream, lbPage} from './catalog-enrichment-fixtures.mjs';
import {mutateFilm, mutatePerson} from '../src/canonical-mutations.js';
import {rejectKeyRow, splitPerson} from '../src/canonical-person-membership.js';
import * as Op from '../scripts/canonical-person-name-link-production.mjs';

const AT = '2026-12-23T10:00:00.000Z';
const FILM = 'film:1k3g';
const LA = 'person:actor/kiefer-sutherland', TA = 'person:tmdb_actor/2628';
const chain = migrated();
let copies = 0;
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
const one = (file, text) => Object.values(sql(file, text)[0] || {})[0];
const rev = (file, kind, id) => Number(one(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='${kind}' AND id='${id}'),0)`));
const holder = (file, record) => one(file, `SELECT person_id FROM person_record WHERE record_id='${record}'`);
const TABLES = ['person', 'person_record', 'person_record_external_id', 'person_record_alias', 'person_redirect', 'person_merge', 'person_merge_member', 'person_key_claim', 'canonical_revision', 'film_person_credit_record', 'catalog_enrichment_state', 'upstream_cooldown'];
const dump = file => JSON.stringify(TABLES.map(table => sql(file, 'SELECT * FROM ' + table + ' ORDER BY 1,2,3')));

// Both Persons of one human exist; the Film's credits are the Letterboxd ones. `stored`: D1 holds a name and a `complete` credits row.
async function world({stored = false} = {}) {
  const file = chain.replace(/\.sqlite$/, '-op' + (copies++) + '.sqlite');
  fs.copyFileSync(chain, file);
  exec(file, `
    UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
    UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1;
    INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',1,'tmdb:31017','Dark City','${AT}');
    INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${FILM}','tmdb','31017',1,0,NULL),('${FILM}','letterboxd','abc',1,0,NULL);`);
  const env = {DB: d1Standin(file)};
  const person = (id, aliases = []) => mutatePerson(env, {id, expectedRevision: rev(file, 'person', id), at: AT, person: {contractVersion: 1, roleId: id.slice(7), aliases}});
  await person(LA, stored ? [{kind: 'name', value: 'Kiefer Sutherland', fill: true}] : []);
  await person(TA);
  await mutateFilm(env, {id: FILM, expectedRevision: rev(file, 'film', FILM), at: AT, film: {contractVersion: 1, canonicalIdentity: 'tmdb:31017', originalTitle: 'Dark City', externalIds: [], aliases: []}, credits: {upsert: [{personId: LA, role: 'actor'}]}});
  if (stored) exec(file, `INSERT INTO catalog_enrichment_state (film_id,part,source,slot,status,due_since,updated_at) VALUES ('${FILM}','credits','letterboxd',0,'complete','${AT}','${AT}');`);
  return file;
}
const PAGE = lbPage({tmdb: ['31017'], actors: [{name: 'Kiefer Sutherland', url: '/actor/kiefer-sutherland/'}]});
const TM = movie({id: 31017, credits: {cast: [{id: 2628, name: 'Кифер Сазерленд', original_name: 'Kiefer Sutherland', order: 0}], crew: [{id: 9, name: 'Alex Proyas', original_name: 'Alex Proyas', job: 'Director'}]}});
const sources = (over = {}) => upstream({lb: PAGE, tm: TM, ...over});
const argv = (...args) => ['node', 'op', '--target', 'iptv', ...args];
const applyArgs = ['--apply', '--confirm', 'apply', '--at', AT, '--operator-sha256', Op.operatorSha256(), '--limit', '10'];
const run = (file, args, fetchImpl = sources()) => Op.runNameLinkProduction({argv: argv(...args), env: {TMDB_API_READ_ACCESS_TOKEN: 't'}, fetchImpl, deps: {binding: d1Standin(file), tools, sleep: async () => {}}});
const letterboxdCalls = impl => impl.calls.filter(url => !url.includes('themoviedb')).length;

// ---- arguments and pins ----
for (const bad of [['--apply'], ['--dry-run', '--apply'], ['--dry-run', '--at', AT], applyArgs.slice(0, -2), [...applyArgs.slice(0, -1), '201']]) assert.throws(() => Op.parseArgs(argv(...bad)), error => error.exit === 2, JSON.stringify(bad));
assert.throws(() => Op.parseArgs(['node', 'op', '--dry-run']), error => error.reason === 'target_required');
{
  const file = await world();
  const wrong = applyArgs.map(value => (value === Op.operatorSha256() ? 'a'.repeat(64) : value));
  assert.equal((await run(file, wrong)).result.reason, 'operator_sha256_mismatch');
}

// ---- dry run writes nothing; apply gives one Person; replay is a no-op ----
{
  const file = await world();
  const before = dump(file);
  const dry = await run(file, ['--dry-run']);
  assert.equal(dry.exit, 0, JSON.stringify(dry.result));
  assert.equal(dry.result.complete, true);
  assert.deepEqual(dry.result.films[0].writable, [{slug: 'kiefer-sutherland', tmdbId: '2628'}], JSON.stringify(dry.result));
  assert.deepEqual([dry.result.totals.films, dry.result.totals.fetched, dry.result.totals.writablePairs], [1, 1, 1]);
  assert.equal(dump(file), before, 'the dry run wrote nothing');
  const applied = await run(file, applyArgs);
  assert.equal(applied.exit, 0, JSON.stringify(applied.result));
  assert.deepEqual([applied.result.totals.linked, applied.result.films[0].readback], [1, 'ok']);
  assert.equal(holder(file, TA), holder(file, LA));
  const after = dump(file);
  const again = await run(file, applyArgs);
  assert.deepEqual([again.exit, again.result.totals.linked, again.result.totals.already], [0, 0, 1], JSON.stringify(again.result));
  assert.equal(dump(file), after, 'replay wrote nothing');
  const resumed = await run(file, ['--dry-run', '--after', FILM]);
  assert.deepEqual([resumed.result.totals.films, resumed.result.complete], [0, true]);
}

// ---- D1 is never the credit list: a `complete` row with a name-only gap still fetches the page, and the slugless namesake blocks the pair ----
{
  const file = await world({stored: true});
  exec(file, `UPDATE catalog_enrichment_state SET gaps_json='[{"gap":"name_only_credit","name":"Kiefer Sutherland"}]' WHERE film_id='${FILM}'`);
  const before = dump(file);
  const impl = sources({lb: lbPage({tmdb: ['31017'], actors: [{name: 'Kiefer Sutherland', url: '/actor/kiefer-sutherland/'}, {name: 'Kiefer Sutherland'}]})});
  const out = await run(file, applyArgs, impl);
  assert.deepEqual([out.exit, out.result.totals.linked, out.result.totals.ambiguous, letterboxdCalls(impl)], [0, 0, 1, 2], JSON.stringify(out.result));
  assert.equal(dump(file), before);
}

// ---- a thrown D1 error stops with the report kept and the cursor before the Film ----
{
  const file = await world();
  const db = d1Standin(file);
  const binding = {...db, prepare: text => { if (text.includes('FROM film_external_id WHERE film_id=? AND scheme IN')) throw new Error('D1 down'); return db.prepare(text); }, batch: list => db.batch(list)};
  const out = await Op.runNameLinkProduction({argv: argv(...applyArgs), env: {TMDB_API_READ_ACCESS_TOKEN: 't'}, fetchImpl: sources(), deps: {binding, tools, sleep: async () => {}}});
  assert.deepEqual([out.exit, out.result.stopped.filmId, out.result.next, out.result.films], [3, FILM, '', []], JSON.stringify(out.result));
}

// ---- so does a failure while picking the next Film ----
{
  const file = await world();
  const db = d1Standin(file);
  let picks = 0;
  const binding = {...db, prepare: text => { if (text.startsWith('SELECT c.film_id FROM film_person_credit_record') && ++picks === 2) throw new Error('D1 down'); return db.prepare(text); }, batch: list => db.batch(list)};
  const out = await Op.runNameLinkProduction({argv: argv(...applyArgs), env: {TMDB_API_READ_ACCESS_TOKEN: 't'}, fetchImpl: sources(), deps: {binding, tools, sleep: async () => {}}});
  assert.deepEqual([out.exit, out.result.stopped.filmId, out.result.next, out.result.films.length], [3, null, FILM, 1], JSON.stringify(out.result));
}

// ---- a split pair and a rejected pair are left alone ----
for (const [reason, undo] of [
  ['split', file => splitPerson({DB: d1Standin(file)}, {splitId: 'split:1', personId: LA, expectedRevision: rev(file, 'person', LA), separate: [TA], at: AT})],
  ['rejected', async file => {
    await splitPerson({DB: d1Standin(file)}, {splitId: 'split:1', personId: LA, expectedRevision: rev(file, 'person', LA), separate: [TA], at: AT});
    await rejectKeyRow({DB: d1Standin(file)}, {scheme: 'tmdb_person', value: '2628', recordId: LA, source: 'owner', observedAt: AT, expectedRevisions: {[LA]: rev(file, 'person', LA)}, at: AT});
  }],
]) {
  const file = await world();
  await run(file, applyArgs);
  await undo(file);
  const before = dump(file);
  const out = await run(file, applyArgs);
  assert.equal(out.result.films[0].conflicts[0].reason, reason, JSON.stringify(out.result));
  assert.equal(dump(file), before, reason + ' pair untouched');
}

// ---- a Letterboxd challenge stops the run: no retry, no TMDB request, no Person write, the cursor stays before the Film ----
{
  const file = await world();
  const before = dump(file);
  const impl = sources({lb: '<html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/x.js"></script></body></html>'});
  const out = await run(file, applyArgs, impl);
  assert.equal(out.exit, 3, JSON.stringify(out.result));
  assert.deepEqual([out.result.stopped.reason, out.result.next, out.result.complete], ['challenge', '', false]);
  assert.equal(impl.calls.filter(url => url.includes('themoviedb')).length, 0);
  assert.equal(letterboxdCalls(impl), 2, 'the redirect and the page, once');
  assert.equal(dump(file), before);
}
console.log('canonical person name link operator ok');
