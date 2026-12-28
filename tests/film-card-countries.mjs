// Production countries on the Film cards of every list (ADR 0244 amendment): the one bulk read, the card line of public/countries.js, and the surfaces that draw it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {readCountriesByFilm} from '../src/film-tmdb-detail.js';

const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=OFF;\n' + text, encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); };

// before migration 0116: nothing, and no error
assert.deepEqual(await readCountriesByFilm({DB: d1Standin(migrated(115))}, ['film:a']), new Map());

const file = migrated(116);
exec(file, "INSERT INTO film_production_country (film_id,country_code,position) VALUES ('film:a','US',1),('film:a','FR',0),('film:b','SU',0);");
const statements = [], env = {DB: d1Standin(file, {maxBinds: 100, onQuery: text => statements.push(text)})};
const ids = Array.from({length: 500}, (_, at) => 'film:x' + at);
const found = await readCountriesByFilm(env, ['film:a', 'film:b', 'film:a', null, ...ids]);
assert.deepEqual([...found], [['film:a', ['FR', 'US']], ['film:b', ['SU']]], 'stored order; a Film without a row is absent');
assert.equal(statements.length, 1, 'one statement for any number of Films');
assert.equal((await readCountriesByFilm(env, [])).size, 0);
assert.equal(statements.length, 1, 'no Film, no read');

// any other failed read leaves the line out instead of failing the list
assert.deepEqual(await readCountriesByFilm({DB: {prepare() { throw new Error('D1_ERROR: overloaded'); }}}, ['film:a']), new Map());

// the card line
const context = vm.createContext({Intl});
vm.runInContext(fs.readFileSync('public/countries.js', 'utf8'), context);
const line = codes => vm.runInContext('Countries.short(' + JSON.stringify(codes) + ')', context);
const ru = code => new Intl.DisplayNames(['ru'], {type: 'region'}).of(code);
assert.equal(line(['US']), 'США', 'the short card name');
assert.equal(line(['FR', 'US']), ru('FR') + ', США');
assert.equal(line(['US', 'FR', 'DE', 'IT']), 'США, ' + ru('FR') + ' +2');
assert.equal(vm.runInContext("Countries.all(['US'])", context), 'США', 'the Film page writes the same short name');
assert.equal(line(['SU', 'CS']), 'СССР, Сербия и Черногория');
assert.equal(vm.runInContext("Countries.all(['US','FR','DE'])", context), 'США, ' + ru('FR') + ', ' + ru('DE'), 'the filmography list is not cut');
assert.equal(line([]), '');
assert.equal(line(undefined), '');

// the pages that draw cards load the helper before the script that uses it
for (const page of ['public/index.html', 'public/notifications.html']) {
  const html = fs.readFileSync(page, 'utf8');
  assert.ok(html.indexOf('/countries.js') > 0 && html.indexOf('/countries.js') < html.indexOf('/notifications.js'), page);
}

console.log('film card countries: ok');
