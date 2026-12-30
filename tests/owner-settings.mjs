// ADR 0291 amendment 5: migration 0114, the owner settings store, the owner-only write route on the built Worker and the consumers. Offline scratch sqlite; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {OWNER_SETTINGS, readCollectionLimits, readHomeFinds, readOwnerSettings, validOwnerSetting, writeOwnerSetting} from '../src/owner-settings.js';
import {NOTIFICATION_RULE_DEFAULTS, notificationRules} from '../src/notification-reconciler.js';

const M114 = fs.readFileSync('migrations/0114_owner_setting.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\nBEGIN;\n' + text + '\nCOMMIT;', encoding: 'utf8', maxBuffer: 1 << 28});
const dump = file => String(sqliteSync([file, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 30}).stdout);
const version = file => Number(sql(file, 'SELECT version FROM schema_contract WHERE id=1')[0].version);
const objects = file => sql(file, "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
const refuse = (file, text, label) => { const before = dump(file); assert.notEqual(run(file, text).status, 0, label + ' aborts'); assert.equal(dump(file), before, label + ' changes nothing'); };

// ---- the migration ----
refuse(migrated(112), M114, 'version 112');
for (const [label, statement] of [
  ['version 114 already', 'UPDATE schema_contract SET version=114 WHERE id=1;'],
  ['no-downgrade trigger missing', 'DROP TRIGGER schema_contract_no_downgrade;'],
  ['name taken', 'CREATE TABLE owner_setting_history (x);'],
]) { const file = migrated(113); assert.equal(run(file, statement).status, 0); refuse(file, M114, label); }
const file = migrated(113), before = objects(file);
const env = {DB: d1Standin(file)};
assert.deepEqual(await readOwnerSettings(env), {available: false, reason: 'schema_missing', rows: {}});
assert.deepEqual(await notificationRules(env), NOTIFICATION_RULE_DEFAULTS, 'without the table the constants apply');
await assert.rejects(readOwnerSettings({DB: {prepare: () => { throw new Error('D1_ERROR: overloaded'); }}}), /overloaded/, 'a failed read is never a default');
assert.equal(run(file, M114).status, 0);
assert.equal(version(file), 114);
const added = objects(file).filter(o => !before.some(b => b.name === o.name));
assert.deepEqual(objects(file).filter(o => before.some(b => b.name === o.name)), before);
assert.deepEqual(added.map(o => o.type).sort(), ['table', 'table', ...Array(8).fill('trigger')]);
refuse(file, M114, 'second apply');

// ---- the store: compare-and-swap, history, a later key needs no migration ----
assert.deepEqual(await readOwnerSettings(env), {available: true, rows: {}});
const write = (key, value, expectedRevision) => writeOwnerSetting(env, {key, value, expectedRevision, by: 'owner@example.test', at: '2026-12-26T00:00:00.000Z'});
assert.equal(await write('reminder.gap_days', 20, 0), 'applied');
assert.equal(await write('reminder.gap_days', 21, 0), 'conflict');
assert.equal(await write('reminder.gap_days', 21, 5), 'conflict');
assert.equal(await write('reminder.gap_days', null, 1), 'applied');
assert.equal((await notificationRules(env)).gapDays, 14, 'NULL is the default again');
assert.equal(await write('reminder.gap_days', 30, 2), 'applied');
assert.equal((await notificationRules(env)).gapDays, 30);
assert.deepEqual(sql(file, "SELECT revision, value FROM owner_setting_history WHERE key='reminder.gap_days' ORDER BY revision"), [{revision: 1, value: '20'}, {revision: 2, value: null}, {revision: 3, value: '30'}]);
for (const statement of ["DELETE FROM owner_setting;", "UPDATE owner_setting SET revision=revision+2;", "UPDATE owner_setting_history SET value='1';", 'DELETE FROM owner_setting_history;',
  "INSERT OR REPLACE INTO owner_setting_history VALUES ('reminder.gap_days',1,'99','2026-12-26T00:00:00.000Z','x');",
  "INSERT OR REPLACE INTO owner_setting VALUES ('reminder.gap_days','1',1,'2026-12-26T00:00:00.000Z','x');", "INSERT INTO owner_setting VALUES ('Bad Key','1',1,'2026-12-26T00:00:00.000Z','x');"]) refuse(file, statement, statement);
assert.equal(run(file, "INSERT INTO owner_setting VALUES ('some.later_setting','\"x\"',1,'2026-12-26T00:00:00.000Z','owner');").status, 0);
assert.deepEqual(Object.keys((await readOwnerSettings(env)).rows), ['reminder.gap_days'], 'an unregistered key is ignored');

// ---- validation ----
for (const [key, good, bad] of [
  ['epg.xml_url', 'https://guide.example.test/a.xml?key=1', ['http://guide.example.test/a.xml', 'https://localhost/a', 'https://user:pw@guide.example.test/a', 'https://guide.example.test/a b', 7]],
  ['find.rating', 4.5, [0.9, 5.1, 4.3, 4.25, '4.5']],
  ['reminder.anticipated_gap_days', 1, [0, 91, 1.5]],
  ['reminder.gap_days', 14, [13, 3, 91]],
]) { assert.equal(validOwnerSetting(key, good), true, key); for (const value of bad) assert.equal(validOwnerSetting(key, value), false, key + ' ' + value); }
assert.equal(validOwnerSetting('toString', 1), false);
assert.equal(Object.keys(OWNER_SETTINGS).length, 10);
// The home «Находки» block: defaults without rows, the owner's value wins.
assert.deepEqual(await readHomeFinds({}), {minRating: 4, minProbability: 0.7, cards: 5, custom: false});
assert.equal(validOwnerSetting('home_finds.chance', 100), false);
assert.equal(validOwnerSetting('home_finds.cards', 13), false);

// ---- the «Списки» limits: 5 and 5 until saved, the owner's value after, a stand-in said as such when the store cannot be read; reading writes nothing ----
for (const [key, good, bad] of [['collections.near_percent', 50, [0, 51, 2.5, '5']], ['collections.few_count', 999, [0, 1000, 1.5]]]) {
  assert.equal(validOwnerSetting(key, good), true);
  for (const value of bad) assert.equal(validOwnerSetting(key, value), false, key + ' ' + value);
}
assert.deepEqual(await readCollectionLimits({}), {nearPercent: 5, fewCount: 5, state: 'unavailable'});
assert.deepEqual(await readCollectionLimits({DB: {prepare: () => ({all: async () => { throw new Error('boom'); }})}}), {nearPercent: 5, fewCount: 5, state: 'unavailable'});
assert.deepEqual(await readCollectionLimits({DB: d1Standin(migrated(113))}), {nearPercent: 5, fewCount: 5, state: 'default'});
{
  const env = {DB: d1Standin(migrated())};
  assert.deepEqual(await readCollectionLimits(env), {nearPercent: 5, fewCount: 5, state: 'default'});
  assert.equal(await writeOwnerSetting(env, {key: 'collections.near_percent', value: 12, expectedRevision: 0, by: 'o'}), 'applied');
  assert.equal(await writeOwnerSetting(env, {key: 'collections.near_percent', value: 20, expectedRevision: 0, by: 'o'}), 'conflict');
  assert.deepEqual(await readCollectionLimits(env), {nearPercent: 12, fewCount: 5, state: 'saved'});
  assert.equal(await writeOwnerSetting(env, {key: 'collections.near_percent', value: null, expectedRevision: 1, by: 'o'}), 'applied');
  assert.equal((await readCollectionLimits(env)).state, 'default');
}

// ---- the route on the built Worker ----
const served = vm.createContext({module: {}});
vm.runInContext(fs.readFileSync(workerBundle().index, 'utf8').replace(/^export default /m, 'module.exports=').replace(/^export\s*\{[^}]*\};?/gm, '').replace(/^export\s+/gm, '') + '\nglobalThis.__epg=epgAddress;', Object.assign(served, {console, crypto: webcrypto, TextEncoder, TextDecoder, URL, URLSearchParams, Response, Request, Headers, setTimeout, clearTimeout, AbortController, AbortSignal, atob, btoa, structuredClone}));
const TEAM = 'https://probe-team.cloudflareaccess.com', AUD = 'b2'.repeat(32), ORIGIN = 'https://iptv.example';
const signing = await webcrypto.subtle.generateKey({name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'}, true, ['sign', 'verify']);
const jwk = {...await webcrypto.subtle.exportKey('jwk', signing.publicKey), kid: 'kid-1', alg: 'RS256', use: 'sig'};
served.fetch = async () => Response.json({keys: [jwk]});
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = async email => {
  const now = Math.floor(Date.now() / 1000), input = encode({alg: 'RS256', kid: 'kid-1', typ: 'JWT'}) + '.' + encode({aud: [AUD], email, exp: now + 300, iat: now, iss: TEAM, sub: 'identity'});
  return input + '.' + Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5', signing.privateKey, new TextEncoder().encode(input))).toString('base64url');
};
const owner = await jwt('owner@example.test');
const world = upTo => {
  const database = migrated(upTo);
  return {database, env: {BUCKET: {}, DB: d1Standin(database), MCP_ACCESS_TEAM_DOMAIN: TEAM, ADMIN_ACCESS_AUD: AUD, ADMIN_OWNER_EMAIL: 'owner@example.test', EPG_XML_URL: 'https://old.example.test/guide.xml', LETTERBOXD_USERNAME: 'login'}};
};
const call = async (w, body, {token = owner, origin = ORIGIN, action = 'owner_setting'} = {}) => {
  const headers = {'Cf-Access-Jwt-Assertion': token, ...(body ? {Origin: origin, 'X-IPTV-Admin-Action': action, 'Content-Type': 'application/json'} : {})};
  const response = await served.module.exports.fetch(new Request(ORIGIN + '/api/admin/settings/values', {method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined}), w.env, {waitUntil() {}});
  return {status: response.status, body: await response.json()};
};
const set = (key, value, expectedRevision) => ({key, value, expectedRevision});

{
  const w = world(113);
  const read = await call(w);
  assert.deepEqual(read.body.editable, {available: false, reason: 'schema_missing'});
  assert.equal(read.body.rules.findRating, 4.5);
  assert.equal((await call(w, set('find.rating', 4, 0))).status, 409);
  assert.equal(await served.__epg(w.env), 'https://old.example.test/guide.xml');
}
{
  const w = world(114);
  const stored = () => sql(w.database, 'SELECT COUNT(*) AS n FROM owner_setting')[0].n;
  assert.equal((await call(w, set('find.rating', 4, 0), {token: await jwt('someone@example.test')})).status, 403);
  assert.equal((await call(w, set('find.rating', 4, 0), {origin: 'https://evil.test'})).status, 403);
  assert.equal((await call(w, set('find.rating', 4, 0), {action: 'other'})).status, 403);
  for (const body of [set('nope', 1, 0), set('find.rating', 4, -1), {key: 'find.rating', value: 4}]) assert.equal((await call(w, body)).status, 400);
  for (const value of [9, 4.3]) assert.equal((await call(w, set('find.rating', value, 0))).body.error, 'invalid_value');
  // A pair that would contradict itself is refused, naming the other value.
  const clash = await call(w, set('find.rating', 3.5, 0));
  assert.deepEqual([clash.status, clash.body.code, clash.body.other, clash.body.otherValue], [400, 'conflicting_values', 'find.high_rating', 4]);
  assert.equal(stored(), 0);
  const applied = await call(w, set('find.rating', 5, 0));
  assert.equal(applied.status, 200);
  assert.deepEqual(applied.body.values.editable.items['find.rating'], {value: 5, default: 4.5, custom: true, revision: 1});
  const stale = await call(w, set('find.rating', 4, 0));
  assert.deepEqual([stale.status, stale.body.outcome, stale.body.values.rules.findRating], [409, 'rejected', 5]);
  const address = await call(w, set('epg.xml_url', 'https://new.example.test/secret.xml', 0));
  assert.equal(address.status, 200);
  assert.doesNotMatch(JSON.stringify(address.body), /secret|new\.example/, 'the address is never answered');
  assert.equal(address.body.values.set.epgXmlUrl, true);
  assert.equal(await served.__epg(w.env), 'https://new.example.test/secret.xml');
  assert.equal((await call(w, set('epg.xml_url', null, 1))).status, 200);
  assert.equal(await served.__epg(w.env), 'https://old.example.test/guide.xml');
}
// A rating stored in tenths before the half-star step is still read and applied.
{
  const w = world(114);
  assert.equal(run(w.database, "INSERT INTO owner_setting VALUES ('find.rating','4.3',1,'2026-12-26T00:00:00.000Z','owner');").status, 0);
  assert.equal((await call(w)).body.rules.findRating, 4.3);
  assert.equal((await notificationRules(w.env)).findRating, 4.3);
}
// The home «Находки» values reach the route's floor: the D1 page input and the composed-answer gate. Notification rules do not move.
{
  const w = world(114);
  assert.equal((await call(w, set('home_finds.rating', 3.5, 0))).status, 200);
  assert.equal((await call(w, set('home_finds.chance', 50, 0))).status, 200);
  const home = await served.findsHomeRules(w.env);
  assert.deepEqual({...home}, {minRating: 3.5, minProbability: 0.5, cards: 5, custom: true});
  const query = {...served.availablePageQuery(null), home};
  const input = served.findsPageInput({programmeRunId: 'run', generation: 1}, query, Date.now(), null);
  assert.deepEqual([input.minRating, input.minProbability], [3.5, 0.5]);
  const mild = {predictedRating: 3.6, probability4Plus: 0.55, confidence: 'high'};
  assert.deepEqual([served.availableStrong(mild, home), served.availableStrong(mild)], [true, false]);
  assert.deepEqual(await notificationRules(w.env), NOTIFICATION_RULE_DEFAULTS);
}
console.log('owner settings ok');
