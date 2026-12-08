// AIR-757 (ADR 0236 section 8): the Canonical Person primary portrait, offline on scratch SQLite. The staged portrait schema
// (migrations/staged/person-portrait-source.sql, outside the numbered chain) is applied explicitly on top of the migrated chain per world;
// providers are injected stubs, nothing reaches the network or production. Covered: the TMDB/commons parsers and license verdict, the lookup
// rounds, present/absent/unusable remembered as per-record source rows through the production writer (receipt, revision, outcome in one batch),
// replay, a stale plan guarded out, a transient failure never removing a usable portrait, TMDB-before-Commons precedence in the read model,
// merge keeping provenance without taking another record's image, split returning each record's own portrait, name independence, scope off, the
// proven inert absent table, and the separate portrait coverage metric.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Members from '../src/canonical-person-store.js';
import * as Membership from '../src/canonical-person-membership.js';
import * as Store from '../src/person-enrichment-store.js';
import {stepWork} from '../src/person-enrichment-producer.js';
import {commitPersonEnrichment} from '../src/person-enrichment-writer.js';
import {parseTmdbPortrait, parseWikidataP18, parseCommonsImage, commonsLicense, lookupPortrait} from '../src/person-enrichment-sources.js';
import {readCanonicalPerson} from '../src/canonical-person-reader.js';

const AT = '2026-12-05T10:00:00.000Z', LEASE = 'lease-1', PID = 'person:tmdb_actor/62';
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE = "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-11-11T09:00:00.000Z');";
const STAGED = fs.readFileSync('migrations/staged/person-portrait-source.sql', 'utf8');
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const base = migrated(65); let n = 0;
const envOf = file => ({DB: d1Standin(file)});
const rev = (file, id = PID) => Number(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'),0) r`)[0].r);
const world = async ({scope = true, staged = true} = {}) => {
  const file = base.replace(/\.sqlite$/, '-pt' + (n++) + '.sqlite'); fs.copyFileSync(base, file);
  exec(file, `UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`);
  if (staged) exec(file, STAGED);
  if (scope) exec(file, `INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${AT}');`);
  exec(file, `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',7,3,'${AT}','owner');INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','${LEASE}','2026-12-05T12:00:00.000Z','${AT}');INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${PID}','tmdb_actor/62',1,'${AT}');`);
  exec(file, BASELINE);
  await Members.writeRecordEvidence(envOf(file), {at: AT, personId: PID, expectedRevision: 0, records: [{recordId: PID, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '62', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}, {scheme: 'wikidata', value: 'Q2680', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}], aliases: [{value: 'Bruce Willis', source: 'tmdb', type: 'credit', observedAt: AT}], credits: []}]});
  return file;
};
const prime = async file => { const env = envOf(file); for (const signal of await Store.runnableSignals(env, {now: AT})) await Store.consumeSignal(env, {signal, generation: 7, leaseId: LEASE, now: AT}); return env; };
const pwork = async (env, source) => (await Store.dueWork(env, {now: AT, cohort: 'history'})).find(w => w.part === 'portrait' && w.source === source) || (await Store.dueWork(env, {now: AT, cohort: 'new'})).find(w => w.part === 'portrait' && w.source === source);
const readPerson = file => async () => ({keys: {tmdb_person: '62', wikidata: 'Q2680'}, original: 'Bruce Willis', effective: null, revision: rev(file)});
const respond = body => async () => ({status: 200, ok: true, json: async () => body});
const depsOf = (file, over = {}) => ({readPerson: readPerson(file), commit: (env, input) => commitPersonEnrichment(env, input), fetchImpl: respond({}), ...over});
const portraitRows = file => sql(file, 'SELECT record_id,person_id,source,status,reference,source_file,license,license_url,attribution,observed_at FROM person_portrait_source ORDER BY record_id,source');
const pstate = (file, source) => sql(file, `SELECT status,reason,failures FROM person_enrichment_state WHERE person_id='${PID}' AND part='portrait' AND source='${source}'`)[0];
const seedPortrait = (file, recordId, personId, source, status, reference, extra = {}) => exec(file, `INSERT INTO person_portrait_source (record_id,person_id,source,status,reference,source_file,license,attribution,provenance_json,observed_at,updated_at) VALUES ('${recordId}','${personId}','${source}','${status}',${reference ? `'${reference}'` : 'NULL'},${extra.sourceFile ? `'${extra.sourceFile}'` : 'NULL'},${extra.license ? `'${extra.license}'` : 'NULL'},${extra.attribution ? `'${extra.attribution}'` : 'NULL'},'{}','${AT}','${AT}');`);

