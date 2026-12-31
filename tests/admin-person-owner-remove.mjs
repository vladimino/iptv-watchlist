// AIR-1320: a Person name the owner wrote (main, added variant, replaced) can always be edited and removed; a source name never. The real owner command module, writers, readers and migration chain, with the
// search index built, so every write also passes the seam's input fence. Offline scratch sqlite only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {ownerWorld, TA, TD, S, rows, rev, writeEnv, exec, AT} from './support/person-owner-fixture.mjs';
import {previewOwnerCommand, confirmOwnerCommand} from '../src/canonical-person-owner-preview.js';
import {readCanonicalPerson} from '../src/canonical-person-reader.js';

const file = await ownerWorld({index: true});
// The table and triggers of 0126, without its version guard.
const schema = fs.readFileSync('migrations/0126_person_display_name.sql', 'utf8');
exec(file, schema.slice(schema.indexOf('CREATE TABLE person_display_name'), schema.indexOf('UPDATE schema_contract')));
const env = writeEnv(file);
let clock = Date.parse('2026-12-22T09:00:00.000Z');
const now = () => new Date(clock += 60000).toISOString();
const run = async (personId, fields) => {
  const input = {personId, revision: rev(file, personId), ...fields};
  const preview = await previewOwnerCommand(env, input);
  return confirmOwnerCommand(env, {input, digest: preview.digest, now});
};
const card = id => readCanonicalPerson(env, id);
const names = async id => (await card(id)).aliases.map(item => item.value);
const item = async (id, value) => (await card(id)).aliases.find(entry => entry.value === value);
const searched = (id, value) => rows(file, `SELECT COUNT(*) n FROM person_search_term WHERE person_id='${id}' AND term='${value.toLocaleLowerCase('ru')}'`)[0].n > 0;
const refused = (promise, code) => assert.rejects(promise, error => error.code === code);
const q = text => text.replace(/'/g, "''");
const sourceName = (record, value) => {
  const provenance = JSON.stringify({kind: 'ru_label', language: 'ru', languageBasis: 'explicit', languageValue: value, proof: {key: 'Q1', responseDigest: 'd'}});
  exec(file, `INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('${record}','wikidata','${q(value)}','1','${q(provenance)}','r1','${AT}','${AT}');`);
};

// 1. the only Russian name is the one the owner added: it is the main one, it can be removed, and the original is shown again
await run(S, {action: 'prefer', value: 'тест'});
assert.equal((await item(S, 'тест')).removable, true);
assert.equal(searched(S, 'тест'), true);
assert.equal((await run(S, {action: 'remove_name', value: 'тест'})).state, 'applied');
assert.deepEqual([(await card(S)).name.value, (await card(S)).name.original], [null, 'Solo Person']);
assert.ok(!(await names(S)).includes('тест'));
assert.equal(searched(S, 'тест'), false, 'the search forgets it');
assert.equal(rows(file, "SELECT COUNT(*) n FROM person_alias WHERE value='тест'")[0].n + rows(file, "SELECT COUNT(*) n FROM person_record_alias WHERE value='тест'")[0].n, 0);
await refused(run(S, {action: 'remove_name', value: 'тест'}), 'person_owner_name_not_own');

// 2. the main name is edited in place (the old text is not kept), then a variant is added, edited and removed
await run(S, {action: 'prefer', value: 'Соло'});
await run(S, {action: 'prefer', value: 'Сола', replaces: 'Соло'});
assert.equal((await card(S)).name.value, 'Сола');
assert.ok(!(await names(S)).includes('Соло'));
await run(S, {action: 'add_alias', value: 'Соломон'});
await run(S, {action: 'add_alias', value: 'Соломончик', replaces: 'Соломон'});
assert.equal((await card(S)).name.value, 'Сола');
assert.ok((await names(S)).includes('Соломончик') && !(await names(S)).includes('Соломон'));
assert.equal(searched(S, 'Соломон'), false);
await run(S, {action: 'add_alias', value: 'СОЛОМОНЧИК', replaces: 'Соломончик'});
assert.deepEqual((await names(S)).filter(value => value.toLocaleLowerCase('ru') === 'соломончик'), ['СОЛОМОНЧИК'], 'a change of letter case is an edit');
await run(S, {action: 'remove_name', value: 'СОЛОМОНЧИК'});
assert.ok(!(await names(S)).includes('СОЛОМОНЧИК'));
await refused(run(S, {action: 'add_alias', value: 'Х', replaces: 'Сола'}), 'person_owner_decision_state');

// 3. a replaced name the owner had written is removable; removing the main one does not bring it back
await run(S, {action: 'prefer', value: 'Второе'});
assert.equal((await item(S, 'Сола')).removable, true);
await run(S, {action: 'remove_name', value: 'Второе'});
assert.equal((await card(S)).name.value, null);
assert.ok((await names(S)).includes('Сола'));
await run(S, {action: 'remove_name', value: 'Сола'});
assert.ok(!(await names(S)).includes('Сола'));

// 4. a source name is never removed: after the owner's name goes, the source's is shown, also when the owner had chosen or replaced it
sourceName(TA, 'Клинт Иствуд');
await refused(run(TA, {action: 'remove_name', value: 'Клинт Иствуд'}), 'person_owner_name_not_own');
await refused(run(TA, {action: 'remove_name', value: 'Clint Eastwood'}), 'person_owner_name_not_own');
await run(TA, {action: 'prefer', value: 'Мой Клинт'});
assert.ok(!(await item(TA, 'Клинт Иствуд')).removable, 'a replaced source name is not the owner\'s');
await refused(run(TA, {action: 'remove_name', value: 'Клинт Иствуд'}), 'person_owner_name_not_own');
await run(TA, {action: 'remove_name', value: 'Мой Клинт'});
assert.deepEqual([(await card(TA)).name.value, (await card(TA)).name.tier], ['Клинт Иствуд', 'external']);
await run(TA, {action: 'prefer', value: 'Клинт Иствуд'});
assert.equal((await card(TA)).name.tier, 'owner');
await run(TA, {action: 'remove_name', value: 'Клинт Иствуд'});
assert.deepEqual([(await card(TA)).name.value, (await card(TA)).name.tier], ['Клинт Иствуд', 'external'], 'the owner\'s choice goes, the source value stays');
assert.equal(searched(TA, 'Клинт Иствуд'), true);

// 5. owner names on two records of one Person (after a merge): removing the main one does not let the older one take over; it stays listed and removable
const older = (record, value) => exec(file, `INSERT INTO person_dimension (person_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,next_action,updated_at) VALUES ('${record}','localization','reviewed','owner','owner_editor','{"authority":"owner","source":"owner"}','${value}','owner',0,'none','2026-12-01T00:00:00.000Z');`);
await run(TA, {action: 'prefer', value: 'Новое'});
older(TD, 'Старое');
await run(TA, {action: 'remove_name', value: 'Новое'});
assert.equal((await card(TA)).name.value, 'Клинт Иствуд');
assert.equal((await item(TA, 'Старое')).removable, true);
assert.equal(searched(TA, 'Старое'), true);
await run(TA, {action: 'remove_name', value: 'Старое'});
assert.ok(!(await names(TA)).includes('Старое'));
assert.ok((await names(TA)).includes('Clint Eastwood'), 'source aliases stay');

// 6. a repeat of a delete writes nothing: the Person moved
{
  await run(S, {action: 'prefer', value: 'Разово'});
  const input = {action: 'remove_name', personId: S, revision: rev(file, S), value: 'Разово'};
  const {digest} = await previewOwnerCommand(env, input);
  await confirmOwnerCommand(env, {input, digest, now});
  await refused(confirmOwnerCommand(env, {input, digest, now}), 'person_owner_decision_stale');
}
// 7. the stored name the programme and the lists read (ADR 0334) is the one the card derives
for (const id of [S, TA]) {
  const stored = rows(file, `SELECT preferred_name,original_name FROM person_display_name WHERE person_id='${id}'`)[0];
  const {name} = await card(id);
  assert.deepEqual([stored.preferred_name, stored.original_name], [name.value, name.original]);
}
console.log('admin-person-owner-remove: ok');
