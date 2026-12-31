// AIR-1311 (ADR 0276 amendment): the `en-US` name for a non-Latin `original_name`, the owner's «different» in the link, the duplicates rules and the backlog run.
// Offline: the real migration chain and the real writers, modelled on TMDB movie 79 (Hero). No Cloudflare, TMDB, model or production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm, mutatePerson} from '../src/canonical-mutations.js';
import {linkFilmCreditNames} from '../src/canonical-person-name-link.js';
import {writeRecordEvidence} from '../src/canonical-person-store.js';
import {matchCreditNames, needsEnglishNames, withEnglishNames} from '../src/domain/person-name-link.js';
import {judgeSameFilmName} from '../src/domain/canonical-person-membership.js';
import {advanceNameLinkBacklog, NAME_LINK_BACKLOG_PROJECTION, NAME_LINK_BACKLOG_RULE} from '../src/person-name-link-backlog.js';

const lb = (name, key, role = 'actor') => ({role, key, name});
const tm = (originalName, key, role = 'actor', englishName) => ({role, key, name: originalName, originalName, ...(englishName ? {englishName} : {})});

// ---- 0. the pure matcher and the originals judgment ----
{
  const pairs = input => matchCreditNames(input).pairs.map(pair => [pair.slug, pair.tmdbId]);
  const jet = {letterboxd: [lb('Jet Li', 'jet-li')], tmdb: [tm('李连杰', '1336')]};
  assert.deepEqual(pairs(jet), [], 'without the English name nothing matches');
  assert.equal(needsEnglishNames(jet), true);
  const named = {...jet, tmdb: withEnglishNames(jet.tmdb, [{key: '1336', name: 'Jet Li'}, {key: '1', name: 'Other'}])};
  assert.deepEqual(matchCreditNames(named).pairs.map(pair => pair.names), [{letterboxd: 'Jet Li', tmdb: '李连杰', tmdbEnglish: 'Jet Li'}]);
  assert.deepEqual(pairs({letterboxd: jet.letterboxd, tmdb: [tm('Li Yang', '5', 'actor', 'Jet Li')]}), [], 'a Latin original_name is never replaced by the English name');
  assert.deepEqual(pairs({letterboxd: jet.letterboxd, tmdb: [tm('李连杰', '1336', 'director', 'Jet Li')]}), [], 'the role must be the same');
  const two = matchCreditNames({letterboxd: jet.letterboxd, tmdb: [tm('李连杰', '1336', 'actor', 'Jet Li'), tm('Jet Li', '7')]});
  assert.deepEqual([two.pairs, two.ambiguous.map(item => item.tmdbIds)], [[], [['1336', '7']]], 'a namesake anywhere in the cast refuses');
  assert.equal(needsEnglishNames({letterboxd: [lb('Neo', 'neo')], tmdb: [tm('Neo', '1'), tm('李连杰', '2')]}), false, 'every name matched: no request');
  assert.equal(needsEnglishNames({letterboxd: jet.letterboxd, tmdb: [tm('Someone', '1')]}), false, 'nothing the English name could add');

  const person = (id, originals, keys) => ({id, names: ['jet li'], originals, films: ['film:a'], keys, rejected: [], split: false});
  const verdict = keys => judgeSameFilmName({persons: [person('a', ['jet li'], keys[0]), person('b', ['李连杰'], keys[1])]})[0].refused;
  const key = value => ({scheme: 'tmdb_person', value});
  assert.equal(verdict([[], [key('1336')]]), 'originals_differ');
  assert.equal(verdict([[key('1336')], [key('1336')]]), null, 'a pair the name link joined is not contradicted');
  assert.equal(verdict([[key('1')], [key('2')]]), 'keys_differ');
}

