// AIR-764 peak-memory slice (evidence: docs/evidence/film-person/air-764-peak-memory-workerd-2026-12-16.md). The synthetic AIR-946 cohort of tests/watchlist-routes.mjs (1100 populated Watchlist members + the new one, a programme offer, a non-empty Finds list,
// real cast/name facts and caps) runs through the built bundle (dist/server/index.js) under `wrangler dev --local`; the isolate heap is read through the inspector
// (Runtime.getHeapUsage). Nothing remote: no production binding, credential or route; synthetic data only.
//   AIR764_COHORT_DUMP=DIR IPTV_TEST_SUITE=non-functional node tests/watchlist-routes.mjs      (writes DIR/{canonical,legacy}.{sqlite,r2.json})
//   node scripts/cohort-memory-workerd.mjs --dump DIR --mode canonical|legacy --scenario programme|watchlist|finds|all-concurrent [--rounds 3] [--concurrent 1] [--port 8801] [--inspector 9241]
// One invocation = one fresh isolate for one mode and one scenario. Prints one JSON line. Limits: local workerd enforces no memory cap, the inspector cannot force a GC,
// getHeapUsage is the sampled V8 heap, not total isolate accounting (no external/ArrayBuffer figure), samples are ~10 ms apart (sampleGapMs is reported).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';

