// The one-time operator that copies reviewed cache-only search titles into canonical film_alias. Offline scratch sqlite; nothing is applied anywhere.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {MANIFEST, planCopy, applyCopy} from '../scripts/watchlist-cache-alias-copy.mjs';
import {readSearchTitles} from '../src/watchlist-discovery-coverage.js';

assert.equal(MANIFEST.length, 22);
assert.equal(new Set(MANIFEST.map(item => item.join('|'))).size, 22);

const file = migrated();
const exec = text => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); };
const cache = (lid, aliases) => exec(`INSERT INTO metadata_cache (cache_key,payload_json,generation) VALUES ('${lid}','${JSON.stringify({id: lid, aliases})}',1);`);
exec("UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE owner_review_authority SET mode='d1',generation=1,writes='open' WHERE id=1;");
const film = lid => exec(`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:${lid}',1,'Original ${lid}','2026-01-01T00:00:00.000Z');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:${lid}','letterboxd','${lid}',1,0);`);
for (const lid of ['a', 'b', 'c']) film(lid);
cache('a', ['Мег', 'Мегалодон', 'fragment']);
cache('b', ['Тіло']);
cache('c', []);
exec("INSERT INTO film_alias (film_id,kind,value) VALUES ('film:b','alternative_ru','тіло');");

const env = {DB: d1Standin(file)};
const manifest = [['a', 'Мег'], ['a', 'Мегалодон'], ['b', 'Тіло'], ['c', 'Нет в кеше'], ['zz', 'x']];
const aliases = () => sql(file, "SELECT film_id,kind,value,provenance_json FROM film_alias ORDER BY film_id,kind,value");
const before = aliases();
const plan = await planCopy(env, manifest);
assert.deepEqual(plan.writes.map(item => item.value), ['Мег', 'Мегалодон']);
assert.deepEqual(plan.skipped.map(item => item.reason), ['already_held', 'not_in_cache', 'identity_not_proven']);
assert.deepEqual(aliases(), before, 'the dry run writes nothing');
await assert.rejects(applyCopy(env, {confirm: 'other', manifest}), {code: 'plan_changed'});
assert.deepEqual(aliases(), before);

const done = await applyCopy(env, {confirm: plan.digest, manifest});
assert.deepEqual([done.films, done.aliases], [1, 2]);
const written = aliases().filter(row => row.film_id === 'film:a');
assert.deepEqual(written.map(row => [row.kind, row.value]), [['title', 'Мег'], ['title', 'Мегалодон']]);
assert.equal(JSON.parse(written[0].provenance_json).via, 'metadata_cache');
assert.deepEqual((await readSearchTitles(env, ['film:a'])).get('film:a').sort(), ['Мег', 'Мегалодон'], 'the EPG scan reads them');

const again = await planCopy(env, manifest);
assert.equal(again.writes.length, 0, 'a rerun has nothing to write');
assert.deepEqual(await applyCopy(env, {confirm: again.digest, manifest}), {films: 0, aliases: 0, skipped: again.skipped});
console.log('watchlist cache alias copy: ok');
