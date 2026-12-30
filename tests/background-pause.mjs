// AIR-1157 (ADR 0303): the owner's pause of background work and migration 0110. Offline scratch sqlite; nothing is applied anywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {BACKGROUND_PARK_LIMIT, backgroundHeld, parkWhileHeld, readBackgroundPause, setBackgroundPause} from '../src/background-pause.js';

const M110 = fs.readFileSync('migrations/0110_background_pause.sql', 'utf8');
const version = file => sql(file, 'SELECT version FROM schema_contract')[0].version;
const at = '2026-12-25T12:00:00.000Z';

// Not applied: nothing is held. A failed read: held. No database at all: nothing is held.
const file = migrated(109);
const env = {DB: d1Standin(file)};
assert.equal(await backgroundHeld(env, 'epg'), null);
assert.deepEqual(await readBackgroundPause(env), {available: false, reason: 'schema_missing', rows: {}});
assert.equal(await backgroundHeld({DB: {prepare: () => { throw new Error('D1_ERROR: overloaded'); }}}, 'epg'), 'unreadable');
assert.equal(await backgroundHeld({}, 'epg'), null);
{
  // AIR-1306: one failed read is repeated; only a read that keeps failing holds the step.
  let calls = 0;
  const flaky = {DB: {prepare: () => ({bind: () => ({all: async () => { if (++calls === 1) throw new Error('D1_ERROR: overloaded'); return {results: []}; }})})}};
  assert.equal(await backgroundHeld(flaky, 'epg'), null);
  assert.equal(calls, 2);
}

const refused = migrated(108);
assert.throws(() => sql(refused, M110), 'follows a complete 109 only');
assert.equal(version(refused), 108);
assert.deepEqual(sql(refused, "SELECT name FROM sqlite_master WHERE name LIKE 'background_pause%'"), []);

sql(file, M110);
assert.equal(version(file), 110);
assert.throws(() => sql(file, M110), 'no second apply');
assert.equal(await backgroundHeld(env, 'epg'), null, 'an empty table holds nothing');

await setBackgroundPause(env, {process: 'epg', paused: true, by: 'owner', at});
assert.equal(await backgroundHeld(env, 'epg'), 'process');
assert.equal(await backgroundHeld(env, 'discovery'), null);
await setBackgroundPause(env, {process: 'all', paused: true, by: 'owner', at});
assert.equal(await backgroundHeld(env, 'discovery'), 'all');
assert.equal(await backgroundHeld(env, 'enrichment'), 'all', 'a process without its own row is held by stop-all only');
await setBackgroundPause(env, {process: 'all', paused: false, by: 'owner', at});
assert.equal(await backgroundHeld(env, 'epg'), 'process', 'resume all keeps the single pauses');
assert.equal((await readBackgroundPause(env)).rows.all.revision, 2);
await assert.rejects(setBackgroundPause(env, {process: 'monitor', paused: true, by: 'owner', at}), 'monitoring has no switch');

// A Workflow boundary: sleeps while held, continues after the resume, adds no step when free, gives up after the bound.
const sleeps = [];
const step = {sleep: async name => { sleeps.push(name); if (sleeps.length === 3) await setBackgroundPause(env, {process: 'epg', paused: false, by: 'owner', at}); }};
const parks = {count: 0};
assert.equal(await parkWhileHeld(env, 'epg', step, parks), true);
assert.equal(new Set(sleeps).size, 3, 'unique step names');
assert.equal(await parkWhileHeld(env, 'epg', step, parks), true);
assert.equal(sleeps.length, 3);
await setBackgroundPause(env, {process: 'epg', paused: true, by: 'owner', at});
assert.equal(await parkWhileHeld(env, 'epg', {sleep: async () => {}}, {count: 0}), false);
assert.equal(await parkWhileHeld(env, 'epg', {sleep: async () => {}}, {count: BACKGROUND_PARK_LIMIT}), false);

const broken = {DB: {prepare: () => { throw new Error('D1_ERROR: overloaded'); }}};
assert.equal(await parkWhileHeld(broken, 'epg', {sleep: async () => assert.fail('a running instance is not parked by a failed read')}, {count: 0}), true);