// ---- parsers: identity-proven TMDB portrait, P18 candidate, Commons license capture ----
{
  const present = parseTmdbPortrait({id: 62, profile_path: '/abc_DEF.jpg'}, '62');
  assert.equal(present.status, 'present'); assert.equal(present.reference, 'https://image.tmdb.org/t/p/w500/abc_DEF.jpg'); assert.equal(present.license, 'TMDB API Terms of Use'); assert.equal(present.attribution, 'TMDB');
  assert.equal(parseTmdbPortrait({id: 62, profile_path: null}, '62').status, 'absent', 'an explicit null profile_path is the proven absence');
  assert.equal(parseTmdbPortrait({id: 62}, '62').status, 'unverified', 'a missing profile_path key is malformed, never an absence');
  assert.equal(parseTmdbPortrait({id: 999, profile_path: '/x.jpg'}, '62').reason, 'id_mismatch');
  assert.equal(parseTmdbPortrait({id: 62, profile_path: 'http://evil/x.jpg'}, '62').status, 'unverified');
  assert.equal(parseTmdbPortrait({id: 62, profile_path: '/x y.jpg'}, '62').status, 'unverified');
  assert.equal(parseTmdbPortrait(null, '62').status, 'unverified');
  assert.equal(parseTmdbPortrait({id: 62, profile_path: '/x.jpg'}, 'bogus').reason, 'bad_key');

  const entity = claims => ({entities: {Q2680: {id: 'Q2680', labels: {}, claims}}});
  assert.deepEqual(parseWikidataP18(entity({P18: [{mainsnak: {datavalue: {value: 'Bruce Willis.jpg'}}}]}), 'Q2680').fileName, 'Bruce Willis.jpg');
  assert.equal(parseWikidataP18(entity({}), 'Q2680').status, 'absent', 'no P18 claim on a proven entity');
  assert.equal(parseWikidataP18(entity({P18: []}), 'Q2680').status, 'absent');
  assert.equal(parseWikidataP18({entities: {Q2680: {missing: ''}}}, 'Q2680').status, 'absent', 'a missing entity is absent with no proof');
  assert.equal(parseWikidataP18({entities: {Q2680: {id: 'Q1', claims: {}}}}, 'Q2680').reason, 'id_mismatch');
  assert.equal(parseWikidataP18(entity({P18: [{mainsnak: {}}]}), 'Q2680').status, 'unverified', 'a malformed first claim is never skipped');
  assert.equal(parseWikidataP18({entities: {Q2680: {labels: {}}}}, 'Q2680').status, 'unverified', 'no claims object is malformed');

  assert.deepEqual(commonsLicense('CC BY-SA 4.0'), {acceptable: true, requiresAttribution: true, shortName: 'CC BY-SA 4.0'});
  assert.equal(commonsLicense('CC BY 2.0').acceptable, true);
  assert.equal(commonsLicense('CC0 1.0 Universal (CC0 1.0) Public Domain Dedication').requiresAttribution, false);
  assert.equal(commonsLicense('Public domain').acceptable, true);
  assert.equal(commonsLicense('GFDL').acceptable, false, 'GFDL is unsupported here');
  assert.equal(commonsLicense('').acceptable, false); assert.equal(commonsLicense(null).shortName, null);

  const commons = (short, extra = {}) => ({query: {pages: {'9': {title: 'File:X.jpg', imageinfo: [{url: 'https://upload.wikimedia.org/x.jpg', mime: 'image/jpeg', extmetadata: {LicenseShortName: {value: short}, ...extra}}]}}}});
  const ok = parseCommonsImage(commons('CC BY-SA 4.0', {Attribution: {value: '<a href="https://example.org">Jane Doe</a>'}}), 'X.jpg');
  assert.equal(ok.status, 'present'); assert.equal(ok.reference, 'https://upload.wikimedia.org/x.jpg'); assert.equal(ok.attribution, 'Jane Doe', 'attribution is captured as plain text');
  assert.equal(parseCommonsImage(commons('CC0 1.0'), 'X.jpg').status, 'present', 'CC0 needs no attribution');
  const gfdl = parseCommonsImage(commons('GFDL', {Attribution: {value: 'Jane Doe'}}), 'X.jpg');
  assert.deepEqual([gfdl.status, gfdl.reference, gfdl.license], ['unusable', null, 'GFDL'], 'an unsupported license is stored unusable and never carries a displayable reference');
  assert.equal(parseCommonsImage(commons('CC BY 4.0'), 'X.jpg').reason, 'license_attribution_missing', 'CC BY without captured attribution is unusable');
  assert.equal(parseCommonsImage({query: {pages: {'9': {missing: ''}}}}, 'X.jpg').status, 'absent', 'a missing Commons file is the verified absence of that file');
  assert.equal(parseCommonsImage({}, 'X.jpg').status, 'unverified');
  assert.equal(parseCommonsImage(commons('CC BY 4.0', {Attribution: {value: 'Jane'}}), 'X.jpg').status, 'present');
  const video = commons('CC BY 4.0', {Attribution: {value: 'Jane'}}); video.query.pages['9'].imageinfo[0].mime = 'video/mp4';
  assert.equal(parseCommonsImage(video, 'X.jpg').reason, 'not_an_image');
}

