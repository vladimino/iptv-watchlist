import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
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
const world = async ({scope = true, staged = true, pidWikidata = true} = {}) => {
  const file = base.replace(/\.sqlite$/, '-pt' + (n++) + '.sqlite'); fs.copyFileSync(base, file);
  exec(file, `UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`);
  if (staged) exec(file, STAGED);
  if (scope) exec(file, `INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('person',1,1,1,'${AT}');`);
  exec(file, `INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'active',7,3,'${AT}','owner');INSERT INTO projection_run (projection,lease_id,lease_until,started_at) VALUES ('catalog_enrichment','${LEASE}','2026-12-05T12:00:00.000Z','${AT}');INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${PID}','tmdb_actor/62',1,'${AT}');`);
  exec(file, BASELINE);
  await Members.writeRecordEvidence(envOf(file), {at: AT, personId: PID, expectedRevision: 0, records: [{recordId: PID, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '62', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}, ...(pidWikidata ? [{scheme: 'wikidata', value: 'Q2680', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}] : [])], aliases: [{value: 'Bruce Willis', source: 'tmdb', type: 'credit', observedAt: AT}], credits: []}]});
  return file;
};
const prime = async file => { const env = envOf(file); for (const signal of await Store.runnableSignals(env, {now: AT})) await Store.consumeSignal(env, {signal, generation: 7, leaseId: LEASE, now: AT}); return env; };
const pwork = async (env, source, personId = PID) => (await Store.dueWork(env, {now: AT, cohort: 'history'})).find(w => w.personId === personId && w.part === 'portrait' && w.source === source) || (await Store.dueWork(env, {now: AT, cohort: 'new'})).find(w => w.personId === personId && w.part === 'portrait' && w.source === source);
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
  const claim = (value, rank) => ({rank, mainsnak: {datavalue: {type: 'string', value}}});
  assert.deepEqual(parseWikidataP18(entity({P18: [claim('Bruce Willis.jpg', 'normal')]}), 'Q2680').fileName, 'Bruce Willis.jpg');
  assert.equal(parseWikidataP18(entity({P18: [claim('Deprecated.jpg', 'deprecated'), claim('Normal.jpg', 'normal')]}), 'Q2680').fileName, 'Normal.jpg', 'a deprecated claim is never selected, whatever its array position');
  assert.equal(parseWikidataP18(entity({P18: [claim('Normal.jpg', 'normal'), claim('Preferred.jpg', 'preferred')]}), 'Q2680').fileName, 'Preferred.jpg', 'rank beats array order: preferred wins over an earlier normal claim');
  assert.equal(parseWikidataP18(entity({P18: [claim('Only.jpg', 'deprecated')]}), 'Q2680').status, 'absent', 'a deprecated-only P18 is no current claim');
  assert.equal(parseWikidataP18(entity({P18: [{rank: 'preferred', mainsnak: {}}, claim('Normal.jpg', 'normal')]}), 'Q2680').fileName, 'Normal.jpg', 'the first WELL-FORMED claim in rank order wins');
  assert.equal(parseWikidataP18(entity({}), 'Q2680').status, 'absent', 'no P18 claim on a proven entity');
  assert.equal(parseWikidataP18(entity({P18: []}), 'Q2680').status, 'absent');
  const missing = parseWikidataP18({entities: {Q2680: {missing: ''}}}, 'Q2680');
  assert.equal(missing.status, 'absent', 'a missing entity is absent');
  assert.deepEqual([missing.proof.key, missing.proof.requestBound], ['Q2680', true], 'a missing entity still carries request-bound proof for the requested key, never keyless evidence');
  assert.equal(parseWikidataP18({entities: {Q2680: {id: 'Q1', claims: {}}}}, 'Q2680').reason, 'id_mismatch');
  assert.equal(parseWikidataP18(entity({P18: [{mainsnak: {}}]}), 'Q2680').status, 'unverified', 'claims that exist but are all malformed are unverified, never an absence');
  assert.equal(parseWikidataP18({entities: {Q2680: {labels: {}}}}, 'Q2680').status, 'unverified', 'no claims object is malformed');

  assert.deepEqual(commonsLicense('CC BY-SA 4.0'), {acceptable: true, requiresAttribution: true, requiresLink: true, family: 'cc-by-sa', version: '4.0', shortName: 'CC BY-SA 4.0'});
  assert.equal(commonsLicense('CC BY 2.0').acceptable, true);
  assert.equal(commonsLicense('CC BY-SA 3.0 Unported').acceptable, true);
  assert.equal(commonsLicense('CC BY 2.0 fr').acceptable, true);
  assert.equal(commonsLicense('CC0 1.0 Universal (CC0 1.0) Public Domain Dedication').requiresAttribution, false);
  assert.equal(commonsLicense('CC0 1.0').acceptable, true);
  assert.equal(commonsLicense('Public domain').acceptable, true);
  assert.equal(commonsLicense('GFDL').acceptable, false, 'GFDL is unsupported here');
  assert.equal(commonsLicense('CC BY-NC 4.0').acceptable, false, 'NC is not a supported family');
  assert.equal(commonsLicense('CC BY-ND 4.0').acceptable, false, 'ND is not a supported family');
  assert.equal(commonsLicense('CC BY-NC-SA 4.0').acceptable, false);
  assert.equal(commonsLicense('CC BY-SA 4.0 XYZ').acceptable, false, 'an unknown suffix is not a supported license');
  assert.equal(commonsLicense('CC BY-SA 9.9').acceptable, false, 'an unreal version is not a supported license');
  for (const bogus of ['CC BY 4.9', 'CC BY-SA 1.1', 'CC BY 2.1', 'CC BY-SA 0.0', 'CC BY 4.0 Unported', 'CC BY 4.0 de', 'CC BY-SA 1.0 de', 'CC BY 3.0 zz', 'CC BY-SA 2.5 xx', 'CC BY 2.5 de', 'CC BY-SA 2.5 de', 'CC BY 2.5 uk', 'CC BY-SA 2.5 uk', 'CC BY 3.0 uk', 'CC BY-SA 3.0 uk', 'CC BY-SA 2.5 fr', 'CC BY 2.0 Unported', 'CC BY-SA 3.0 de extra']) assert.equal(commonsLicense(bogus).acceptable, false, bogus + ' is an in-range or invented license that Creative Commons never published');
  for (const real of ['CC BY 1.0', 'CC BY 2.0', 'CC BY 2.5', 'CC BY 3.0', 'CC BY 4.0', 'CC BY-SA 1.0', 'CC BY-SA 2.0', 'CC BY-SA 2.5', 'CC BY-SA 3.0', 'CC BY-SA 4.0', 'CC BY-SA 3.0 Unported', 'CC BY 3.0 de', 'CC BY-SA 2.0 fr', 'CC BY 2.0 de', 'CC BY-SA 3.0 de', 'CC BY 2.0 uk', 'CC BY-SA 2.0 uk']) assert.equal(commonsLicense(real).acceptable, true, real + ' is a published license');
  assert.deepEqual([commonsLicense('CC BY-SA 3.0 de').jurisdiction, commonsLicense('CC BY-SA 3.0').jurisdiction], ['de', undefined], 'the jurisdiction is part of the verdict identity');
  assert.equal(commonsLicense('Public domain nonsense').acceptable, false, 'public domain must be exact, not a prefix');
  assert.equal(commonsLicense('').acceptable, false); assert.equal(commonsLicense(null).shortName, null);

  const commons = (short, extra = {}) => ({query: {pages: {'9': {title: 'File:X.jpg', imageinfo: [{url: 'https://upload.wikimedia.org/x.jpg', mime: 'image/jpeg', extmetadata: {LicenseShortName: {value: short}, ...extra}}]}}}});
  const BY_LINK = {'LicenseUrl': {value: 'https://creativecommons.org/licenses/by/4.0/'}};
  const ok = parseCommonsImage(commons('CC BY-SA 4.0', {Attribution: {value: '<a href="x">Jane Doe</a>'}, LicenseUrl: {value: 'https://creativecommons.org/licenses/by-sa/4.0/'}}), 'X.jpg');
  assert.equal(ok.status, 'present'); assert.equal(ok.reference, 'https://upload.wikimedia.org/x.jpg'); assert.equal(ok.attribution, 'Jane Doe', 'attribution is captured as plain text'); assert.equal(ok.fileTitle, 'File:X.jpg');
  assert.equal(parseCommonsImage(commons('CC0 1.0'), 'X.jpg').status, 'present', 'CC0 needs no attribution or link');
  const gfdl = parseCommonsImage(commons('GFDL', {Attribution: {value: 'Jane Doe'}}), 'X.jpg');
  assert.deepEqual([gfdl.status, gfdl.reference, gfdl.license], ['unusable', null, 'GFDL'], 'an unsupported license is stored unusable and never carries a displayable reference');
  assert.equal(parseCommonsImage(commons('CC BY-NC 4.0', {Attribution: {value: 'Jane'}, ...BY_LINK}), 'X.jpg').status, 'unusable', 'NC is unusable even with attribution and link');
  assert.equal(parseCommonsImage(commons('CC BY 4.0'), 'X.jpg').reason, 'license_attribution_missing', 'CC BY without captured attribution is unusable');
  assert.equal(parseCommonsImage(commons('CC BY 4.0', {Attribution: {value: 'Jane'}}), 'X.jpg').reason, 'license_link_unusable', 'CC BY without a usable license link is unusable');
  assert.equal(parseCommonsImage(commons('CC BY 4.0', {Attribution: {value: 'Jane'}, LicenseUrl: {value: 'http://insecure.example/deed'}}), 'X.jpg').reason, 'license_link_unusable', 'a non-https license link is not usable');
  assert.equal(parseCommonsImage(commons('CC BY 4.0', {Attribution: {value: 'Jane'}, ...BY_LINK}), 'X.jpg').status, 'present');
  assert.equal(parseCommonsImage({query: {pages: {'9': {title: 'File:X.jpg', missing: ''}}}}, 'X.jpg').status, 'absent', 'a proven missing Commons file is the verified absence of that file');
  assert.equal(parseCommonsImage({query: {pages: {'9': {missing: ''}}}}, 'X.jpg').status, 'unverified', 'a titleless missing page proves nothing about the requested file');
  assert.equal(parseCommonsImage(commons('CC BY 4.0', {Attribution: {value: 'Jane'}, ...BY_LINK}), 'Other.jpg').reason, 'title_mismatch', 'a page for another file is a mismatched response, not evidence');
  assert.equal(parseCommonsImage({}, 'X.jpg').status, 'unverified');
  const redirected = commons('CC BY 4.0', {Attribution: {value: 'Jane'}, ...BY_LINK});
  redirected.query.pages['9'].title = 'File:New Name.jpg'; redirected.query.redirects = [{from: 'File:X.jpg', to: 'File:New Name.jpg'}];
  const viaRedirect = parseCommonsImage(redirected, 'X.jpg');
  assert.equal(viaRedirect.status, 'present', 'an API-proven redirect to the answered title is accepted');
  assert.equal(viaRedirect.fileTitle, 'File:New Name.jpg', 'the resolved title is kept for the proof');
  const linked = (short, url) => parseCommonsImage(commons(short, {Attribution: {value: 'Jane'}, LicenseUrl: {value: url}}), 'X.jpg');
  assert.equal(linked('CC BY 4.0', 'https://creativecommons.org/licenses/by/4.0/deed.en').status, 'present', 'the canonical deed link of the same family and version is accepted');
  assert.equal(linked('CC BY-SA 3.0 de', 'https://creativecommons.org/licenses/by-sa/3.0/de/').status, 'present', 'a ported license needs its own jurisdiction link');
  assert.equal(linked('CC BY 2.5 de', 'https://creativecommons.org/licenses/by/2.5/de/').reason, 'license_unsupported', 'a pair CC never published (German 2.5) is unusable even with a syntactically matching canonical URL');
  assert.equal(linked('CC BY 2.0 de', 'https://creativecommons.org/licenses/by/2.0/de/').status, 'present', 'the real German 2.0 port with its matching link is present');
  assert.equal(linked('CC BY-SA 3.0 de', 'https://creativecommons.org/licenses/by-sa/3.0/de/deed.de').status, 'present', 'the real German 3.0 port with its matching link is present');
  for (const [short, path] of [['CC BY 2.5 uk', 'by/2.5/uk'], ['CC BY-SA 2.5 uk', 'by-sa/2.5/uk'], ['CC BY 3.0 uk', 'by/3.0/uk'], ['CC BY-SA 3.0 uk', 'by-sa/3.0/uk']]) assert.equal(linked(short, 'https://creativecommons.org/licenses/' + path + '/').reason, 'license_unsupported', short + ': England & Wales has only 2.0, so a matching-shaped link does not make it a published license');
  for (const [short, path] of [['CC BY 2.0 uk', 'by/2.0/uk'], ['CC BY-SA 2.0 uk', 'by-sa/2.0/uk']]) assert.equal(linked(short, 'https://creativecommons.org/licenses/' + path + '/').status, 'present', short + ' is the real England & Wales port');
  assert.equal(linked('CC BY 4.0', 'https://example.com/licenses/by/4.0/').reason, 'license_link_unusable', 'an arbitrary https site is not a license link');
  assert.equal(linked('CC BY 4.0', 'https://creativecommons.org/licenses/by-nc/4.0/').reason, 'license_link_unusable', 'a link to a different (BY-NC) license conflicts with the named license');
  assert.equal(linked('CC BY 4.0', 'https://creativecommons.org/licenses/by/3.0/').reason, 'license_link_unusable', 'a link of another version conflicts');
  assert.equal(linked('CC BY-SA 4.0', 'https://creativecommons.org/licenses/by/4.0/').reason, 'license_link_unusable', 'a link of another family conflicts');
  assert.equal(linked('CC BY-SA 3.0', 'https://creativecommons.org/licenses/by-sa/3.0/de/').reason, 'license_link_unusable', 'an unported license cannot carry a jurisdiction link');
  assert.equal(linked('CC BY-SA 3.0 de', 'https://creativecommons.org/licenses/by-sa/3.0/').reason, 'license_link_unusable', 'a ported license cannot carry the generic link');
  assert.equal(linked('CC BY 4.0', 'https://creativecommons.org.evil.example/licenses/by/4.0/').reason, 'license_link_unusable', 'a lookalike host is not creativecommons.org');
  assert.equal(linked('CC BY 4.0', 'https://creativecommons.org/licenses/by/4.0/?next=http://x').reason, 'license_link_unusable', 'a query string is not a canonical license URI');
  assert.equal(linked('CC BY 4.9', 'https://creativecommons.org/licenses/by/4.9/').reason, 'license_unsupported', 'an in-range bogus version is unusable even with a well-formed link');
  assert.equal(parseCommonsImage(commons('GFDL', {Attribution: {value: 'Jane'}, LicenseUrl: {value: 'https://example.com/x'}}), 'X.jpg').status, 'unusable');
  // normalized -> redirect is a two-hop chain through the API metadata; an ambiguous page set and a conflicting source title prove nothing
  const chained = commons('CC BY 4.0', {Attribution: {value: 'Jane'}, ...BY_LINK});
  chained.query.pages['9'].title = 'File:Final.jpg'; chained.query.normalized = [{from: 'File:x_y.jpg', to: 'File:X y.jpg'}]; chained.query.redirects = [{from: 'File:X y.jpg', to: 'File:Final.jpg'}];
  const viaChain = parseCommonsImage(chained, 'x_y.jpg');
  assert.deepEqual([viaChain.status, viaChain.fileTitle], ['present', 'File:Final.jpg'], 'a normalized -> redirect chain resolves to the answered title');
  const brokenChain = commons('CC BY 4.0', {Attribution: {value: 'Jane'}, ...BY_LINK});
  brokenChain.query.pages['9'].title = 'File:Final.jpg'; brokenChain.query.redirects = [{from: 'File:Unrelated.jpg', to: 'File:Final.jpg'}];
  assert.equal(parseCommonsImage(brokenChain, 'x_y.jpg').reason, 'title_mismatch', 'a hop that does not chain from the requested title proves nothing');
  const conflicting = commons('CC BY 4.0', {Attribution: {value: 'Jane'}, ...BY_LINK});
  conflicting.query.pages['9'].title = 'File:Final.jpg'; conflicting.query.redirects = [{from: 'File:X.jpg', to: 'File:Final.jpg'}, {from: 'File:X.jpg', to: 'File:Other.jpg'}];
  assert.equal(parseCommonsImage(conflicting, 'X.jpg').reason, 'title_mismatch', 'one source title with two targets is ambiguous');
  const manyPages = commons('CC BY 4.0', {Attribution: {value: 'Jane'}, ...BY_LINK});
  manyPages.query.pages['10'] = {title: 'File:Other.jpg', missing: ''};
  assert.deepEqual([parseCommonsImage(manyPages, 'X.jpg').status, parseCommonsImage(manyPages, 'X.jpg').reason], ['unverified', 'ambiguous_pages'], 'an ambiguous page set is never evidence, whichever object comes first');
  assert.equal(parseCommonsImage({query: {pages: []}}, 'X.jpg').status, 'unverified'); assert.equal(parseCommonsImage({query: {pages: {}}}, 'X.jpg').status, 'unverified');
  const video = commons('CC BY 4.0', {Attribution: {value: 'Jane'}, ...BY_LINK}); video.query.pages['9'].imageinfo[0].mime = 'video/mp4';
  assert.equal(parseCommonsImage(video, 'X.jpg').reason, 'not_an_image');
  const noMime = commons('CC BY 4.0', {Attribution: {value: 'Jane'}, ...BY_LINK}); delete noMime.query.pages['9'].imageinfo[0].mime;
  assert.equal(parseCommonsImage(noMime, 'X.jpg').reason, 'not_an_image', 'mime is required: an unproven media type is never present');
}

