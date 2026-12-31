// AIR-1311: the owner's two merge rules of 2026-12-31 on his real cases, in the hourly merge and in the name link, with every refusal; both run again once for the new rules.
// The real migration chain, merge writer, ledger and undo. Offline: no Cloudflare, TMDB, model or production.
import assert from 'node:assert/strict';
import {d1Standin} from './d1-standin.mjs';
import {exec, rows, rev, writeEnv, AT} from './support/person-search-fixture.mjs';
import {twoRulesWorld, MAGGIE, VICKY, LESLIE, PABLO, DISMISSED, CROWD, IDS} from './support/person-two-rules-fixture.mjs';
import {mergeDuplicatePeople, PERSON_DUPLICATE_PROJECTION, PERSON_DUPLICATE_RULE} from '../src/person-duplicate-sweep.js';
import {mergePersons} from '../src/canonical-person-membership.js';
import {matchCreditNames, namesContain, differByGeneration} from '../src/domain/person-name-link.js';
import {previewOwnerCommand, confirmOwnerCommand} from '../src/canonical-person-owner-preview.js';

assert.equal(namesContain('Zhao Wei', 'Vicky Zhao Wei'), true);
assert.equal(namesContain('Maggie Cheung Man-Yuk', 'Maggie Cheung'), true);
assert.equal(namesContain('Ann Poe', 'Joann Poe Smith'), false, 'whole words, not substrings');
assert.equal(namesContain('Cher', 'Cher Bono'), false, 'at least two words');
assert.equal(namesContain('Min-ho', 'Lee Min-ho'), false, 'a hyphenated name is one word');
assert.equal(namesContain('Lee Min', 'Lee Min-ho'), false, 'and no part of it is a word');
for (const suffix of ['Jr.', 'Sr', 'II', 'III', 'IV']) assert.equal(differByGeneration('Robert Downey', 'Robert Downey ' + suffix), true, suffix);
assert.equal(differByGeneration('Leslie Cheung', 'Leslie Cheung Kwok-wing'), false);

// ---- the name link: a Letterboxd credit and the TMDB answer of the same Film and role ----
{
  const lb = (name, key, role = 'actor') => ({role, key, name});
  const tm = (originalName, key, englishName, role = 'actor') => ({role, key, name: englishName || originalName, originalName, ...(englishName ? {englishName} : {})});
  const pairs = (letterboxd, tmdb, contained = true) => matchCreditNames({letterboxd, tmdb, contained}).pairs.map(pair => [pair.slug, pair.tmdbId]);
  const cases = [[lb('Maggie Cheung', 'maggie-cheung'), tm('張曼玉', '1337', 'Maggie Cheung Man-Yuk')], [lb('Vicky Zhao Wei', 'vicky-zhao-wei'), tm('赵薇', '1338', 'Zhao Wei')], [lb('Leslie Cheung', 'leslie-cheung'), tm('張國榮', '69637', 'Leslie Cheung Kwok-wing')]];
  for (const [left, right] of cases) {
    assert.deepEqual(pairs([left], [right]), [[left.key, right.key]]);
    assert.deepEqual(pairs([left], [right], false), [], 'not without the rule');
  }
  const [left, right] = cases[0];
  assert.deepEqual(matchCreditNames({letterboxd: [left], tmdb: [right], contained: true}).pairs[0].names, {letterboxd: 'Maggie Cheung', tmdb: '張曼玉', tmdbEnglish: 'Maggie Cheung Man-Yuk'});
  assert.deepEqual(pairs([left], [right, tm('Maggie Cheung Ho-Yee', '5')]), [], 'two TMDB candidates');
  assert.deepEqual(pairs([left, lb('Cheung Man-Yuk', 'other')], [right]), [], 'two Letterboxd candidates');
  assert.deepEqual(pairs([left], [{...right, role: 'director'}]), [], 'another role');
  assert.deepEqual(pairs([lb('Maggie', 'maggie')], [right]), [], 'one word');
  assert.deepEqual(pairs([left], [right, tm('Maggie Cheung', '7')]), [['maggie-cheung', '7']], 'an equal name is matched as before');
  assert.deepEqual(pairs([lb('Robert Downey', 'robert-downey')], [tm('Robert Downey Jr.', '3223')]), [], 'a generation apart');
  assert.deepEqual(pairs([lb('Robert Downey Jr.', 'rdj')], [tm('Robert Downey', '9')]), []);
  assert.deepEqual(pairs([lb('Min-ho', 'min-ho')], [tm('Lee Min-ho', '8')]), [], 'one hyphenated word');
  assert.deepEqual(pairs([left, {role: 'actor', key: null, name: 'Maggie Cheung Man-Yuk Ho', nameOnly: true}], [right]), [], 'a credit without a slug is a candidate too');
}