// ---- lookupPortrait rounds: TMDB one round, Wikidata two rounds, failure never an absence ----
{
  const seen = [];
  const tmdb = await lookupPortrait({source: 'tmdb', key: '62', token: 'tok', fetchImpl: async (url, init) => { seen.push({url: String(url), init}); return respond({id: 62, profile_path: '/p.jpg'})(); }});
  assert.equal(tmdb.status, 'present'); assert.equal(tmdb.proof.responseDigest.length, 64);
  assert.ok(seen[0].url.startsWith('https://api.themoviedb.org/3/person/62')); assert.equal(seen[0].init.headers.authorization, 'Bearer tok');
  const wdBody = {entities: {Q2680: {id: 'Q2680', labels: {}, claims: {P18: [{mainsnak: {datavalue: {value: 'Bruce Willis.jpg'}}}]}}}};
  const commonsBody = {query: {pages: {'9': {imageinfo: [{url: 'https://upload.wikimedia.org/bw.jpg', mime: 'image/jpeg', extmetadata: {LicenseShortName: {value: 'CC BY 3.0'}, Attribution: {value: 'Jane Doe'}}}]}}}};
  const urls = [];
  const routed = async url => { urls.push(String(url)); return String(url).includes('Special:EntityData') ? respond(wdBody)() : respond(commonsBody)(); };
  const wikidata = await lookupPortrait({source: 'wikidata', key: 'Q2680', fetchImpl: routed});
  assert.equal(wikidata.status, 'present'); assert.equal(wikidata.reference, 'https://upload.wikimedia.org/bw.jpg'); assert.equal(wikidata.proof.fileName, 'Bruce Willis.jpg'); assert.ok(wikidata.proof.commonsResponseDigest);
  assert.ok(urls[1].startsWith('https://commons.wikimedia.org/w/api.php?')); assert.ok(decodeURIComponent(urls[1]).includes('File:Bruce Willis.jpg'));
  const failedSecond = await lookupPortrait({source: 'wikidata', key: 'Q2680', fetchImpl: async url => String(url).includes('Special:EntityData') ? respond(wdBody)() : ({status: 503, ok: false, json: async () => ({})})});
  assert.equal(failedSecond.status, 'failed', 'a Commons transport failure is a failure, never an absence');
  let called = false;
  assert.equal((await lookupPortrait({source: 'tmdb', key: 'not-a-key', fetchImpl: async () => { called = true; return respond({})(); }})).status, 'unverified');
  assert.equal(called, false, 'an unproven key never reaches the network');
}