const arg = (name, fallback) => {const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback;};
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DUMP = path.resolve(arg('dump', path.join(os.tmpdir(), 'air764-cohort')));
const mode = arg('mode', 'canonical'), scenario = arg('scenario', 'programme');
const rounds = Number(arg('rounds', 3)), copies = Number(arg('concurrent', 1));
const port = Number(arg('port', 8801)), inspector = Number(arg('inspector', 9241));
const ROUTES = {programme: ['/api/programme'], watchlist: ['/api/watchlist'], finds: ['/api/catalog/available'], 'all-concurrent': ['/api/programme', '/api/watchlist', '/api/catalog/available']};
if (!ROUTES[scenario] || !['canonical', 'legacy'].includes(mode)) throw new Error('usage: --mode canonical|legacy --scenario ' + Object.keys(ROUTES).join('|'));
const wrangler = path.join(repo, 'node_modules/.bin/wrangler');
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'air764-workerd-')), persist = path.join(state, 'persist'), config = path.join(state, 'wrangler.json');
const env = {...process.env, WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: ''};
const wranglerVersion = spawnSync(wrangler, ['--version'], {encoding: 'utf8', env}).stdout.trim().split('\n').pop();
const compat = '2026-10-18';
fs.writeFileSync(config, JSON.stringify({name: 'iptv-cohort-memory', main: path.join(repo, 'dist/server/index.js'), compatibility_date: compat, vars: {TMDB_API_READ_ACCESS_TOKEN: 't', EPG_CHECKPOINT_DB_OPTIONAL: 'standin'}, d1_databases: [{binding: 'DB', database_name: 'iptv', database_id: '00000000-0000-4000-8000-000000000764'}], r2_buckets: [{binding: 'BUCKET', bucket_name: 'iptv'}]}));
const run = (args, label) => {const r = spawnSync(wrangler, args, {cwd: state, env, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(label + ': ' + (r.stderr || r.stdout).slice(-800)); return r.stdout;};

const dump = spawnSync('sqlite3', [path.join(DUMP, mode + '.sqlite'), '.dump'], {encoding: 'utf8', maxBuffer: 1 << 29}).stdout
  .split('\n').filter(line => !/^(BEGIN TRANSACTION|COMMIT|PRAGMA)/.test(line) && !/sqlite_sequence/.test(line)).join('\n');
fs.writeFileSync(path.join(state, 'd1.sql'), 'PRAGMA defer_foreign_keys=on;\n' + dump);
run(['d1', 'execute', 'iptv', '--local', '--persist-to', persist, '--config', config, '--file', path.join(state, 'd1.sql'), '--yes'], 'd1 load');
const objects = JSON.parse(fs.readFileSync(path.join(DUMP, mode + '.r2.json'), 'utf8')), objectDir = path.join(state, 'objects');
fs.mkdirSync(objectDir);
for (const [key, text] of Object.entries(objects)) {const file = path.join(objectDir, encodeURIComponent(key)); fs.writeFileSync(file, text); run(['r2', 'object', 'put', 'iptv/' + key, '--file', file, '--local', '--persist-to', persist, '--config', config], 'r2 put ' + key);}

// What a GET may not change: every user table of the local D1 database (per-table row count and content hash) and the R2 object index (key, etag, size, version).
// Wrangler's own bookkeeping files (KV metadata, trace store, blob file names) are not application state and are not compared.
const sqlite = (file, sql) => spawnSync('sqlite3', ['-readonly', file, sql], {encoding: 'utf8', maxBuffer: 1 << 29}).stdout;
const find = (dir, test) => fs.existsSync(dir) ? fs.readdirSync(dir).filter(test).map(name => path.join(dir, name)) : [];
const fingerprint = () => {
  const out = {};
  for (const file of find(path.join(persist, 'v3/d1/miniflare-D1DatabaseObject'), n => /\.sqlite$/.test(n))) {
    for (const table of sqlite(file, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").split('\n').filter(Boolean)) {
      out['d1:' + table] = createHash('sha256').update(sqlite(file, `SELECT * FROM "${table}"`)).digest('hex').slice(0, 10) + ':' + sqlite(file, `SELECT COUNT(*) FROM "${table}"`).trim();
    }
  }
  for (const file of find(path.join(persist, 'v3/r2/miniflare-R2BucketObject'), n => /^[0-9a-f]{64}\.sqlite$/.test(n))) out['r2:index'] = createHash('sha256').update(sqlite(file, 'SELECT key,etag,size,version FROM _mf_objects ORDER BY key')).digest('hex').slice(0, 12);
  return out;
};
const before = fingerprint();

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
socket.onmessage = event => {const message = JSON.parse(event.data); if (message.id && waiting.has(message.id)) {waiting.get(message.id)(message.result || message.error); waiting.delete(message.id);}};
const call = (method, params = {}) => new Promise(resolve => {const n = ++id; const timer = setTimeout(() => {waiting.delete(n); resolve(null);}, 5000); waiting.set(n, value => {clearTimeout(timer); resolve(value);}); socket.send(JSON.stringify({id: n, method, params}));});
const heap = async () => {const r = await call('Runtime.getHeapUsage'); return r && r.usedSize ? {used: r.usedSize, total: r.totalSize} : null;};
const mb = bytes => +(bytes / 1048576).toFixed(1);
const fresh = await heap();
const base = `http://127.0.0.1:${port}`;
const ids = {}, answers = [];
let peakUsed = fresh ? fresh.used : 0, peakTotal = fresh ? fresh.total : 0, samples = 0, maxGap = 0;
for (let round = 0; round < rounds; round++) {
  let running = true, last = Date.now();
  const sampler = (async () => {while (running) {const h = await heap(); const now = Date.now(); if (h) {samples++; maxGap = Math.max(maxGap, now - last); last = now; peakUsed = Math.max(peakUsed, h.used); peakTotal = Math.max(peakTotal, h.total);} await new Promise(r => setTimeout(r, 5));}})();
  const t0 = Date.now();
  const jobs = [];
  for (let c = 0; c < copies; c++) for (const route of ROUTES[scenario]) jobs.push((async () => {
    const t = Date.now(), response = await fetch(base + route), text = await response.text();
    let body = null; try {body = JSON.parse(text);} catch {}
    return {route, status: response.status, ms: Date.now() - t, bytes: Buffer.byteLength(text), films: Array.isArray(body?.films) ? body.films.length : null, parsed: body !== null, error: body?.error || null,
      idsHash: createHash('sha256').update(JSON.stringify((body?.films || []).map(f => f.id))).digest('hex').slice(0, 12),
      castHash: createHash('sha256').update(JSON.stringify((body?.films || []).map(f => [f.id, f.directors, f.actors]))).digest('hex').slice(0, 12)};
  })().catch(error => ({route, status: 'error', error: String(error)})));
  const done = await Promise.all(jobs);
  running = false; await sampler;
  answers.push({round, wallMs: Date.now() - t0, results: done});
}
const afterState = fingerprint(), changed = Object.keys({...before, ...afterState}).filter(key => before[key] !== afterState[key]);
const after = afterState;
const flat = answers.flatMap(a => a.results);
const summary = {mode, scenario, copies, rounds, wrangler: wranglerVersion, compatibilityDate: compat, node: process.version,
  freshUsedMiB: fresh && mb(fresh.used), freshCommittedMiB: fresh && mb(fresh.total), peakUsedMiB: mb(peakUsed), peakCommittedMiB: mb(peakTotal), samples, maxSampleGapMs: maxGap,
  statuses: flat.map(r => r.status), parsedAll: flat.every(r => r.parsed), wallMs: answers.map(a => a.wallMs),
  perRoute: Object.fromEntries([...new Set(flat.map(r => r.route))].map(route => {const rs = flat.filter(r => r.route === route); return [route, {films: rs[0].films, bytes: rs[0].bytes, idsHash: [...new Set(rs.map(r => r.idsHash))], castHash: [...new Set(rs.map(r => r.castHash))], msMin: Math.min(...rs.map(r => r.ms)), msMax: Math.max(...rs.map(r => r.ms))}];})),
  comparedTables: Object.keys(before).length, noWrites: changed.length === 0, changed,
  unobserved: ['external memory', 'ArrayBuffer memory', 'total isolate accounting', 'forced-GC retained heap']};
console.log(JSON.stringify(summary));
socket.close(); stop();
setTimeout(() => process.exit(0), 500);
