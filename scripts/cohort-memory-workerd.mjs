// AIR-764 peak-memory slice (evidence: docs/evidence/film-person/air-764-peak-memory-workerd-2026-12-16.md). The synthetic AIR-946 cohort of tests/watchlist-routes.mjs (1100 populated Watchlist members + the new one, a programme offer, a non-empty Finds list,
// real cast/name facts and caps) runs through the built bundle under `wrangler dev --local`; the isolate heap is read through the inspector
// (Runtime.getHeapUsage: used, committed, embedder heap, ArrayBuffer backing storage). The workerd isolate process RSS is sampled from /proc while requests run, because the inspector answers only between isolate turns.
// --snapshot takes HeapProfiler.takeHeapSnapshot after the last round (the snapshot forces a GC; retained size is not a peak). --profile records allocation-sample ordinals as an in-request allocation timeline, not live heap.
// Nothing remote: no production binding, credential or route; synthetic data only.
//   AIR764_FANOUT=e6 AIR764_COHORT_DUMP=DIR IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs      (writes DIR/{canonical,legacy}.{sqlite,r2.json} and oracle.json)
//   node scripts/cohort-memory-workerd.mjs --dump DIR --config strict --mode canonical|legacy --scenario programme|watchlist|finds|all-concurrent [--rounds 3] [--concurrent 1] [--port 8801] [--inspector 9241] [--snapshot] [--profile]
// One invocation = one fresh isolate for one mode and one scenario. Prints one JSON line. Limits: local workerd enforces no memory cap, HeapProfiler.collectGarbage is not implemented,
// sampled used heap is a floor of the true V8 peak, RSS is the whole workerd process (not isolate accounting), samples of the inspector are as far apart as a synchronous request lasts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {validateArgs, validSample, validRssSample, validateRoundSamples, validateRoundRss, validateResults, validateOracle, validateFixtureCounts, validateProfile, validateSnapshot, validateAllocationSamples, isolateAccounted, cdpFailure} from './cohort-memory-validation.mjs';

const arg = (name, fallback) => {const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback;};
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DUMP = path.resolve(arg('dump', path.join(os.tmpdir(), 'air764-cohort')));
const mode = arg('mode', 'canonical'), scenario = arg('scenario', 'programme');
const rounds = Number(arg('rounds', 3)), copies = Number(arg('concurrent', 1));
const port = Number(arg('port', 8801)), inspector = Number(arg('inspector', 9241));
const argProblems = validateArgs({rounds, copies, port, inspector});
if (argProblems.length) {console.error('INVALID ARGUMENTS: ' + argProblems.join('; ')); process.exit(1);}
const ROUTES = {programme: ['/api/programme'], watchlist: ['/api/watchlist'], finds: ['/api/catalog/available'], 'all-concurrent': ['/api/programme', '/api/watchlist', '/api/catalog/available']};
if (!ROUTES[scenario] || !['canonical', 'legacy'].includes(mode)) throw new Error('usage: --mode canonical|legacy --scenario ' + Object.keys(ROUTES).join('|'));
// The oracle is read and validated before anything starts. oracle.json is required; a dump from before the fan-out slice has none and is accepted only with --legacy-control-dump.
const oraclePath = path.join(DUMP, 'oracle.json');
const fixture = fs.existsSync(oraclePath) ? JSON.parse(fs.readFileSync(oraclePath, 'utf8')) : process.argv.includes('--legacy-control-dump') ? {kind: 'control'} : null;
if (!fixture) {console.error('INVALID EVIDENCE: ' + oraclePath + ' is missing (pass --legacy-control-dump only for a #1638 control dump)'); process.exit(1);}
const oracleProblems = validateOracle(fixture);
if (oracleProblems.length) {console.error('INVALID EVIDENCE: ' + oracleProblems.join('; ')); process.exit(1);}
const wrangler = path.join(repo, 'node_modules/.bin/wrangler');
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'air764-workerd-')), persist = path.join(state, 'persist'), config = path.join(state, 'wrangler.json');
const env = {...process.env, WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: ''};
const wranglerVersion = spawnSync(wrangler, ['--version'], {encoding: 'utf8', env}).stdout.trim().split('\n').pop();
const compat = '2026-10-18';
// --config standin (the #1638 matrix): dist/server/index.js with the EPG stand-in var. --config strict: the checked-in wrangler.jsonc entry (dist/server/workflow-entry.js), its vars
// (PREDICTION_DB_REQUIRED and RATINGS_DB_REQUIRED on) and its Workflow bindings, with no stand-in var. Only what cannot run offline is replaced: the D1 and R2 ids point at local
// state, the `ai` binding (remote only), the cron triggers and the version-metadata binding are dropped, and a dummy TMDB token is set (no outbound call is made).
const configKind = arg('config', 'strict');
if (!['strict', 'standin'].includes(configKind)) throw new Error('--config must be strict or standin');
// --root DIR: a built tree to serve (default: this checkout). The A/B arms of the cast experiment are built trees of their own; the entry and both digests come from it.
const root = path.resolve(arg('root', repo));
if (!fs.existsSync(path.join(root, 'dist/server/workflow-entry.js'))) throw new Error('--root has no built dist/server/workflow-entry.js: ' + root);
const prod = JSON.parse(fs.readFileSync(path.join(repo, 'wrangler.jsonc'), 'utf8'));
const configJson = configKind === 'standin'
  ? {name: 'iptv-cohort-memory', main: path.join(root, 'dist/server/index.js'), compatibility_date: compat, vars: {TMDB_API_READ_ACCESS_TOKEN: 't', EPG_CHECKPOINT_DB_OPTIONAL: 'standin'}, d1_databases: [{binding: 'DB', database_name: 'iptv', database_id: '00000000-0000-4000-8000-000000000764'}], r2_buckets: [{binding: 'BUCKET', bucket_name: 'iptv'}]}
  : {name: 'iptv-cohort-memory', main: path.join(root, prod.main), compatibility_date: prod.compatibility_date, vars: {...prod.vars, TMDB_API_READ_ACCESS_TOKEN: 't'}, limits: prod.limits,
     d1_databases: prod.d1_databases.map(item => ({...item, database_id: '00000000-0000-4000-8000-000000000764'})), r2_buckets: prod.r2_buckets, workflows: prod.workflows};
