// AIR-1022 (ADR 0273 S0): Health, Limbo and identity work link a Film by the programme record's stored key. The record id is
// derived from that key (`film:<lid>`), and it is not the canonical `film.id` of a Film admitted as `film:tmdb:<n>` that also
// carries a Letterboxd claim: the card resolved a `film:` segment as a canonical id and answered `absent` (404). Each link is
// built by the real code and its `id` is resolved by the real Film identity resolver over the full migration chain.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {bundleAdmin} from '../src/admin/bundle.js';
import {limboItems} from '../src/domain/limbo-inventory.js';
import {filmRows} from '../src/domain/identity-work-inventory.js';
import {resolveFilmIdentity} from '../src/film-aggregate-resolver.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-stored-key-links-'));
const file = path.join(root, 'd1.sqlite');
const sqlite = text => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr); };
sqlite(fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort().map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
sqlite("UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
const AT = '2026-11-25T10:00:00.000Z';
const film = (id, claims) => sqlite(`INSERT INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'${AT}');INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${id}',1,'${AT}');`
  + claims.map(([scheme, value]) => `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','${scheme}','${value}',1,0);`).join(''));
film('film:tmdb:5', [['tmdb', '5'], ['letterboxd', 'Ab1x']]);
film('film:Cd2y', [['tmdb', '7'], ['letterboxd', 'Cd2y']]);
const env = {DB: d1Standin(file)};
const resolve = async id => { const answer = await resolveFilmIdentity(env, id); return [answer.verdict, answer.filmId ?? null]; };
const opened = href => new URL(href, 'https://iptv.example').searchParams.get('id');

// The dead link: the record id of a lid-keyed programme record of a `film:tmdb:<n>` Film names no Film.
assert.deepEqual(await resolve('film:Ab1x'), ['absent', null]);

// The programme holds one record keyed by a lid and one keyed by a movie id.
const records = [{id: 'film:Ab1x', storedId: 'Ab1x', inProgramme: true}, {id: 'film:tmdb:7', storedId: 'tmdb_7', inProgramme: true}];
const expected = new Map([['film:Ab1x', 'film:tmdb:5'], ['film:tmdb:7', 'film:Cd2y']]);
const issue = id => ({id: 'metadata/incomplete/film:' + id, subject: {kind: 'film', id}, subsystem: 'metadata', category: 'incomplete', reason: 'metadata_missing', severity: 'warning', action: {}, progress: {}});
const items = limboItems({issues: records.map(record => issue(record.id))}, {films: records});
assert.equal(items.length, 2);
const loadView = (files, names) => { const context = vm.createContext({URLSearchParams, Intl, Date, encodeURIComponent}); vm.runInContext(bundleAdmin(files.map(name => fs.readFileSync(name, 'utf8'))) + `\nthis.api={${names}};`, context); return context.api; };
const identityView = loadView(['src/admin/client.js', 'src/admin/identity-work-client.js', 'src/admin/identity-work-view.js'], 'iwRowHtml');
const hrefOf = html => /href="(\/admin\/films\?id=[^"]*)"/.exec(html)[1].replace(/&amp;/g, '&');

for (const item of items) {
  assert.deepEqual(await resolve(opened(item.links.film)), ['found', expected.get(item.film.id)], 'Limbo ' + item.links.film);
}
for (const row of filmRows(items)) {
  assert.equal(row.key, 'film:' + row.film.filmId, 'the row keeps the record id');
  const href = hrefOf(identityView.iwRowHtml(row));
  assert.deepEqual(await resolve(opened(href)), ['found', expected.get(row.film.filmId)], 'identity work ' + href);
}

// Health: the group keeps the record ids as its subjects and carries the stored keys beside them; the page links the keys.
const health = vm.createContext({});
vm.runInContext(fs.readFileSync('src/admin/health.js', 'utf8') + '\nthis.api={adminHealthLinkKeys};', health);
const [group] = health.api.adminHealthLinkKeys([{subjectKind: 'film', sample: [...records.map(record => record.id), 'queue-only']}], records);
assert.deepEqual(Array.from(group.sampleKeys), ['Ab1x', 'tmdb_7', 'queue-only']);
const healthView = loadView(['src/admin/health-view.js'], 'healthGroupBody');
const links = [...healthView.healthGroupBody({...group, sample: group.sample.slice(0, 2), sampleKeys: group.sampleKeys.slice(0, 2), issues: 2}, AT).matchAll(/href="(\/admin\/films\?id=[^"]*)" data-admin-kind="film" data-admin-id="([^"]*)"/g)];
assert.equal(links.length, 2);
for (const [index, [, href, data]] of links.entries()) {
  const id = opened(href.replace(/&amp;/g, '&'));
  assert.equal(data, id, 'the in-page open uses the same key as the link');
  assert.deepEqual(await resolve(id), ['found', expected.get(records[index].id)], 'Health ' + href);
}

fs.rmSync(root, {recursive: true, force: true});
console.log('admin stored key links ok');