// ---- the world: real migrations, the Film and Person authorities open ----
const AT = '2026-12-22T10:00:00.000Z';
const chain = migrated();
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-nl' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const one = (file, text) => Object.values(sql(file, text)[0] || {})[0];
const envOf = (file, options) => ({DB: d1Standin(file, options)});
const rev = (file, kind, id) => Number(one(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='${kind}' AND id='${id}'),0)`));
const FILM = 'film:1k3g', OTHER = 'film:other';
const SLUG = 'kiefer-sutherland', ID = '2628';
const LA = 'person:actor/kiefer-sutherland', LD = 'person:director/kiefer-sutherland', TA = 'person:tmdb_actor/2628', TD = 'person:tmdb_director/2628';
const world = ({mode = 'canonical', anchor = '79'} = {}) => {
  const file = copyOf(chain);
  exec(file, `
    UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
    ${mode === 'canonical' ? "UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1;" : ''}
    INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',1,'tmdb:79','Dark City','${AT}'),('${OTHER}',1,'tmdb:5','Other','${AT}');
    INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${FILM}','tmdb','${anchor}',1,0,NULL),('${OTHER}','tmdb','5',1,0,NULL);`);
  return file;
};
// A Person as C1 creates one (no external ids; the credit writer follows).
const admit = (file, id, env = envOf(file)) => mutatePerson(env, {id, expectedRevision: rev(file, 'person', id), at: AT, person: {contractVersion: 1, roleId: id.slice(7)}});
const credit = (file, film, pairs) => mutateFilm(envOf(file), {id: film, expectedRevision: rev(file, 'film', film), at: AT, film: {contractVersion: 1, canonicalIdentity: film === FILM ? 'tmdb:79' : 'tmdb:5', originalTitle: 'F', externalIds: [], aliases: []}, credits: {upsert: pairs.map(([personId, role]) => ({personId, role}))}});
const addPerson = async (file, id, role = id.includes('director') ? 'director' : 'actor', film = FILM) => { await admit(file, id); await credit(file, film, [[id, role]]); };
const JL = 'person:actor/jet-li', JT = 'person:tmdb_actor/1336';
const holder = (file, record) => one(file, `SELECT person_id FROM person_record WHERE record_id='${record}'`);
const TABLES = ['person_record', 'person_record_external_id', 'person_redirect', 'person_merge', 'person_key_claim', 'canonical_revision'];
const dump = file => JSON.stringify(TABLES.map(table => sql(file, 'SELECT * FROM ' + table + ' ORDER BY 1,2,3')));
const pairWorld = async () => {
  const file = world();
  await mutatePerson(envOf(file), {id: JL, expectedRevision: 0, at: AT, person: {contractVersion: 1, roleId: 'actor/jet-li', aliases: [{kind: 'name', value: 'Jet Li'}]}});
  await credit(file, FILM, [[JL, 'actor']]);
  await addPerson(file, JT, 'actor', OTHER);
  return file;
};
const LB_LIST = [lb('Jet Li', 'jet-li')], CAST = [tm('李连杰', '1336', 'actor', 'Jet Li')];
const link = (file, env = envOf(file), extra = {}) => linkFilmCreditNames(env, {filmId: FILM, tmdbId: '79', letterboxd: LB_LIST, tmdb: CAST, at: AT, ...extra});
const dismiss = file => exec(file, `INSERT INTO person_duplicate_dismissal (person_low,person_high,dismissed_at) VALUES ('${JL}','${JT}','${AT}');`);

// ---- 1. the link respects «Это разные люди», also when it is pressed between the read and the write ----
{
  const file = await pairWorld();
  dismiss(file);
  const before = dump(file);
  assert.deepEqual((await link(file)).conflicts.map(item => item.reason), ['declared_different']);
  assert.equal(dump(file), before);
  const raced = await pairWorld();
  let done = false;
  const result = await link(raced, envOf(raced, {onBatch: async () => { if (!done) { done = true; dismiss(raced); } }}));
  assert.deepEqual(result.failed.map(item => item.code), ['film_person_precondition']);
  assert.notEqual(holder(raced, JL), holder(raced, JT));
  assert.equal((await link(await pairWorld())).linked.length, 1);
}

