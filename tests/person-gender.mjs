// AIR-1291: the source gender of a Person and the «Актриса» label, offline on scratch SQLite. Gender is read from the person responses the name and portrait
// lookups already fetch, written by the production writer in their fenced batch, and read back through the current membership. Before migration 0123 the same
// units commit without it and every reader answers unknown.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Members from '../src/canonical-person-store.js';
import * as Store from '../src/person-enrichment-store.js';
import {stepWork} from '../src/person-enrichment-producer.js';
import {commitPersonEnrichment} from '../src/person-enrichment-writer.js';
import {parseTmdbPerson, parseWikidataEntity} from '../src/person-enrichment-sources.js';
import {readCanonicalPerson, readFemalePersons, resolveGender} from '../src/canonical-person-reader.js';

const AT = '2026-12-05T10:00:00.000Z', LEASE = 'lease-1', PID = 'person:tmdb_actor/62';
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE = "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-11-11T09:00:00.000Z');";
const STAGED = fs.readFileSync('migrations/staged/person-portrait-source.sql', 'utf8');
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const base = migrated(65); let n = 0;
const envOf = file => ({DB: d1Standin(file)});
const rev = (file, id = PID) => Number(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'),0) r`)[0].r);
const world = async ({scope = true, staged = true, pidWikidata = true} = {}) => {
  const file = base.replace(/\.sqlite$/, '-pg' + (n++) + '.sqlite'); fs.copyFileSync(base, file);
  exec(file, `UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`);
  if (staged) exec(file, STAGED);
  if (scope) exec(file, `INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${AT}');`);
  exec(file, `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',7,3,'${AT}','owner');INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('person_enrichment','${LEASE}','2026-12-05T12:00:00.000Z','${AT}');INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${PID}','tmdb_actor/62',1,'${AT}');`);
  exec(file, BASELINE);
  await Members.writeRecordEvidence(envOf(file), {at: AT, personId: PID, expectedRevision: 0, records: [{recordId: PID, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '62', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}, ...(pidWikidata ? [{scheme: 'wikidata', value: 'Q2680', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}] : [])], aliases: [{value: 'Bruce Willis', source: 'tmdb', type: 'credit', observedAt: AT}], credits: []}]});
  return file;
};
const prime = async file => { const env = envOf(file); for (const signal of await Store.runnableSignals(env, {now: AT})) await Store.consumeSignal(env, {signal, generation: 7, leaseId: LEASE, now: AT}); return env; };
const pwork = async (env, source, personId = PID) => (await Store.dueWork(env, {now: AT, cohort: 'history'})).find(w => w.personId === personId && w.part === 'portrait' && w.source === source) || (await Store.dueWork(env, {now: AT, cohort: 'new'})).find(w => w.personId === personId && w.part === 'portrait' && w.source === source);
const readPerson = file => async () => ({keys: {tmdb_person: '62', wikidata: 'Q2680'}, original: 'Bruce Willis', effective: null, revision: rev(file)});
const respond = body => async () => ({status: 200, ok: true, json: async () => body});
const depsOf = (file, over = {}) => ({readPerson: readPerson(file), commit: (env, input) => commitPersonEnrichment(env, input), fetchImpl: respond({}), ...over});
const M123 = fs.readFileSync('migrations/0123_person_gender_source.sql', 'utf8');
const TABLE = M123.slice(M123.indexOf('CREATE TABLE person_gender_source'), M123.indexOf('UPDATE schema_contract'));
const genders = file => sql(file, 'SELECT record_id,source,gender FROM person_gender_source ORDER BY record_id,source');
const run = (env, work, file, body, at = AT) => stepWork(env, {work, deps: depsOf(file, {fetchImpl: respond(body)}), generation: 7, leaseId: LEASE, now: at});
const nwork = async (env, source) => (await Store.dueWork(env, {now: AT, cohort: 'history'})).concat(await Store.dueWork(env, {now: AT, cohort: 'new'})).find(w => w.part === 'name' && w.source === source);
const p21 = (...claims) => ({entities: {Q2680: {id: 'Q2680', labels: {ru: {value: 'Имя'}}, claims: {P21: claims.map(([id, rank = 'normal']) => ({rank, mainsnak: {datavalue: {value: {id}}}}))}}}});