// ---- TMDB present: effect, outcome, receipt and revision in one batch; replay is a noop ----
{
  const file = await world(); const env = await prime(file);
  const before = rev(file);
  const kept = [];
  const result = await stepWork(env, {work: await pwork(env, 'tmdb'), deps: depsOf(file, {fetchImpl: respond({id: 62, name: 'Bruce Willis', profile_path: '/bw.jpg'}), commit: async (e, input) => { kept.push(input); return commitPersonEnrichment(e, input); }}), generation: 7, leaseId: LEASE, now: AT});
  assert.equal(result.status, 'applied'); assert.equal(rev(file), before + 1);
  assert.deepEqual(pstate(file, 'tmdb'), {status: 'complete', reason: 'written', failures: 0});
  const [row] = portraitRows(file);
  assert.deepEqual([row.record_id, row.person_id, row.source, row.status, row.reference, row.license, row.attribution], [PID, PID, 'tmdb', 'present', 'https://image.tmdb.org/t/p/w500/bw.jpg', 'TMDB API Terms of Use', 'TMDB']);
  const stored = sql(file, 'SELECT provenance_json,request_id FROM person_portrait_source')[0];
  const provenance = JSON.parse(stored.provenance_json);
  assert.equal(provenance.key, '62'); assert.equal(provenance.responseDigest.length, 64); assert.equal(provenance.request, stored.request_id);
  assert.equal(sql(file, "SELECT COUNT(*) n FROM canonical_write_receipt WHERE operation='person_enrichment_portrait' AND state='applied'")[0].n, 1);
  assert.deepEqual((await readCanonicalPerson(env, PID)).portrait, {reference: 'https://image.tmdb.org/t/p/w500/bw.jpg', source: 'tmdb', license: 'TMDB API Terms of Use', attribution: 'TMDB', licenseUrl: 'https://www.themoviedb.org/api-terms-of-use', status: 'present', recordId: PID});
  // replay of the same request after a lost acknowledgment: noop, nothing repeated
  assert.equal((await commitPersonEnrichment(env, kept[0])).status, 'noop');
  assert.equal(portraitRows(file).length, 1); assert.equal(rev(file), before + 1);
  assert.deepEqual((await Store.metrics(env)).portrait, {present: 1, absent: 0, unusable: 0, failing: 0});
}