fs.writeFileSync(config, JSON.stringify(configJson));
const workerdVersion = JSON.parse(fs.readFileSync(path.join(repo, 'node_modules/workerd/package.json'), 'utf8')).version;
const digest = file => createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex').slice(0, 16);
// Both files are hashed: the entry actually served (`main`) and dist/server/index.js, which workflow-entry.js imports. The matrix of the attribution evidence hashed index.js only.
const bundleDigests = {'dist/server/index.js': digest('dist/server/index.js'), ...(fs.existsSync(path.join(root, 'dist/server/workflow-entry.js')) ? {'dist/server/workflow-entry.js': digest('dist/server/workflow-entry.js')} : {})};
const entryFile = path.relative(root, configJson.main);
if (!bundleDigests[entryFile]) throw new Error('the entry ' + entryFile + ' is not built');
const run = (args, label) => {const r = spawnSync(wrangler, args, {cwd: state, env, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(label + ': ' + (r.stderr || r.stdout).slice(-800)); return r.stdout;};

// Strict mode only: the EPG checkpoint marker is `r2` in the cohort database (the retired arm that only the stand-in serves). Production has it at `d1`, so the copy of the
// fixture is moved to `d1` generation 1, the state tests/epg-lifecycle-d1-route.mjs prepares; the other authority markers are left as the cohort case built them.
const prepared = path.join(os.tmpdir(), 'air764-prepared-' + process.pid + '.sqlite');
fs.copyFileSync(path.join(DUMP, mode + '.sqlite'), prepared);
if (configKind === 'strict') {const r = spawnSync('sqlite3', [prepared, "UPDATE epg_checkpoint_authority SET mode='d1',generation=1 WHERE id=1; SELECT changes();"], {encoding: 'utf8'}); if (r.status !== 0 || r.stdout.trim() !== '1') throw new Error('cannot prepare the EPG checkpoint marker: ' + r.stderr + r.stdout);}
process.on('exit', () => fs.rmSync(prepared, {force: true}));
const dumped = spawnSync('sqlite3', [prepared, '.dump'], {encoding: 'utf8', maxBuffer: 1 << 29});
if (dumped.status !== 0 || !dumped.stdout) throw new Error('cannot dump the fixture database: ' + String(dumped.stderr).slice(0, 300));
const dump = dumped.stdout
  .split('\n').filter(line => !/^(BEGIN TRANSACTION|COMMIT|PRAGMA)/.test(line) && !/sqlite_sequence/.test(line)).join('\n');
fs.writeFileSync(path.join(state, 'd1.sql'), 'PRAGMA defer_foreign_keys=on;\n' + dump);
run(['d1', 'execute', 'iptv', '--local', '--persist-to', persist, '--config', config, '--file', path.join(state, 'd1.sql'), '--yes'], 'd1 load');
const objects = JSON.parse(fs.readFileSync(path.join(DUMP, mode + '.r2.json'), 'utf8')), objectDir = path.join(state, 'objects');
fs.mkdirSync(objectDir);
for (const [key, text] of Object.entries(objects)) {const file = path.join(objectDir, encodeURIComponent(key)); fs.writeFileSync(file, text); run(['r2', 'object', 'put', 'iptv/' + key, '--file', file, '--local', '--persist-to', persist, '--config', config], 'r2 put ' + key);}

// What a GET may not change: every user table of the local D1 database (per-table row count and content hash) and the R2 object index (key, etag, size, version).
// Wrangler's own bookkeeping files (KV metadata, trace store, blob file names) are not application state and are not compared. A comparison of net state shows "no observed
// state change"; it cannot exclude a write that was reverted or transient (the stand-in test of tests/watchlist-routes.mjs separately proves zero write calls).
const fail = message => {console.error('INVALID EVIDENCE: ' + message); process.exit(1);};
// A read can meet SQLITE_BUSY (status 5) while workerd still holds the database after a heavy run; only that status is retried, a few times, and any other failure still fails the run.
const sqlite = (file, sql) => {
  let r;
  for (let attempt = 0; attempt < 8; attempt++) {
    r = spawnSync('sqlite3', ['-readonly', file, sql], {encoding: 'utf8', maxBuffer: 1 << 29});
    if (!(r.status === 5 || /database is locked/.test(String(r.stderr)))) break;
    spawnSync('sleep', ['0.5']);
  }
  if (r.status !== 0 || r.stderr) fail('sqlite3 ' + path.basename(file) + ' failed (status ' + r.status + '): ' + String(r.stderr).slice(0, 300));
  return r.stdout;
};
const find = (dir, test) => fs.existsSync(dir) ? fs.readdirSync(dir).filter(test).map(name => path.join(dir, name)) : [];
const REQUIRED_TABLES = ['film', 'film_person_credit_record', 'canonical_person_authority', 'canonical_revision', 'watchlist_member', 'published_epg_show'];
const fingerprint = () => {
  const out = {};
  const d1 = find(path.join(persist, 'v3/d1/miniflare-D1DatabaseObject'), n => /^[0-9a-f]{64}\.sqlite$/.test(n));
  if (d1.length !== 1) fail('expected exactly one local D1 database file, found ' + d1.length);
  const tables = sqlite(d1[0], "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").split('\n').filter(Boolean);
  for (const need of REQUIRED_TABLES) if (!tables.includes(need)) fail('local D1 lacks the table ' + need + ' (' + tables.length + ' tables found)');
  for (const table of tables) out['d1:' + table] = createHash('sha256').update(sqlite(d1[0], `SELECT * FROM "${table}"`)).digest('hex').slice(0, 10) + ':' + sqlite(d1[0], `SELECT COUNT(*) FROM "${table}"`).trim();
  if (Number(out['d1:film_person_credit_record'].split(':')[1]) < 2000) fail('the credit table is not the cohort: ' + out['d1:film_person_credit_record']);
  const r2 = find(path.join(persist, 'v3/r2/miniflare-R2BucketObject'), n => /^[0-9a-f]{64}\.sqlite$/.test(n));
  if (r2.length !== 1) fail('expected exactly one local R2 index file, found ' + r2.length);
  const count = Number(sqlite(r2[0], 'SELECT COUNT(*) FROM _mf_objects').trim());
  if (count !== Object.keys(objects).length) fail('local R2 index holds ' + count + ' objects, the dump has ' + Object.keys(objects).length);
  out['r2:index'] = createHash('sha256').update(sqlite(r2[0], 'SELECT key,etag,size,version FROM _mf_objects ORDER BY key')).digest('hex').slice(0, 12) + ':' + count;
  return out;
};
const cohortCount = sql => Number(sqlite(prepared, sql).trim());
// The cohort Films are film:tmdb:1000..2099 in the database (c0..c1099 in the routes); the roster credits of the Finds offer are on another Film.
const cohortWhere = "film_id LIKE 'film:tmdb:%' AND CAST(substr(film_id, 11) AS INTEGER) BETWEEN 1000 AND 2099";
const countProblems = validateFixtureCounts(fixture, {credits: cohortCount(`SELECT COUNT(*) FROM film_person_credit_record WHERE ${cohortWhere}`), directors: cohortCount(`SELECT COUNT(*) FROM film_person_credit_record WHERE ${cohortWhere} AND role='director'`),
  actors: cohortCount(`SELECT COUNT(*) FROM film_person_credit_record WHERE ${cohortWhere} AND role='actor'`), holders: cohortCount(`SELECT COUNT(DISTINCT person_id) FROM film_person_credit_record WHERE ${cohortWhere}`)});
if (countProblems.length) fail(countProblems.join('; '));
const before = fingerprint();
if (JSON.stringify(fingerprint()) !== JSON.stringify(before)) fail('the local state changes with no request: the fingerprint is not stable');

const dev = spawn(wrangler, ['dev', '--config', config, '--local', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspector), '--persist-to', persist, '--show-interactive-dev-session', 'false'], {cwd: state, env, stdio: ['ignore', 'pipe', 'pipe']});
let log = ''; dev.stdout.on('data', d => {log += d;}); dev.stderr.on('data', d => {log += d;});
const stop = () => {try {dev.kill('SIGINT');} catch {} };
process.on('exit', () => {stop(); fs.rmSync(state, {recursive: true, force: true});});
for (let i = 0; i < 900 && !/Ready on/.test(log); i++) await new Promise(r => setTimeout(r, 200));
if (!/Ready on/.test(log)) {console.error(log.slice(-2000)); process.exit(1);}
const targets = await (await fetch(`http://127.0.0.1:${inspector}/json`)).json();
const socket = new WebSocket(targets[0].webSocketDebuggerUrl, {headers: {Origin: 'https://devtools.devprod.cloudflare.dev'}});
await new Promise((resolve, reject) => {socket.onopen = resolve; socket.onerror = event => reject(new Error('inspector: ' + (event?.message || 'connection failed')));});
let id = 0; const waiting = new Map();
socket.onmessage = event => {const message = JSON.parse(event.data); if (message.id && waiting.has(message.id)) {waiting.get(message.id)(message.error ? {__cdpError: message.error} : message.result || {}); waiting.delete(message.id);}};
const call = (method, params = {}, limit = 5000) => new Promise(resolve => {const n = ++id; const timer = setTimeout(() => {waiting.delete(n); resolve(null);}, limit); waiting.set(n, value => {clearTimeout(timer); resolve(value);}); socket.send(JSON.stringify({id: n, method, params}));});
const heap = async () => {const r = await call('Runtime.getHeapUsage'); return r && !r.__cdpError && r.usedSize ? {used: r.usedSize, total: r.totalSize, embedder: r.embedderHeapUsedSize, backing: r.backingStorageSize} : null;};
// The isolate that serves the entry is the workerd child whose command line carries --inspector-addr. RSS is VmRSS of that process, in bytes.
const childrenOf = pid => {const out = []; for (const name of fs.readdirSync('/proc')) {if (!/^\d+$/.test(name)) continue; try {const stat = fs.readFileSync('/proc/' + name + '/stat', 'utf8'); const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]); if (ppid === pid) out.push(Number(name));} catch {}} return out;};
const descendants = pid => {const out = [], stack = [pid]; while (stack.length) {const current = stack.pop(); for (const child of childrenOf(current)) {out.push(child); stack.push(child);}} return out;};
const isolatePid = () => {for (const pid of descendants(dev.pid)) {try {const cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8'); if (cmd.includes('workerd') && cmd.includes('--inspector-addr')) return pid;} catch {}} return null;};
const rssOf = pid => {try {const match = fs.readFileSync('/proc/' + pid + '/status', 'utf8').match(/^VmRSS:\s+(\d+)\s+kB/m); return match ? {rss: Number(match[1]) * 1024} : null;} catch {return null;}};
// The oracle, per mode and per Film. Control fixture (the `watchlist-cast-cohort` case of tests/watchlist-routes.mjs): Film c<i> has director d<i%2> and actor a<i%2>, except c1, which the case gives twelve
// more actor credits and which is therefore left out of the exact cast comparison (its id and the hash stability are still checked). Fan-out fixtures (AIR764_FANOUT=e6|dense50) write the exact
// canonical cast of every Film to oracle.json. Legacy mode serves the stored cast of the Watchlist snapshot, `stored-d<i%2>` and `stored-a<i%2>`, on every fixture. The Finds offer tmdb_91 has
// the roster credits d0 and a0 on every fixture.
const person = (id, name, holder) => ({id, name, holder, original: name});
const castFor = i => mode === 'legacy'
  ? {directors: [{id: 'stored-d' + (i % 2), name: 'Stored director ' + (i % 2)}], actors: [{id: 'stored-a' + (i % 2), name: 'Stored actor ' + (i % 2)}]}
  : fixture.canonical ? fixture.canonical['c' + i]
  : i === 1 ? null : {directors: [person('d' + (i % 2), 'Режиссёр ' + (i % 2), 'person:d' + (i % 2))], actors: [person('a' + (i % 2), 'Актёр ' + (i % 2), 'person:a' + (i % 2))]};
const OFFER = mode === 'legacy' ? {directors: [{id: 'actor/old', name: 'Legacy'}], actors: [{id: 'actor/old2', name: 'Stored'}]} : {directors: [person('d0', 'Режиссёр 0', 'person:d0')], actors: [person('a0', 'Актёр 0', 'person:a0')]};
const LIST_IDS = ['w1', ...Array.from({length: 1100}, (_, i) => 'c' + i), 'new1'];
const castOf = film => film && {directors: film.directors, actors: film.actors};
const check = (route, body, status) => {
  const found = [], bad = message => found.push(route + ': ' + message);
  checkInto(route, body, status, bad);
  return found;
};
const checkInto = (route, body, status, bad) => {
  if (status !== 200) return bad('status ' + status);
  if (!body) return bad('body is not JSON');
  const films = body.films;
  if (route === '/api/catalog/available') {
    if (JSON.stringify((films || []).map(f => f.id)) !== JSON.stringify(['tmdb_91'])) bad('ids ' + JSON.stringify((films || []).map(f => f.id)));
    else if (JSON.stringify(castOf(films[0])) !== JSON.stringify(OFFER)) bad('offer cast differs from the oracle');
    return;
  }
  if (JSON.stringify((films || []).map(f => f.id)) !== JSON.stringify(LIST_IDS)) return bad('the id list differs from the oracle (' + (films || []).length + ' films)');
  let wrong = 0, first = null;
  for (let i = 0; i < 1100; i++) {
    const want = castFor(i);
    if (!want) continue;
    if (JSON.stringify(castOf(films[i + 1])) !== JSON.stringify(want)) {wrong++; first ??= 'c' + i;}
  }
  if (wrong) bad(wrong + ' cohort Films differ from the oracle cast, the first is ' + first);
};
// Allocation volume by phase of the cast read. Each profile node is counted once, in the first matching phase of its call path.
const PHASES = [
  ['catalogFilmIdentityProofs', 'identity proofs (catalogFilmIdentityProofs, run twice)'],
  ['projectCastRows', 'cast projection (names, per-film view)'],
  ['catalogEmbeddedCast>readBatch', 'readBatch called under catalogEmbeddedCast (credit call site, allocation volume)'],
  ['catalogEmbeddedCast', 'other cast phases (maps, claims, redirects, rechecks)'],
  ['catalogMemberProjectionsFromD1', 'member projection'],
];
const frame = node => (node.callFrame.functionName || '(anonymous)') + ' ' + (node.callFrame.url || '').split('/').pop() + ':' + node.callFrame.lineNumber;
function attribute(head) {
  const byPhase = new Map(), byFunction = new Map(), byOrigin = new Map(), bySite = new Map(); let total = 0, nodes = 0;
  const walk = (node, path) => {
    nodes++;
    const names = path.concat(node.callFrame.functionName || '');
    const own = node.selfSize || 0;
    if (own) {
      total += own;
      const leaf = node.callFrame.functionName || '(anonymous)';
      const qualified = names.includes('catalogEmbeddedCast') && names.includes('readBatch');
      let phase = (PHASES.find(([name]) => name.includes('>') ? qualified : names.includes(name)) || [])[1];
      if (!phase && names.includes('readBatch')) phase = 'readBatch outside catalogEmbeddedCast (shared helper)';
      if (!phase) phase = /stringify|JSON|toJSON|json/i.test(names.join('|')) ? 'serialization and response (JSON)' : 'rest of the route (not under the cast read)';
      byPhase.set(phase, (byPhase.get(phase) || 0) + own);
      const url = node.callFrame.url || '';
      const origin = /d1-api/.test(url) ? 'D1 binding result decoding (workerd d1-api)' : /workflow-entry|index\.js/.test(url) ? 'application code (bundle)' : 'runtime and builtins (V8, join, JSON, native)';
      byOrigin.set(origin, (byOrigin.get(origin) || 0) + own);
      const key = frame(node); byFunction.set(key, (byFunction.get(key) || 0) + own);
      if (qualified) bySite.set(key, (bySite.get(key) || 0) + own);
    }
    for (const child of node.children || []) walk(child, names);
  };
  walk(head, []);
  const top = map => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([name, bytes]) => ({name, MiB: +(bytes / 1048576).toFixed(2), share: +(bytes / total).toFixed(3)}));
  return {sampledAllocatedMiB: +(total / 1048576).toFixed(1), nodes, byPhase: top(byPhase), byOrigin: top(byOrigin), topSelfFunctions: top(byFunction), topFramesUnderCreditCallSite: top(bySite), samplingIntervalBytes: 4096, caveat: 'allocation volume incl. collected objects, sampled; not retained heap; profiler overhead included'};
}
const mb = bytes => +(bytes / 1048576).toFixed(1);
const isolate = isolatePid();
if (!isolate) fail('cannot find the workerd isolate process (command line with --inspector-addr)');
const fresh = await heap();
if (!fresh) fail('the inspector returned no heap usage for the fresh isolate');
const freshRss = rssOf(isolate);
if (!validRssSample(freshRss)) fail('the fresh isolate process returned no RSS sample');
const base = `http://127.0.0.1:${port}`;
// --profile: V8 sampling heap profiler through the inspector over all rounds (allocation VOLUME by call path, including objects the GC already collected; it is not retained memory and not
// isolate accounting). The sampler costs time and memory itself, so a profiled run is never the source of a heap figure: the sampled used/committed figures come from unprofiled runs.
const profiling = process.argv.includes('--profile');
if (profiling) {
  const enabled = cdpFailure('HeapProfiler.enable', await call('HeapProfiler.enable'));
  const started = cdpFailure('HeapProfiler.startSampling', await call('HeapProfiler.startSampling', {samplingInterval: 4096, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true}));
  if (enabled.length || started.length) fail([...enabled, ...started].join('; '));
}
const ids = {}, answers = [];
if (!validSample(fresh)) fail('the fresh isolate heap sample is invalid: ' + JSON.stringify(fresh));
let peakUsed = fresh.used, peakTotal = fresh.total, peakEmbedder = fresh.embedder, peakBacking = fresh.backing, peakAccounted = isolateAccounted(fresh), samples = 0, maxGap = 0, missedSamples = 0;
let peakRss = freshRss.rss, rssSamples = 0, missedRss = 0, maxRssGap = 0;
const roundSamples = [], roundRss = [];
for (let round = 0; round < rounds; round++) {
  let running = true, last = Date.now(), lastRss = Date.now();
  const taken = [], rssTaken = []; roundSamples.push(taken); roundRss.push(rssTaken);
  const sampler = (async () => {while (running) {const h = await heap(); const now = Date.now(); taken.push(h); if (!h) missedSamples++; if (h) {samples++; maxGap = Math.max(maxGap, now - last); last = now; peakUsed = Math.max(peakUsed, h.used); peakTotal = Math.max(peakTotal, h.total); peakEmbedder = Math.max(peakEmbedder, h.embedder); peakBacking = Math.max(peakBacking, h.backing); peakAccounted = Math.max(peakAccounted, isolateAccounted(h));} await new Promise(r => setTimeout(r, 5));}})();
  const rssSampler = (async () => {while (running) {const sample = rssOf(isolate); const now = Date.now(); rssTaken.push(sample); if (!sample) missedRss++; if (sample) {rssSamples++; maxRssGap = Math.max(maxRssGap, now - lastRss); lastRss = now; peakRss = Math.max(peakRss, sample.rss);} await new Promise(r => setTimeout(r, 10));}})();
  const t0 = Date.now();
  const jobs = [];
  for (let c = 0; c < copies; c++) for (const route of ROUTES[scenario]) jobs.push((async () => {
    const t = Date.now(), response = await fetch(base + route), text = await response.text();
    let body = null; try {body = JSON.parse(text);} catch {}
    const found = check(route, body, response.status);
    return {route, status: response.status, ms: Date.now() - t, bytes: Buffer.byteLength(text), films: Array.isArray(body?.films) ? body.films.length : null, parsed: body !== null, error: body?.error || null, problems: found,
      idsHash: createHash('sha256').update(JSON.stringify((body?.films || []).map(f => f.id))).digest('hex').slice(0, 12),
      castHash: createHash('sha256').update(JSON.stringify((body?.films || []).map(f => [f.id, f.directors, f.actors]))).digest('hex').slice(0, 12)};
  })().catch(error => ({route, status: 'error', parsed: false, error: String(error), problems: [route + ': request failed: ' + String(error)]})));
  const done = await Promise.all(jobs);
  running = false; await sampler; await rssSampler;
  answers.push({round, wallMs: Date.now() - t0, results: done});
}
let attribution = null;
if (profiling) {
  const stopped = await call('HeapProfiler.stopSampling', {}, 60000);
  const stopProblems = cdpFailure('HeapProfiler.stopSampling', stopped);
  if (stopProblems.length || !stopped.profile?.head) fail(stopProblems.join('; ') || 'HeapProfiler.stopSampling returned no profile');
  attribution = attribute(stopped.profile.head);
  const allocationSamples = Array.isArray(stopped.profile.samples) ? stopped.profile.samples : [];
  attribution.allocationSamples = allocationSamples.length;
  attribution.allocationSampleBytes = allocationSamples.reduce((sum, sample) => sum + (sample.size || 0), 0);
  attribution.maxAllocationSampleBytes = allocationSamples.reduce((max, sample) => Math.max(max, sample.size || 0), 0);
  attribution.allocationOrdinals = allocationSamples.length ? [allocationSamples[0].ordinal, allocationSamples.at(-1).ordinal] : null;
  const profileProblems = [...validateProfile(attribution), ...validateAllocationSamples(allocationSamples)];
  if (profileProblems.length) fail(profileProblems.join('; '));
}
const flat = answers.flatMap(a => a.results);
const problems = [...validateResults(flat, rounds * copies * ROUTES[scenario].length), ...validateRoundSamples(roundSamples, rounds), ...validateRoundRss(roundRss, rounds)];
// --settle: after the last round, no request is sent and the heap is read every 250 ms for 5 s. A value below the peak shows that V8 collected between requests; it is not a forced GC and not
// a retained-set measurement (the inspector cannot force one here), and a flat value shows only that no collection happened in that window.
let settle = null;
if (process.argv.includes('--settle')) {
  const series = [];
  for (let i = 0; i < 20; i++) {await new Promise(r => setTimeout(r, 250)); const h = await heap(); if (validSample(h)) series.push(h);}
  if (series.length < 10) fail('the settle window produced only ' + series.length + ' valid samples');
  settle = {samples: series.length, firstUsedMiB: mb(series[0].used), minUsedMiB: mb(Math.min(...series.map(h => h.used))), lastUsedMiB: mb(series.at(-1).used), lastCommittedMiB: mb(series.at(-1).total), lastAccountedMiB: mb(isolateAccounted(series.at(-1)))};
}
// --snapshot: after the last round (and after --settle if both are set), take a heap snapshot. workerd's takeHeapSnapshot forces a full GC first, so the retained self-size is post-GC live heap, not the in-request peak. Snapshot runs are not the source of peak figures.
let snapshot = null;
if (process.argv.includes('--snapshot')) {
  const enabled = cdpFailure('HeapProfiler.enable', await call('HeapProfiler.enable'));
  if (enabled.length) fail(enabled.join('; '));
  const chunks = [];
  const onChunk = event => {const message = JSON.parse(event.data); if (message.method === 'HeapProfiler.addHeapSnapshotChunk') chunks.push(message.params.chunk);};
  socket.addEventListener('message', onChunk);
  const taken = await call('HeapProfiler.takeHeapSnapshot', {reportProgress: false}, 120000);
  socket.removeEventListener('message', onChunk);
  const snapProblems = cdpFailure('HeapProfiler.takeHeapSnapshot', taken);
  if (snapProblems.length) fail(snapProblems.join('; '));
  let parsed;
  try {parsed = JSON.parse(chunks.join(''));} catch (error) {fail('the heap snapshot did not parse: ' + String(error).slice(0, 200));}
  const fields = parsed?.snapshot?.meta?.node_fields, nodes = parsed?.nodes;
  if (!Array.isArray(fields) || !Array.isArray(nodes)) fail('the heap snapshot lacks node fields');
  const sizeAt = fields.indexOf('self_size'), width = fields.length;
  if (sizeAt < 0 || width < 1 || nodes.length % width) fail('the heap snapshot node table is malformed');
  let retainedBytes = 0, nodeCount = 0;
  for (let i = 0; i < nodes.length; i += width) {retainedBytes += nodes[i + sizeAt] || 0; nodeCount++;}
  snapshot = {nodes: nodeCount, retainedBytes, retainedMiB: mb(retainedBytes), heapAfter: await heap()};
  const snapshotProblems = validateSnapshot(snapshot);
  if (snapshotProblems.length) fail(snapshotProblems.join('; '));
  if (!validSample(snapshot.heapAfter)) fail('the heap sample after the snapshot is invalid');
}
const afterState = fingerprint(), changed = Object.keys({...before, ...afterState}).filter(key => before[key] !== afterState[key]);
const after = afterState;
const summary = {mode, scenario, copies, rounds, wrangler: wranglerVersion, compatibilityDate: compat, node: process.version,
  isolatePid: isolate, freshUsedMiB: fresh && mb(fresh.used), freshCommittedMiB: fresh && mb(fresh.total), freshEmbedderMiB: fresh && mb(fresh.embedder), freshBackingMiB: fresh && mb(fresh.backing), freshAccountedMiB: fresh && mb(isolateAccounted(fresh)),
  peakUsedMiB: mb(peakUsed), peakCommittedMiB: mb(peakTotal), peakEmbedderMiB: mb(peakEmbedder), peakBackingMiB: mb(peakBacking), peakAccountedMiB: mb(peakAccounted), samples, maxSampleGapMs: maxGap,
  freshRssMiB: mb(freshRss.rss), peakRssMiB: mb(peakRss), rssSamples, missedRss, maxRssGapMs: maxRssGap, validRssPerRound: roundRss.map(list => list.filter(validRssSample).length),
  statuses: flat.map(r => r.status), parsedAll: flat.every(r => r.parsed), validSamplesPerRound: roundSamples.map(list => list.filter(validSample).length), wallMs: answers.map(a => a.wallMs),
  perRoute: Object.fromEntries([...new Set(flat.map(r => r.route))].map(route => {const rs = flat.filter(r => r.route === route); return [route, {films: rs[0].films, bytes: rs[0].bytes, idsHash: [...new Set(rs.map(r => r.idsHash))], castHash: [...new Set(rs.map(r => r.castHash))], msMin: Math.min(...rs.map(r => r.ms)), msMax: Math.max(...rs.map(r => r.ms))}];})),
  comparedD1Tables: Object.keys(before).length - 1, r2Index: before['r2:index'], noObservedStateChange: changed.length === 0, changed, missedSamples,
  workerd: workerdVersion, fixture: {kind: fixture.kind, ...(fixture.stats || {})}, config: configKind, entry: entryFile, compatibilityDate: configJson.compatibility_date, entryDigest: bundleDigests[entryFile], bundleDigests, fixtureCounts: fixture.kind === 'control' ? null : {credits: fixture.stats.creditRows, holders: fixture.stats.uniqueHolders}, workflows: (configJson.workflows || []).length, vars: Object.keys(configJson.vars),
  attribution, settle, snapshot: snapshot && {nodes: snapshot.nodes, retainedMiB: snapshot.retainedMiB, usedAfterMiB: mb(snapshot.heapAfter.used), accountedAfterMiB: mb(isolateAccounted(snapshot.heapAfter))},
  ok: problems.length === 0 && changed.length === 0, problems: [...new Set(problems)].slice(0, 8),
  unobserved: ['true in-request V8 peak (inspector answers between isolate turns)', 'production isolate cap', 'forced GC via HeapProfiler.collectGarbage (not implemented)']};
console.log(JSON.stringify(summary));
socket.close(); stop();
setTimeout(() => process.exit(summary.ok ? 0 : 1), 500);