// ---- what each source says ----
{
  const tmdb = gender => parseTmdbPerson({id: 62, name: 'X', ...(gender === undefined ? {} : {gender})}, '62').gender;
  assert.deepEqual([0, 1, 2, 3, 9, '1', undefined].map(tmdb), ['unknown', 'female', 'male', 'other', undefined, undefined, undefined]);
  const wd = (...claims) => parseWikidataEntity(p21(...claims), 'Q2680').gender;
  assert.equal(wd(['Q6581072']), 'female');
  assert.equal(wd(['Q1052281']), 'female');
  assert.equal(wd(['Q6581097']), 'male');
  assert.equal(wd(['Q48270']), 'other');
  assert.equal(wd(['Q6581097'], ['Q6581072', 'preferred']), 'female', 'the preferred claim wins');
  assert.equal(wd(['Q6581072', 'deprecated']), 'unknown');
  assert.equal(wd(['Q6581072'], ['Q48270']), 'other');
  const rows = (...pairs) => resolveGender(pairs.map(([source, gender]) => ({source, gender})));
  assert.equal(rows(['wikidata', 'female']), 'female');
  assert.equal(rows(['tmdb', 'unknown'], ['wikidata', 'female']), 'female', 'Wikidata fills an unstated TMDB gender');
  assert.equal(rows(['tmdb', 'other'], ['wikidata', 'female']), 'other', 'TMDB decides when it names one');
  assert.equal(rows(['tmdb', 'female'], ['tmdb', 'male']), null, 'two answers of one source are unknown');
  assert.equal(rows(), null);
}

// ---- before the apply: the unit commits as before and everything reads unknown ----
{
  const file = await world(); const env = await prime(file);
  assert.equal((await run(env, await nwork(env, 'tmdb'), file, {id: 62, name: 'Имя Актрисы', gender: 1})).status, 'applied');
  const person = await readCanonicalPerson(env, PID);
  assert.equal('gender' in person, false);
  assert.equal((await readFemalePersons(env.DB, [PID])).size, 0);
}

// ---- after the apply: the name lookup and the portrait lookup store it; a recheck of an already enriched Person fills it ----
{
  const file = await world(); const env = await prime(file);
  assert.equal((await run(env, await nwork(env, 'tmdb'), file, {id: 62, name: 'Имя Актрисы', gender: 1})).status, 'applied');
  exec(file, TABLE);
  // the existing recheck, not a new queue: the finished unit is reopened when its time passes and writes the gender
  const later = '2027-02-05T10:00:00.000Z';
  exec(file, `UPDATE projection_run SET lease_until='2027-03-05T12:00:00.000Z' WHERE projection='person_enrichment';`);
  assert.ok(await Store.rearmRechecks(env, {generation: 7, leaseId: LEASE, now: later}) >= 1);
  const again = (await Store.dueWork(env, {now: later, cohort: 'history'})).concat(await Store.dueWork(env, {now: later, cohort: 'new'})).find(w => w.part === 'name' && w.source === 'tmdb');
  assert.equal((await run(env, again, file, {id: 62, name: 'Имя Актрисы', gender: 1}, later)).status, 'applied');
  assert.deepEqual(genders(file), [{record_id: PID, source: 'tmdb', gender: 'female'}]);
  assert.equal((await readCanonicalPerson(env, PID)).gender, 'female');
}
{
  const file = await world(); const env = await prime(file); exec(file, TABLE);
  assert.equal((await run(env, await pwork(env, 'tmdb'), file, {id: 62, profile_path: '/p.jpg', gender: 0})).status, 'applied');
  assert.equal('gender' in await readCanonicalPerson(env, PID), false);
  assert.equal((await run(env, await nwork(env, 'wikidata'), file, p21(['Q6581072']))).status, 'applied');
  assert.deepEqual(genders(file).map(row => row.source + ':' + row.gender), ['tmdb:unknown', 'wikidata:female']);
  assert.equal((await readCanonicalPerson(env, PID)).gender, 'female');
}

// ---- the labels of the pages ----
{
  const context = vm.createContext({URL});
  vm.runInContext(fs.readFileSync('public/person-card.js', 'utf8') + '\nglobalThis.PersonCard=PersonCard;', context);
  const card = gender => context.PersonCard.card({personId: 'p', name: 'Имя', roles: ['actor', 'director'], gender});
  assert.ok(card('female').includes('>Актриса, Режиссёр<'));
  assert.ok(card(undefined).includes('>Актёр, Режиссёр<'));
  const admin = vm.createContext({});
  const source = fs.readFileSync('src/admin/person-view.js', 'utf8');
  vm.runInContext(source.slice(source.indexOf('const ADMIN_PERSON_ROLE_TEXT'), source.indexOf('\n', source.indexOf('const ADMIN_PERSON_ROLE_TEXT'))) + source.slice(source.indexOf('function adminPersonRole('), source.indexOf('// The one display name')) + 'const adminEscape=v=>v;globalThis.roles=adminPersonRoles;', admin);
  assert.equal(admin.roles(['actor'], 'female'), 'актриса');
  assert.equal(admin.roles(['actor']), 'актёр');
}

console.log('person gender: source parsing and priority, inert before 0123, stored by the existing lookups and rechecks, «Актриса» labels');