// ---- absent is remembered; a transient failure afterwards never removes a usable portrait ----
{
  const file = await world(); const env = await prime(file);
  const absentBody = {id: 62, name: 'Bruce Willis', profile_path: null};
  const first = await stepWork(env, {work: await pwork(env, 'tmdb'), deps: depsOf(file, {fetchImpl: respond(absentBody)}), generation: 7, leaseId: LEASE, now: AT});
  assert.equal(first.status, 'applied'); assert.deepEqual(pstate(file, 'tmdb'), {status: 'complete', reason: 'absent', failures: 0});
  assert.equal(portraitRows(file)[0].status, 'absent');
  assert.equal((await readCanonicalPerson(env, PID)).portrait.status, 'absent');
  // causal re-arm, then the source recovers with an image: the absent row is replaced by a newer present observation
  exec(file, `INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_changed','${PID}','','',1,'pending','${AT}');`);
  const changed = (await Store.runnableSignals(env, {now: AT})).find(s => s.kind === 'person_changed');
  await Store.consumeSignal(env, {signal: changed, generation: 7, leaseId: LEASE, now: AT});
  const recovered = await stepWork(env, {work: await pwork(env, 'tmdb'), deps: depsOf(file, {fetchImpl: respond({id: 62, name: 'Bruce Willis', profile_path: '/new.jpg'})}), generation: 7, leaseId: LEASE, now: '2026-12-05T10:05:00.000Z'});
  assert.equal(recovered.status, 'applied'); assert.equal(portraitRows(file)[0].reference, 'https://image.tmdb.org/t/p/w500/new.jpg');
  // re-arm again; this time the fetch fails transiently: the usable portrait stands, the unit is backed off
  exec(file, `INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_changed','${PID}','','',2,'pending','${AT}') ON CONFLICT(kind,subject,source,part) DO UPDATE SET version=2,state='pending';`);
  const changed2 = (await Store.runnableSignals(env, {now: AT})).find(s => s.kind === 'person_changed');
  await Store.consumeSignal(env, {signal: changed2, generation: 7, leaseId: LEASE, now: AT});
  const failed = await stepWork(env, {work: await pwork(env, 'tmdb'), deps: depsOf(file, {fetchImpl: async () => { throw new TypeError('net'); }}), generation: 7, leaseId: LEASE, now: '2026-12-05T10:10:00.000Z'});
  assert.equal(failed.outcome.status, 'due'); assert.equal(portraitRows(file)[0].status, 'present', 'a retry error never removes a usable portrait');
  assert.equal((await readCanonicalPerson(env, PID)).portrait.reference, 'https://image.tmdb.org/t/p/w500/new.jpg');
  assert.equal((await Store.metrics(env)).portrait.failing, 1);
}

// ---- Wikidata unusable license: stored as evidence, never displayed; TMDB precedence in the projection ----
{
  const file = await world(); const env = await prime(file);
  const wdFetch = async url => String(url).includes('Special:EntityData')
    ? respond({entities: {Q2680: {id: 'Q2680', labels: {}, claims: {P18: [{mainsnak: {datavalue: {value: 'BW.jpg'}}}]}}}})()
    : respond({query: {pages: {'9': {imageinfo: [{url: 'https://upload.wikimedia.org/bw.jpg', mime: 'image/jpeg', extmetadata: {LicenseShortName: {value: 'GFDL'}, Attribution: {value: 'Jane Doe'}}}]}}}})();
  const result = await stepWork(env, {work: await pwork(env, 'wikidata'), deps: depsOf(file, {fetchImpl: wdFetch}), generation: 7, leaseId: LEASE, now: AT});
  assert.equal(result.status, 'applied'); assert.deepEqual(pstate(file, 'wikidata'), {status: 'complete_with_gaps', reason: 'unusable', failures: 0});
  const [row] = portraitRows(file);
  assert.deepEqual([row.source, row.status, row.reference, row.license], ['wikidata', 'unusable', null, 'GFDL']);
  assert.deepEqual((await readCanonicalPerson(env, PID)).portrait, {reference: null, source: 'wikidata', license: 'GFDL', attribution: 'Jane Doe', licenseUrl: null, status: 'unusable', recordId: PID}, 'an unusable license is never displayed and carries no reference');
  // a usable TMDB portrait outranks the unusable Commons candidate regardless of order
  await stepWork(env, {work: await pwork(env, 'tmdb'), deps: depsOf(file, {fetchImpl: respond({id: 62, name: 'Bruce Willis', profile_path: '/tmdb.jpg'})}), generation: 7, leaseId: LEASE, now: AT});
  const projected = (await readCanonicalPerson(env, PID)).portrait;
  assert.equal(projected.source, 'tmdb'); assert.equal(projected.reference, 'https://image.tmdb.org/t/p/w500/tmdb.jpg');
  assert.deepEqual((await Store.metrics(env)).portrait, {present: 1, absent: 0, unusable: 1, failing: 0});
}