// ---- 2. the backlog: off, preview, on ----
const answer = body => async url => { calls.push(String(url)); return new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}}); };
const calls = [];
const CREDITS = {id: 79, cast: [{id: 1336, name: 'Jet Li', original_name: '李连杰', order: 0}], crew: []};
const run = (file, mode, extra = {}) => advanceNameLinkBacklog({...envOf(file), PERSON_NAME_LINK_ENGLISH: mode}, {now: Date.parse(AT), fetchImpl: answer(CREDITS), ...extra});
const state = file => JSON.parse(one(file, `SELECT summary_json FROM projection_run WHERE projection='${NAME_LINK_BACKLOG_PROJECTION}'`));
const quiet = async fn => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };
{
  const never = {prepare() { throw new Error('read while off'); }};
  for (const value of [undefined, 'off', 'true']) assert.equal((await advanceNameLinkBacklog({DB: never, PERSON_NAME_LINK_ENGLISH: value})).state, 'off');
  const file = await pairWorld();
  const before = dump(file);
  await quiet(async () => {
    // an upstream that does not answer leaves the cursor before the Film
    const failing = await run(file, 'preview', {fetchImpl: async () => { throw new TypeError('network'); }});
    assert.equal(failing.state, 'stopped');
    assert.equal(state(file).done, false);
    // a spent budget stops the run before the Film; a page of one Film still finishes the lap in one run, since a run has no cap of its own
    assert.equal((await run(file, 'preview', {subrequests: 1})).state, 'stopped');
    assert.equal((await run(file, 'preview', {millis: 0})).state, 'stopped');
    assert.equal(state(file).tmdbCalls, 1, 'only the failing request so far');
    assert.equal((await run(file, 'preview', {page: 1})).state, 'done');
  });
  assert.equal(dump(file), before, 'a preview writes no Person');
  assert.deepEqual([state(file).done, state(file).counts.merge, state(file).counts.unresolved], [true, 1, 0], JSON.stringify(state(file)));
  assert.ok(calls.every(url => url.endsWith('/movie/79/credits?language=en-US')), 'only TMDB, never Letterboxd');
  assert.equal(calls.length, 1);
  assert.equal((await run(file, 'preview')).state, 'rested');
  // switching to on starts a new lap; with no room left for a writing batch the Film is left for the next run
  await quiet(async () => assert.equal((await run(file, 'on', {subrequests: 150})).state, 'stopped'));
  assert.equal(dump(file), before);
  await quiet(() => run(file, 'on'));
  assert.equal(holder(file, JL), holder(file, JT));
  assert.deepEqual([state(file).mode, state(file).done, state(file).counts.merge], ['on', true, 1]);
  // a Film that keeps failing is passed after three tries; a cooldown is not a try
  const down = await pairWorld();
  const failWith = response => async () => response();
  await quiet(async () => {
    for (let i = 0; i < 3; i += 1) assert.equal((await run(down, 'preview', {fetchImpl: failWith(() => new Response('', {status: 429}))})).state, 'stopped');
    assert.equal(state(down).filmsFailed, 0);
    const broken = failWith(() => new Response('', {status: 503}));
    assert.equal((await run(down, 'preview', {fetchImpl: broken})).state, 'stopped');
    assert.equal((await run(down, 'preview', {fetchImpl: broken})).state, 'stopped');
    assert.equal((await run(down, 'preview', {fetchImpl: broken})).state, 'done');
  });
  assert.deepEqual([state(down).done, state(down).filmsFailed, state(down).failing], [true, 1, undefined]);
  // the contained-name rule (the owner, 2026-12-31) links only while automatic merging is on; a lap rested under the older rules starts again once
  const long = await pairWorld();
  const longCredits = {id: 79, cast: [{id: 1336, name: 'Jet Li Lianjie', original_name: '李连杰', order: 0}], crew: []};
  await mutatePerson(envOf(long), {id: 'person:actor/jet-li', expectedRevision: rev(long, 'person', JL), at: AT, person: {contractVersion: 1, roleId: 'actor/jet-li', aliases: [{kind: 'name', value: 'Jet Li'}]}});
  await quiet(() => run(long, 'on', {fetchImpl: answer(longCredits)}));
  assert.notEqual(holder(long, JL), holder(long, JT), 'one word more on each side is no equal name');
  exec(long, `UPDATE projection_run SET summary_json=json_remove(summary_json,'$.rule') WHERE projection='${NAME_LINK_BACKLOG_PROJECTION}';`);
  await quiet(() => advanceNameLinkBacklog({...envOf(long), PERSON_NAME_LINK_ENGLISH: 'on', PERSON_AUTO_MERGE: 'on'}, {now: Date.parse(AT), fetchImpl: answer(longCredits)}));
  assert.equal(holder(long, JL), holder(long, JT));
  assert.deepEqual([state(long).rule, state(long).done, state(long).counts.merge], [NAME_LINK_BACKLOG_RULE, true, 1]);
  const refused = await pairWorld();
  dismiss(refused);
  await quiet(() => run(refused, 'on'));
  assert.deepEqual([state(refused).counts.merge, state(refused).counts.refused], [0, 1]);
  assert.notEqual(holder(refused, JL), holder(refused, JT));
}
console.log('canonical person name link, English names: ok');

// ---- 3. «Возможные дубли» drops a pair whose trusted TMDB ids differ, a bridge claim included, and shows the backlog counts ----
{
  const {duplicatesWorld, adminHarness, LB, TMDB} = await import('./support/person-duplicates-fixture.mjs');
  const file = await duplicatesWorld();
  const list = async () => (await adminHarness(file).fetch('/api/admin/people/duplicates')).json();
  const has = body => [...body.pairs, ...body.auto, ...body.dismissed].some(pair => [...pair].sort().join() === [LB, TMDB].sort().join());
  const before = await list();
  assert.equal(has(before), true);
  assert.equal(before.nameLinkBacklog, undefined, 'no key before the run has a state');
  await writeRecordEvidence({DB: d1Standin(file)}, {personId: LB, expectedRevision: rev(file, 'person', LB), at: AT, records: [{recordId: LB, source: 'letterboxd', externalIds: [{scheme: 'tmdb_person', value: '999', trusted: true, source: 'tmdb', obtained: 'bridge', observedAt: AT}]}]});
  exec(file, `INSERT INTO projection_run (projection,summary_json) VALUES ('${NAME_LINK_BACKLOG_PROJECTION}','{"mode":"preview","done":true,"counts":{"merge":2},"seen":{"found":["x"]}}');`);
  const after = await list();
  assert.equal(has(after), false);
  assert.deepEqual([after.nameLinkBacklog.mode, after.nameLinkBacklog.counts, after.nameLinkBacklog.seen], ['preview', {merge: 2}, undefined]);
}
console.log('canonical person name link, duplicates list: ok');