// ---- lookupPortrait rounds: TMDB one round, Wikidata two rounds, failure never an absence ----
{
  const seen = [];
  const tmdb = await lookupPortrait({source: 'tmdb', key: '62', token: 'tok', fetchImpl: async (url, init) => { seen.push({url: String(url), init}); return respond({id: 62, profile_path: '/p.jpg'})(); }});
  assert.equal(tmdb.status, 'present'); assert.equal(tmdb.proof.responseDigest.length, 64);
  assert.ok(seen[0].url.startsWith('https://api.themoviedb.org/3/person/62')); assert.equal(seen[0].init.headers.authorization, 'Bearer tok');
  const wdBody = {entities: {Q2680: {id: 'Q2680', labels: {}, claims: {P18: [{rank: 'normal', mainsnak: {datavalue: {type: 'string', value: 'Bruce Willis.jpg'}}}]}}}};
  const commonsBody = {query: {pages: {'9': {title: 'File:Bruce Willis.jpg', imageinfo: [{url: 'https://upload.wikimedia.org/bw.jpg', mime: 'image/jpeg', extmetadata: {LicenseShortName: {value: 'CC BY 3.0'}, LicenseUrl: {value: 'https://creativecommons.org/licenses/by/3.0/'}, Attribution: {value: 'Jane Doe'}}}]}}}};
  const urls = [];
  const routed = async url => { urls.push(String(url)); return String(url).includes('Special:EntityData') ? respond(wdBody)() : respond(commonsBody)(); };
  const wikidata = await lookupPortrait({source: 'wikidata', key: 'Q2680', fetchImpl: routed});
  assert.equal(wikidata.status, 'present'); assert.equal(wikidata.reference, 'https://upload.wikimedia.org/bw.jpg'); assert.equal(wikidata.proof.fileName, 'Bruce Willis.jpg'); assert.ok(wikidata.proof.commonsResponseDigest);
  assert.equal(wikidata.proof.fileTitle, 'File:Bruce Willis.jpg', 'the resolved Commons title is kept in the proof');
  assert.ok(urls[1].startsWith('https://commons.wikimedia.org/w/api.php?')); assert.ok(decodeURIComponent(urls[1]).includes('File:Bruce Willis.jpg'));
  assert.ok(decodeURIComponent(urls[1]).includes('iiprop=url|extmetadata|mime'), 'the exact request asks for the documented mime property');
  assert.ok(!decodeURIComponent(urls[1]).includes('mimetype'), 'the invalid mimetype property is never sent');
  const mismatched = await lookupPortrait({source: 'wikidata', key: 'Q2680', fetchImpl: async url => String(url).includes('Special:EntityData') ? respond(wdBody)() : respond({query: {pages: {'9': {title: 'File:Someone Else.jpg', imageinfo: [{url: 'https://upload.wikimedia.org/x.jpg', mime: 'image/jpeg', extmetadata: {LicenseShortName: {value: 'CC BY 3.0'}, LicenseUrl: {value: 'https://creativecommons.org/licenses/by/3.0/'}, Attribution: {value: 'Jane Doe'}}}]}}}})()});
  assert.deepEqual([mismatched.status, mismatched.reason], ['unverified', 'title_mismatch'], 'a Commons page for another file proves nothing about the requested file');
  const notFound = await lookupPortrait({source: 'wikidata', key: 'Q2680', fetchImpl: async () => ({status: 404, ok: false, json: async () => ({})})});
  assert.deepEqual([notFound.status, notFound.proof.key, notFound.proof.requestBound], ['absent', 'Q2680', true], 'an HTTP 404 is a request-bound absence for the requested key, never keyless evidence');
  const endpoint404 = await lookupPortrait({source: 'wikidata', key: 'Q2680', fetchImpl: async url => String(url).includes('Special:EntityData') ? respond(wdBody)() : ({status: 404, ok: false, json: async () => ({})})});
  assert.deepEqual([endpoint404.status, endpoint404.reason], ['failed', 'http_404'], 'a 404 of the Commons API endpoint names no file: it is a failed/unverified round, never the absence of the file');
  assert.equal(endpoint404.proof.key, 'Q2680', 'the failure stays bound to the requested key');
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
  assert.deepEqual((await Store.metrics(env)).portrait, {present: 1, absent: 0, unusable: 0, failing: 0}, 'effective coverage counts the Person once');
  assert.deepEqual((await Store.metrics(env)).portraitSources, {present: 1, absent: 0, unusable: 0}, 'source-row counts are labelled separately');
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

// ---- a Commons endpoint 404 never erases an existing usable Wikidata portrait; only a title-bound missing page is absence ----
{
  const file = await world(); const env = await prime(file);
  seedPortrait(file, PID, PID, 'wikidata', 'present', 'https://upload.wikimedia.org/kept.jpg', {license: 'CC BY 4.0', attribution: 'Jane Doe'});
  const p18 = respond({entities: {Q2680: {id: 'Q2680', labels: {}, claims: {P18: [{rank: 'normal', mainsnak: {datavalue: {type: 'string', value: 'BW.jpg'}}}]}}}});
  const route = commonsAnswer => async url => String(url).includes('Special:EntityData') ? p18() : commonsAnswer();
  const failed = await stepWork(env, {work: await pwork(env, 'wikidata'), deps: depsOf(file, {fetchImpl: route(async () => ({status: 404, ok: false, json: async () => ({})}))}), generation: 7, leaseId: LEASE, now: AT});
  assert.equal(failed.outcome.status, 'due', 'a Commons endpoint 404 backs the unit off as a failure');
  const [kept] = portraitRows(file);
  assert.deepEqual([kept.status, kept.reference], ['present', 'https://upload.wikimedia.org/kept.jpg'], 'the stored usable portrait survives the endpoint 404');
  assert.equal((await readCanonicalPerson(env, PID)).portrait.reference, 'https://upload.wikimedia.org/kept.jpg');
  assert.equal(portraitRows(file).length, 1, 'no keyless or absent row was written');
}

// ---- failing is a conditional work-row count, not the size of the whole cohort/source/status group ----
{
  const file = await world(); const env = await prime(file);
  const OTHER = 'person:tmdb_actor/99';
  exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${OTHER}','tmdb_actor/99',1,'${AT}');`);
  exec(file, `INSERT INTO person_enrichment_state (person_id,part,source,status,cohort,due_since,failures,updated_at) SELECT '${OTHER}',part,source,status,cohort,due_since,0,updated_at FROM person_enrichment_state WHERE person_id='${PID}' AND part='portrait' AND source='tmdb';`);
  exec(file, `UPDATE person_enrichment_state SET failures=2 WHERE person_id='${PID}' AND part='portrait' AND source='tmdb';`);
  const group = sql(file, "SELECT COUNT(*) n FROM person_enrichment_state WHERE part='portrait' AND source='tmdb' AND status IN ('due','deferred_repair')")[0].n;
  assert.equal(Number(group), 2, 'the mixed group holds a zero-failure row and a failing row');
  assert.equal((await Store.metrics(env)).portrait.failing, 1, 'only the row with failures counts, never the whole group');
}

// ---- Wikidata unusable license: stored as evidence, never displayed; TMDB precedence in the projection ----
{
  const file = await world(); const env = await prime(file);
  const wdFetch = async url => String(url).includes('Special:EntityData')
    ? respond({entities: {Q2680: {id: 'Q2680', labels: {}, claims: {P18: [{rank: 'normal', mainsnak: {datavalue: {type: 'string', value: 'BW.jpg'}}}]}}}})()
    : respond({query: {pages: {'9': {title: 'File:BW.jpg', imageinfo: [{url: 'https://upload.wikimedia.org/bw.jpg', mime: 'image/jpeg', extmetadata: {LicenseShortName: {value: 'GFDL'}, Attribution: {value: 'Jane Doe'}}}]}}}})();
  const result = await stepWork(env, {work: await pwork(env, 'wikidata'), deps: depsOf(file, {fetchImpl: wdFetch}), generation: 7, leaseId: LEASE, now: AT});
  assert.equal(result.status, 'applied'); assert.deepEqual(pstate(file, 'wikidata'), {status: 'complete_with_gaps', reason: 'unusable', failures: 0});
  const [row] = portraitRows(file);
  assert.deepEqual([row.source, row.status, row.reference, row.license], ['wikidata', 'unusable', null, 'GFDL']);
  assert.deepEqual((await readCanonicalPerson(env, PID)).portrait, {reference: null, source: 'wikidata', license: 'GFDL', attribution: 'Jane Doe', licenseUrl: null, status: 'unusable', recordId: PID}, 'an unusable license is never displayed and carries no reference');
  // a usable TMDB portrait outranks the unusable Commons candidate regardless of order
  await stepWork(env, {work: await pwork(env, 'tmdb'), deps: depsOf(file, {fetchImpl: respond({id: 62, name: 'Bruce Willis', profile_path: '/tmdb.jpg'})}), generation: 7, leaseId: LEASE, now: AT});
  const projected = (await readCanonicalPerson(env, PID)).portrait;
  assert.equal(projected.source, 'tmdb'); assert.equal(projected.reference, 'https://image.tmdb.org/t/p/w500/tmdb.jpg');
  assert.deepEqual((await Store.metrics(env)).portrait, {present: 1, absent: 0, unusable: 0, failing: 0}, 'effective coverage: the Person is present once, never present+unusable at once');
  assert.deepEqual((await Store.metrics(env)).portraitSources, {present: 1, absent: 0, unusable: 1}, 'source rows keep both answers at their own level');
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

// ---- record-bound negative evidence: a 404 for the key a NON-FIRST record carries lands on that record alone ----
{
  const file = await world({pidWikidata: false}); const env = await prime(file);
  const LB = 'person:actor/bruce-willis';
  exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${LB}','actor/bruce-willis',1,'${AT}');`);
  await Members.writeRecordEvidence(env, {at: AT, personId: PID, expectedRevision: rev(file), records: [{recordId: LB, source: 'letterboxd', externalIds: [{scheme: 'letterboxd_person', value: 'bruce-willis', trusted: true, source: 'letterboxd', obtained: 'credit', observedAt: AT}, {scheme: 'wikidata', value: 'Q2680', trusted: true, source: 'tmdb', obtained: 'external_ids', observedAt: AT}], aliases: [{value: 'Bruce Willis', source: 'letterboxd', type: 'credit', observedAt: AT}], credits: []}]});
  for (const signal of await Store.runnableSignals(env, {now: AT})) await Store.consumeSignal(env, {signal, generation: 7, leaseId: LEASE, now: AT});
  const tmdbStep = await stepWork(env, {work: await pwork(env, 'tmdb'), deps: depsOf(file, {fetchImpl: respond({id: 62, name: 'Bruce Willis', profile_path: '/actor.jpg'})}), generation: 7, leaseId: LEASE, now: AT});
  assert.equal(tmdbStep.status, 'applied');
  const wdStep = await stepWork(env, {work: await pwork(env, 'wikidata'), deps: depsOf(file, {fetchImpl: async () => ({status: 404, ok: false, json: async () => ({})})}), generation: 7, leaseId: LEASE, now: AT});
  assert.equal(wdStep.status, 'applied', 'the request-bound absence is a settled answer for the carrier record');
  const rows = portraitRows(file);
  assert.deepEqual(rows.map(r => [r.record_id, r.source, r.status]), [[LB, 'wikidata', 'absent'], [PID, 'tmdb', 'present']]);
  assert.equal(rows.find(r => r.record_id === PID).reference, 'https://image.tmdb.org/t/p/w500/actor.jpg', "the other record's negative answer never overwrites this record's portrait");
  const provenance = JSON.parse(sql(file, `SELECT provenance_json FROM person_portrait_source WHERE record_id='${LB}'`)[0].provenance_json);
  assert.deepEqual([provenance.key, provenance.requestBound], ['Q2680', true], 'the negative row is bound to the requested key its carrier holds');
  const split = await Membership.splitPerson(env, {splitId: 's:negative', personId: PID, expectedRevision: rev(file), separate: [LB], basis: 'split', at: AT});
  const fresh = split.created[0].personId;
  assert.equal((await readCanonicalPerson(env, PID)).portrait.reference, 'https://image.tmdb.org/t/p/w500/actor.jpg');
  const separated = (await readCanonicalPerson(env, fresh)).portrait;
  assert.deepEqual([separated.status, separated.recordId], ['absent', LB], 'the negative evidence follows its own record after split, never the other human');
}

// ---- an unreadable membership probe refuses the whole decision; a readable one lands it whole ----
{
  const file = await world(); const env = await prime(file);
  const TD = 'person:tmdb_director/62';
  exec(file, `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${TD}','tmdb_director/62',1,'${AT}');`);
  await Members.writeRecordEvidence(env, {at: AT, personId: TD, expectedRevision: 0, records: [{recordId: TD, source: 'tmdb', externalIds: [{scheme: 'tmdb_person', value: '62', trusted: true, source: 'tmdb', obtained: 'credit', observedAt: AT}], aliases: [{value: 'Bruce Willis', source: 'tmdb', type: 'credit', observedAt: AT}], credits: []}]});
  seedPortrait(file, PID, PID, 'tmdb', 'present', 'https://image.tmdb.org/t/p/w500/from-actor.jpg');
  seedPortrait(file, TD, TD, 'wikidata', 'present', 'https://upload.wikimedia.org/from-director.jpg');
  const revs = {[PID]: rev(file, PID), [TD]: rev(file, TD)};
  const membersBefore = sql(file, 'SELECT record_id,person_id FROM person_record ORDER BY record_id');
  const blind = {DB: d1Standin(file, {onQuery: async text => { if (/sqlite_master/.test(text) && /person_portrait_source/.test(text)) throw new Error('probe unreadable'); }})};
  await assert.rejects(Membership.mergePersons(blind, {mergeId: 'm:blind', personIds: [PID, TD], expectedRevisions: revs, basis: 'same_key', evidence: {note: 'fixture'}, at: AT}), error => error.code === 'film_person_unavailable');
  assert.deepEqual(sql(file, 'SELECT record_id,person_id FROM person_record ORDER BY record_id'), membersBefore, 'membership unchanged when the probe is unreadable');
  assert.deepEqual([rev(file, PID), rev(file, TD)], [revs[PID], revs[TD]], 'no revision moved behind an unreadable probe');
  assert.equal(sql(file, `SELECT person_id FROM person_portrait_source WHERE record_id='${TD}'`)[0].person_id, TD, 'no incomplete denormalized move');
  const merged = await Membership.mergePersons(env, {mergeId: 'm:blind', personIds: [PID, TD], expectedRevisions: revs, basis: 'same_key', evidence: {note: 'fixture'}, at: AT});
  assert.equal(merged.survivor, PID);
  assert.equal(sql(file, `SELECT person_id FROM person_portrait_source WHERE record_id='${TD}'`)[0].person_id, PID, 'with a readable probe the portrait copy moves in the same batch');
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