// ---- a stale plan is guarded out whole: no row, no outcome, no revision ----
{
  const file = await world(); const env = await prime(file); const before = rev(file);
  const armed = async (e, input) => { exec(file, `INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('person_changed','${PID}','','',1,'pending','${AT}');`); return commitPersonEnrichment(e, input); };
  const result = await stepWork(env, {work: await pwork(env, 'tmdb'), deps: depsOf(file, {fetchImpl: respond({id: 62, profile_path: '/x.jpg'}), commit: armed}), generation: 7, leaseId: LEASE, now: AT});
  assert.equal(result.status, 'guarded_out');
  assert.deepEqual(portraitRows(file), []); assert.equal(rev(file), before); assert.equal(pstate(file, 'tmdb').status, 'due');
}

// ---- scope off: no fetch, no row, no state ----
{
  const file = await world({scope: false}); const env = envOf(file);
  let called = false;
  const result = await stepWork(env, {work: {personId: PID, part: 'portrait', source: 'tmdb', planEpoch: 0, refreshEpoch: 0, parentEpoch: 0, failures: 0}, deps: depsOf(file, {fetchImpl: async () => { called = true; return respond({})(); }}), generation: 7, leaseId: LEASE, now: AT});
  assert.deepEqual([result.ran, result.reason], [false, 'scope_off']);
  assert.equal(called, false); assert.deepEqual(portraitRows(file), []);
}

// ---- name independence: a portrait failure does not block the name, a nameless TMDB body still proves the portrait ----
{
  const file = await world(); const env = await prime(file);
  const portraitDown = await stepWork(env, {work: await pwork(env, 'tmdb'), deps: depsOf(file, {fetchImpl: async () => ({status: 503, ok: false, json: async () => ({})})}), generation: 7, leaseId: LEASE, now: AT});
  assert.equal(portraitDown.outcome.status, 'due');
  const nameBody = {id: 62, name: 'Bruce Willis', profile_path: '/bad.jpg', translations: {translations: [{iso_639_1: 'ru', data: {name: 'Брюс Уиллис'}}]}, also_known_as: [], external_ids: {}};
  const nameWork = (await Store.dueWork(env, {now: AT, cohort: 'history'})).find(w => w.part === 'name' && w.source === 'tmdb');
  const name = await stepWork(env, {work: nameWork, deps: depsOf(file, {fetchImpl: respond(nameBody)}), generation: 7, leaseId: LEASE, now: AT});
  assert.equal(name.status, 'applied', 'the name lands while the portrait unit is backed off');
  assert.equal(sql(file, "SELECT value FROM person_localization_source WHERE source='tmdb'")[0].value, 'Брюс Уиллис');
  // a body without a name proves nothing for names but its profile_path is a complete portrait answer on the same proven entity
  const nameless = await lookupPortrait({source: 'tmdb', key: '62', fetchImpl: respond({id: 62, profile_path: '/only.jpg'})});
  assert.equal(nameless.status, 'present');
}