// ADR 0307: the owner's run passes a pause set before the press, only for the instances it permits, and a successor inherits the permit.
{
 const ownFile = migrated(110), own = {DB: d1Standin(ownFile)};
 const {ownerRunEnv} = await import('../src/background-pause.js');
 await setBackgroundPause(own, {process: 'all', paused: true, by: 'owner', at});
 const press = '2026-12-25T13:00:00.000Z', seen = [];
 const env_ = {...own, W: {create: async options => { seen.push(options.id); }, get: async id => ({id})}};
 assert.equal(ownerRunEnv(env_, 'W', 'epg', {}), env_, 'no press, no parent: nothing changes');
 assert.equal(await backgroundHeld(own, 'epg', {ownerAt: press}), null);
 assert.equal(await backgroundHeld(own, 'epg', {instanceId: 'a'}), 'all', 'no permit: held');
 const pressed = ownerRunEnv(env_, 'W', 'epg', {at: press});
 await pressed.W.create({id: 'a'});
 await pressed.W.get('parked');
 assert.equal(await backgroundHeld(own, 'epg', {instanceId: 'a'}), null);
 assert.equal(await parkWhileHeld(own, 'epg', {sleep: async () => assert.fail('permitted')}, {count: 0}, {instanceId: 'parked'}), true);
 assert.equal(await backgroundHeld(own, 'discovery', {instanceId: 'a'}), 'all', 'another process is not permitted');
 await ownerRunEnv(env_, 'W', 'epg', {parent: 'a'}).W.create({id: 'a-next'});
 await ownerRunEnv(env_, 'W', 'epg', {parent: 'scheduled'}).W.create({id: 'scheduled-next'});
 assert.equal(await backgroundHeld(own, 'epg', {instanceId: 'a-next'}), null);
 assert.equal(await backgroundHeld(own, 'epg', {instanceId: 'scheduled-next'}), 'all');
 assert.equal(await backgroundHeld(own, 'epg'), 'all', 'the pause stays');
 await setBackgroundPause(own, {process: 'all', paused: true, by: 'owner', at: '2026-12-25T14:00:00.000Z'});
 assert.equal(await backgroundHeld(own, 'epg', {instanceId: 'a'}), 'all', 'a later pause holds the run again');
}

// The wiring that must not be lost: the Monitor never asks, a prediction start does.
const worker = fs.readFileSync('src/worker.js', 'utf8');
assert.ok(!/unlessHeld\([^)]*Monitor\.run/.test(worker));
assert.match(fs.readFileSync('src/enrichment.js', 'utf8'), /batch\/start'&&request\.method==='POST'&&body\?\.dryRun!==true&&[^\n]*backgroundHeld\(env,'predictions'\)/);
console.log('background-pause: ok');

// The admin route: the write guards, the unapplied database, and the page rows.
const vm = await import('node:vm');
const module_ = await import('../src/background-pause.js');
const api = vm.createContext({BackgroundPause: module_, BackgroundRun: await import('../src/background-run.js'), json: (data, status = 200) => ({status, data}), adminError: (code, status) => ({status, data: {error: code}}),
  mcpMediaType: value => value, identityOwnerAccess: async () => ({ok: true, by: 'owner'}), identityOwnerBody: async request => ({value: request.body}), console, Date});
vm.runInContext(fs.readFileSync('src/admin/background.js', 'utf8') + '\nthis.route=adminBackgroundRoute;', api);
const url = {origin: 'https://x.test'};
const post = (body, headers = {}) => ({method: 'POST', body, headers: new Map(Object.entries({Origin: url.origin, 'X-IPTV-Admin-Action': 'background_pause', 'Content-Type': 'application/json', ...headers}))});
const applied = migrated(110), db = {DB: d1Standin(applied)};
assert.equal((await api.route(post({process: 'epg', paused: true}, {Origin: 'https://other'}), db, url)).status, 403);
assert.equal((await api.route(post({process: 'epg', paused: true}, {'X-IPTV-Admin-Action': 'x'}), db, url)).status, 403);
assert.equal((await api.route(post({process: 'monitor', paused: true}), db, url)).status, 400);
const done = await api.route(post({process: 'epg', paused: true}), db, url);
assert.equal(done.data.outcome, 'applied');
assert.equal(done.data.state.processes.epg.paused, true);
const unapplied = {DB: d1Standin(migrated(109))};
assert.equal((await api.route(post({process: 'all', paused: true}), unapplied, url)).data.error, 'schema_missing');
const readUnapplied = (await api.route({method: 'GET'}, unapplied, url)).data;
assert.equal(readUnapplied.available, false);
const view = vm.createContext({});
vm.runInContext(fs.readFileSync('src/admin/background-view.js', 'utf8') + '\nthis.rows=backgroundRows;this.notice=backgroundNotice;', view);
const catalog = {configured: true, control: {state: 'paused', revision: 3}};
assert.match(view.notice(readUnapplied), /0110.*ничего не остановлено/);
assert.ok(view.rows(readUnapplied, catalog).filter(r => !['enrichment', 'monitor'].includes(r.key)).every(r => r.action === null), 'no dead buttons act while unapplied');
const rows = view.rows(done.data.state, catalog);
assert.equal(rows.find(r => r.key === 'people').state, 'стоит: обогащение на паузе');
assert.equal(rows.find(r => r.key === 'epg').button, 'Возобновить');
assert.equal(rows.find(r => r.key === 'monitor').button, null);
console.log('background-pause admin: ok');