const holder = (file, record) => rows(file, `SELECT person_id FROM person_record WHERE record_id='${record}'`)[0].person_id;
const env = file => ({DB: d1Standin(file), PERSON_AUTO_MERGE: 'on'});
const log = console.log;
const run = async file => { console.log = () => {}; try { return await mergeDuplicatePeople(env(file)); } finally { console.log = log; } };

// ---- the hourly merge: a state done under the older rules is judged again, once ----
const file = await twoRulesWorld();
exec(file, `INSERT INTO projection_run (projection,summary_json) VALUES ('${PERSON_DUPLICATE_PROJECTION}','{"run":"run1","doneRun":"run1","pending":[],"skip":[]}');`);
const first = await run(file);
assert.deepEqual([first.state, first.failed, first.left], ['done', 0, 0], JSON.stringify(first));
assert.equal(holder(file, PABLO[0]), holder(file, PABLO[1]));
// rule 1 is the name link's alone: the hourly merge leaves contained names
for (const [a, b] of [MAGGIE, VICKY, LESLIE]) assert.notEqual(holder(file, a), holder(file, b), a);
for (const group of [CROWD, IDS, DISMISSED]) assert.equal(new Set(group.map(id => holder(file, id))).size, group.length, 'left to the owner: ' + group.join());
assert.equal(first.merged, 1);
assert.equal(JSON.parse(rows(file, `SELECT summary_json FROM projection_run WHERE projection='${PERSON_DUPLICATE_PROJECTION}'`)[0].summary_json).rule, PERSON_DUPLICATE_RULE);
assert.equal((await run(file)).state, 'rested');

// ---- an undone merge is never repeated ----
for (const pair of [PABLO]) {
  const survivor = holder(file, pair[0]);
  const mergeId = rows(file, `SELECT merge_id FROM person_merge WHERE survivor_person_id='${survivor}' AND kind='merge'`)[0].merge_id;
  const input = {action: 'undo', personId: survivor, revision: rev(file, survivor), mergeId};
  const preview = await previewOwnerCommand(writeEnv(file), input);
  await confirmOwnerCommand(writeEnv(file), {input, digest: preview.digest});
  assert.notEqual(holder(file, pair[0]), holder(file, pair[1]));
}
exec(file, `DELETE FROM projection_run WHERE projection='${PERSON_DUPLICATE_PROJECTION}';`);
assert.equal((await run(file)).merged, 0);

// ---- the writer proves the rule itself ----
const second = await twoRulesWorld();
const direct = ids => mergePersons(writeEnv(second), {mergeId: 'test:' + ids.join(), personIds: [...ids].sort(), expectedRevisions: Object.fromEntries(ids.map(id => [id, rev(second, id)])), basis: 'co_credit', sameFilmName: true, at: AT}).then(() => null, error => error.code);
for (const group of [MAGGIE, DISMISSED, CROWD.slice(0, 2), IDS]) assert.equal(await direct(group), 'person_merge_unproven', group.join());
for (const group of [PABLO]) assert.equal(await direct(group), null, group.join());
console.log('person duplicate two rules: ok');