// ---- merge keeps provenance and picks by rank; split returns each record its own portrait ----
{
  const file = await world(); const env = await prime(file);
  const TD = 'person:tmdb_director/62';
  exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${TD}','tmdb_director/62',1,'${AT}');`);
  await Members.writeRecordEvidence(env, {at: AT, personId: TD, expectedRevision: 0, records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '62', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}], aliases: [{value: 'Bruce Willis', source: 'tmdb', type: 'credit', observedAt: AT}], credits: []}]});
  seedPortrait(file, PID, PID, 'tmdb', 'present', 'https://image.tmdb.org/t/p/w500/from-actor.jpg');
  seedPortrait(file, TD, TD, 'wikidata', 'present', 'https://upload.wikimedia.org/from-director.jpg', {license: 'CC BY 4.0', attribution: 'Jane Doe'});
  const merged = await Membership.mergePersons(env, {mergeId: 'm:portrait', personIds: [PID, TD], expectedRevisions: {[PID]: rev(file, PID), [TD]: rev(file, TD)}, basis: 'same_key', evidence: {note: 'fixture'}, at: AT});
  assert.equal(merged.survivor, PID);
  const projected = (await readCanonicalPerson(env, PID)).portrait;
  assert.deepEqual([projected.source, projected.reference], ['tmdb', 'https://image.tmdb.org/t/p/w500/from-actor.jpg'], 'the merged Person shows the best-ranked portrait of its members');
  assert.equal(sql(file, `SELECT person_id FROM person_portrait_source WHERE record_id='${TD}'`)[0].person_id, PID, 'the denormalized membership copy followed the record');

  // split (a separate world, the lane test's shape): a letterboxd record leaves the Person; each side keeps its own record's portrait
  const file2 = await world(); const env2 = await prime(file2);
  const LB = 'person:actor/bruce-willis';
  exec(file2, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${LB}','actor/bruce-willis',1,'${AT}');`);
  await Members.writeRecordEvidence(env2, {at: AT, personId: PID, expectedRevision: rev(file2), records: [{recordId: LB, source: 'letterboxd', externalIds: [{scheme: 'letterboxd_person', value: 'bruce-willis', trusted: true, source: 'letterboxd', obtained: 'credit', observedAt: AT}], aliases: [{value: 'Bruce Willis', source: 'letterboxd', type: 'credit', observedAt: AT}], credits: []}]});
  seedPortrait(file2, PID, PID, 'tmdb', 'present', 'https://image.tmdb.org/t/p/w500/from-actor.jpg');
  seedPortrait(file2, LB, PID, 'wikidata', 'present', 'https://upload.wikimedia.org/from-letterboxd.jpg', {license: 'CC BY 4.0', attribution: 'Jane Doe'});
  const split = await Membership.splitPerson(env2, {splitId: 's:portrait', personId: PID, expectedRevision: rev(file2), separate: [LB], basis: 'split', at: AT});
  const fresh = split.created[0].personId;
  assert.equal((await readCanonicalPerson(env2, PID)).portrait.reference, 'https://image.tmdb.org/t/p/w500/from-actor.jpg');
  assert.equal((await readCanonicalPerson(env2, fresh)).portrait.reference, 'https://upload.wikimedia.org/from-letterboxd.jpg', 'a separated Person never inherits the portrait of the record it left');
  assert.equal(sql(file2, `SELECT person_id FROM person_portrait_source WHERE record_id='${LB}'`)[0].person_id, fresh);
}

// ---- the absent table is the proven inert state: reader reports absent, the writer fails closed and writes nothing ----
{
  const file = await world({staged: false}); const env = await prime(file);
  assert.deepEqual((await readCanonicalPerson(env, PID)).portrait, {reference: null, source: null, license: null, attribution: null, licenseUrl: null, status: 'absent', recordId: null});
  const before = rev(file);
  await assert.rejects(stepWork(env, {work: await pwork(env, 'tmdb'), deps: depsOf(file, {fetchImpl: respond({id: 62, profile_path: '/x.jpg'})}), generation: 7, leaseId: LEASE, now: AT}), error => /film_person|no such table/i.test(error.code || error.message));
  assert.equal(rev(file), before); assert.equal(pstate(file, 'tmdb').status, 'due', 'no outcome was recorded against a schema that cannot store the row');
  assert.deepEqual((await Store.metrics(env)).portrait, {present: 0, absent: 0, unusable: 0, failing: 0});
}

console.log('person portrait (AIR-757): ok');
