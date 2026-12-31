// AIR-997 (ADR 0271 decisions 5 and 7): `sections.credits` of GET /api/catalog/film-id/<segment>, through the built Worker over the full
// migration chain (sqlite D1 stand-in). Canonical Person authority reads the bounded canonical selection; legacy keeps today's names. Synthetic only.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {credits as assertShape} from './support/person-catalog-shapes.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {catalogEmbeddedCast} from '../src/canonical-catalog-reader.js';
import {filmDetailVerdict} from '../src/film-detail-route.js';
import {FILM_CREDITS_PORTRAIT_CHUNK, FILM_CREDITS_PORTRAIT_SQL, FILM_CREDITS_ROLE_CAP} from '../src/film-credits-reader.js';
import {CANONICAL_CREDIT_SELECTION_SQL} from '../src/film-person-authority.js';

const AT = '2026-12-22T10:00:00.000Z';
const FILM = 'film:tmdb:400', OLD = 'film:old:400';
const q = value => value == null ? 'NULL' : "'" + String(value).replace(/'/g, "''") + "'";
const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const mode = (file, value) => exec(file, `UPDATE canonical_person_authority SET mode='${value}',generation=generation+1 WHERE id=1;`);
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const pid = n => 'person:tmdb_actor/' + n;

const person = (n, {name = 'Actor ' + n, role = 'actor', ordinal = n} = {}) => {
  const id = pid(n);
  return `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id)},${q(id.slice(7))},1,'${AT}');`
    + `INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (${q(id)},${q(id)},'tmdb','${AT}','${AT}');`
    + (name == null ? '' : `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES (${q(id)},${q(id)},'name',${q(name)},'legacy',NULL,'original','${AT}',NULL);INSERT INTO person_alias VALUES (${q(id)},'name',${q(name)},NULL);`)
    // the legacy read names a Person from its localization facts only
    + (name == null ? '' : `INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,updated_at) VALUES (${q(id)},'localization','reviewed','owner',${q(name)},'owner','${AT}');`)
    + `INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('${FILM}',${q(id)},'${role}',${ordinal});`
    + `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('${FILM}',${q(id)},${q(id)},'${role}','legacy',${ordinal},NULL,NULL,'${AT}');`;
};
const portrait = (n, status, reference) => `INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,license,license_url,attribution,observed_at,updated_at,provenance_json) VALUES (${q(pid(n))},${q(pid(n))},'tmdb','${status}',${q(reference)},NULL,NULL,NULL,'${AT}','${AT}',NULL);`;

function world(people) {
  const file = migrated();
  exec(file, `UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',1,'tmdb:400','Cast','${AT}');
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${FILM}',1,'${AT}');
    INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${FILM}','tmdb','400',1,0);
    INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:401',1,'${AT}');
    INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:401','tmdb','401',0,0);
    INSERT INTO film (id,contract_version,updated_at) VALUES ('${OLD}',1,'${AT}');
    INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('${OLD}','${FILM}','${AT}');
    ${people}`);
  return file;
}
const env = (file, options) => ({DB: d1Standin(file, options)});
const display = async ids => ({titles: new Map(ids.map(id => [id, {value: 'Каст', tier: 'tmdb', source: 'tmdb'}]))});
const read = async (environment, segment = 'tmdb_400') => filmDetailVerdict(environment, segment, {displayTitles: display});

// 205 actors (ordinals 1..205; every tenth of the first 200 has no name), one named director, one unnamed director; portraits: present, unusable, absent row, none.
const cast = Array.from({length: 205}, (_, i) => i + 1).map(n => person(n, {name: n % 10 === 0 ? null : 'Actor ' + n})).join('')
  + person(900, {name: 'Director', role: 'director', ordinal: 0}) + person(901, {name: null, role: 'director', ordinal: 1})
  + portrait(1, 'present', '/face.jpg') + portrait(2, 'unusable', null) + portrait(3, 'absent', null);
const file = world(cast);

// ---- legacy Person authority: today's names and ids, no portraits, blank names counted and never served ----
{
  const result = await read(env(file));
  const credits = result.sections.credits;
  assert.deepEqual([result.verdict, credits.state, credits.authority], ['found', 'resolved', 'legacy']);
  assertShape(credits); // the frozen shape (ADR 0271) accepts the real legacy answer
  assert.deepEqual(Object.keys(credits.people[0].name).sort(), ['held', 'rejected', 'source', 'tier', 'value']);
  assert.equal(credits.people.length, 206 - 20, 'the legacy read keeps every stored named credit (uncapped, as today)');
  assert.ok(credits.people.every(item => item.name.value && !('portrait' in item)));
  const first = credits.people.find(item => item.personId === pid(1));
  assert.equal(first.roleId, 'tmdb_actor/1');
  assert.deepEqual(credits.roles.director, {state: 'partial', unnamed: 1, truncated: false});
  assert.equal(credits.roles.actor.unnamed, 20);
}

mode(file, 'canonical');

// ---- canonical: bounded selection, ids, names, portraits, counts, order; a GET writes nothing ----
{
  const before = sha(file);
  const seen = [];
  const result = await read(env(file, {onQuery: async text => { seen.push(text); }}));
  const credits = result.sections.credits;
  assert.deepEqual([credits.state, credits.authority], ['resolved', 'canonical']);
  assertShape(credits);
  assert.equal(FILM_CREDITS_ROLE_CAP, 200);
  assert.match(fs.readFileSync('src/canonical-catalog-reader.js', 'utf8'), /const CAST_CAP=200;/, 'the same bound as the embedded cast');
  const actors = credits.people.filter(item => item.role === 'actor'), directors = credits.people.filter(item => item.role === 'director');
  assert.equal(actors.length, 200 - 20, 'the first 200 credits, without the 20 blank names');
  assert.deepEqual([directors.length, credits.people[0].role], [1, 'director']);
  assert.deepEqual(credits.roles, {director: {state: 'partial', unnamed: 1, truncated: false}, actor: {state: 'partial', unnamed: 20, truncated: true}});
  assert.ok(credits.people.every(item => typeof item.name.value === 'string' && item.name.value.trim()));
  assert.deepEqual(actors[0], {personId: pid(1), role: 'actor', ordinal: 0, roleId: 'tmdb_actor/1', name: {value: 'Actor 1'}, originalName: 'Actor 1', portrait: {reference: '/face.jpg', source: 'tmdb', license: null, attribution: null, licenseUrl: null, status: 'present'}, path: '/person/1-actor-1'});
  assert.deepEqual([actors[1].portrait.status, actors[2].portrait.status, actors[3].portrait.status], ['unusable', 'absent', 'absent']);
  assert.equal(sha(file), before, 'the read wrote nothing');
  assert.ok(seen.every(text => !/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(text)));
  assert.equal(seen.filter(text => /FROM film_person_credit WHERE/.test(text)).length, 0, 'no uncapped legacy credit read in canonical mode');
  assert.equal(seen.filter(text => text.includes('person_portrait_source')).length, Math.ceil((actors.length + directors.length) / FILM_CREDITS_PORTRAIT_CHUNK), 'portraits are read by chunk, never per person');
}

// ---- redirect answers the survivor's credits; an unverified identity answers none ----
{
  const moved = await read(env(file), encodeURIComponent(OLD));
  assert.deepEqual([moved.verdict, moved.filmId, moved.sections.credits.people.length], ['redirected', FILM, 181]);
  const unverified = await read(env(file), 'tmdb_401');
  assert.notEqual(unverified.verdict, 'found');
  assert.equal(unverified.sections, undefined);
}

// ---- empty, and the typed failures ----
{
  const empty = world('');
  mode(empty, 'canonical');
  const credits = (await read(env(empty))).sections.credits;
  assert.deepEqual([credits.state, credits.people, credits.roles.actor.state, credits.roles.director.state], ['resolved', [], 'empty', 'empty']);
  const broken = await read(env(file, {rewrite: text => text.replace('AS holder_revision', 'AS holder_revision,no_such_column')}));
  assert.deepEqual(broken.sections.credits, {state: 'unavailable', reason: 'canonical_read_unavailable'});
  assert.equal(broken.verdict, 'found', 'a failed credit read keeps the film');
  assert.notEqual(broken.sections.metadata.reason, 'metadata_unavailable');
  const blind = (await read(env(file, {rewrite: text => text.replace('p.license_url', 'p.no_such_column')}))).sections.credits;
  assert.equal(blind.state, 'resolved');
  assert.ok(blind.people.every(item => item.portrait.status === 'unavailable'), 'an unreadable portrait domain is unknown, not absent');
  const noTable = (await read(env(file, {rewrite: text => text.replace('JOIN person_portrait_source', 'JOIN person_portrait_source_missing')}))).sections.credits;
  assert.equal(noTable.people[0].portrait.status, 'unavailable', 'another missing table is not the proven absent portrait');
}

// ---- a whitespace-only alias is not a name: counted as unnamed here and in the embedded cast ----
{
  const blank = world(person(1) + person(2, {name: '   '}));
  mode(blank, 'canonical');
  const credits = (await read(env(blank))).sections.credits;
  assert.deepEqual([credits.people.map(item => item.personId), credits.roles.actor], [[pid(1)], {state: 'partial', unnamed: 1, truncated: false}]);
  const {cast} = await catalogEmbeddedCast(env(blank), [{id: 'tmdb_400'}]);
  const [embedded] = cast.values();
  assert.deepEqual([embedded.actors.map(item => item.holder), embedded.creditsUnnamed], [[pid(1)], 1]);
}

// ---- the built Worker serves the same shape (bundle wiring) ----
{
  const bundle = workerBundle().index;
  assert.ok(fs.readFileSync(bundle, 'utf8').includes('catalogFilmCredits'), 'the bundle carries the credits reader');
  const {default: worker} = await import(pathToFileURL(bundle).href);
  const response = await worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/film-id/tmdb_400'), {...env(file), BUCKET: {async get() { return null; }, async put() { throw new Error('a read must not write'); }, async list() { return {objects: [], truncated: false}; }}}, {waitUntil() {}});
  const body = await response.json();
  assert.deepEqual([response.status, body.contract, body.sections.credits.authority, body.sections.credits.people.length], [200, 'film-detail/1', 'canonical', 181]);
}

// ---- bounded plans over the real schema: both role arms and the portraits are index probes, with no scan of a domain table ----
{
  const plan = async text => (await d1Standin(file).prepare('EXPLAIN QUERY PLAN ' + text).all()).results.map(row => row.detail.replace(/^[|`\- ]+/, ''));
  const selection = await plan(CANONICAL_CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?', `SELECT '${FILM}',201,'${FILM}',201`));
  const portraits = await plan(FILM_CREDITS_PORTRAIT_SQL.replace('?', `'["${pid(1)}"]'`));
  const scans = [...selection, ...portraits].filter(line => /^SCAN (film_person_credit|film_person_credit_record|person|person_record|person_portrait_source|r|p)\b/.test(line));
  assert.deepEqual(scans, []);
  assert.ok(selection.some(line => line.includes('film_person_credit_record_by_rank')));
  assert.ok(portraits.some(line => line.includes('person_record_by_person')));
  if (process.env.SHOW_PLAN) console.log({selection, portraits});
}
console.log('film-detail-credits: ok');
