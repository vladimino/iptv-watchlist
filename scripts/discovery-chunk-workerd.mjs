#!/usr/bin/env node
// AIR-746: the Discovery Workflow running its chunks in REAL workerd (`wrangler dev --local`), with the isolate's heap read through the inspector (Runtime.getHeapUsage) while it runs.
// A fixture from scripts/discovery-chunk-d1-profile.mjs (`--tmdb-match --save FILE`, optionally `--save-after FILE` after a few chunks) is loaded into the local D1, a TMDB stub answers on
// 127.0.0.1, and one POST to the resolve route starts the real Workflow, which then runs chunk after chunk the way production does. Local stand-ins only: no production binding, credential or route.
//   npm run build
//   node scripts/discovery-chunk-workerd.mjs --fixture FILE [--seconds 120] [--port 8811] [--inspector 9341] [--stub-port 8899]
//
// The built bundle is copied and ONLY the TMDB base URL is replaced with the local stub (the Worker's code is otherwise the bundle's). Prints the isolate's heap before the run, then the highest
// `used` and `committed` heap the sampler saw (every 25 ms) and a line every 5 s. Local workerd enforces no memory limit and the inspector cannot force a collection there, so the figures include
// garbage V8 has not collected yet: compare two builds on the same fixture, do not compare them with 128 MB. `used` is live objects plus uncollected garbage; `committed` is the heap V8 has reserved.
// The fixture must carry a continuation record (a generation that already ran a chunk, `--save-after`): the route starts the Workflow only for a generation Discovery is working on.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';

const arg = (name, fallback) => {const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback;};
const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const FIXTURE = arg('fixture'), SECONDS = Number(arg('seconds', 120)), PORT = Number(arg('port', 8811)), INSPECTOR = Number(arg('inspector', 9341)), STUB = Number(arg('stub-port', 8899));
if (!FIXTURE || !fs.existsSync(FIXTURE)) {console.error('--fixture FILE (a sqlite fixture of scripts/discovery-chunk-d1-profile.mjs) is required'); process.exit(2);}
if (!fs.existsSync(path.join(REPO, 'dist/server/index.js'))) {console.error('Run npm run build first'); process.exit(2);}
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'air746-workerd-')), PERSIST = path.join(STATE, 'persist'), CONFIG = path.join(STATE, 'wrangler.json');
const wrangler = path.join(REPO, 'node_modules/.bin/wrangler');
const env = {...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: ''};
const run = (args, label) => {const r = spawnSync(wrangler, args, {cwd: STATE, env, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(label + ': ' + (r.stderr || r.stdout).slice(-600)); return r.stdout;};
let dev = null, stub = null;
const stop = () => {try {dev?.kill('SIGINT');} catch {} try {stub?.close();} catch {} try {fs.rmSync(STATE, {recursive: true, force: true});} catch {}};
process.on('exit', stop);

const bundle = fs.readFileSync(path.join(REPO, 'dist/server/index.js'), 'utf8');
fs.writeFileSync(path.join(STATE, 'index.js'), bundle.split('https://api.themoviedb.org/3/').join(`http://127.0.0.1:${STUB}/3/`));
fs.copyFileSync(path.join(REPO, 'dist/server/workflow-entry.js'), path.join(STATE, 'workflow-entry.js'));
fs.writeFileSync(CONFIG, JSON.stringify({name: 'iptv-air746-profile', main: path.join(STATE, 'workflow-entry.js'), compatibility_date: '2026-10-18',
  vars: {PREDICTION_DB_REQUIRED: 'on', RATINGS_DB_REQUIRED: 'on', TMDB_API_READ_ACCESS_TOKEN: 'local-stub', TMDB_REQUEST_INTERVAL_MS: '0'},
  d1_databases: [{binding: 'DB', database_name: 'iptv', database_id: '00000000-0000-4000-8000-000000000746'}], r2_buckets: [{binding: 'BUCKET', bucket_name: 'iptv'}],
  workflows: [{name: 'iptv-discovery', binding: 'DISCOVERY_WORKFLOW', class_name: 'DiscoveryWorkflow'}]}));

// The local D1: create it, then replace its sqlite file with the fixture.
run(['d1', 'execute', 'iptv', '--local', '--persist-to', PERSIST, '--config', CONFIG, '--command', 'SELECT 1', '--yes'], 'd1 init');
const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
const databases = walk(PERSIST).filter(file => /\.sqlite$/.test(file) && /d1/i.test(file) && !/metadata\.sqlite$/.test(file));
if (databases.length !== 1) throw new Error('expected one local D1 sqlite file, found ' + databases.length);
for (const suffix of ['', '-wal', '-shm']) fs.rmSync(databases[0] + suffix, {force: true});
fs.copyFileSync(FIXTURE, databases[0]);
const visible = JSON.parse(run(['d1', 'execute', 'iptv', '--local', '--persist-to', PERSIST, '--config', CONFIG, '--command', "SELECT COUNT(*) AS n FROM discovery_admission WHERE state='current'", '--json', '--yes'], 'd1 count'));
console.error('catalog Films visible through the local D1:', visible[0]?.results?.[0]?.n);
// The R2 objects the chunk reads in this world (the rest is in D1).
const put = (key, value) => {const file = path.join(STATE, 'r2-' + Buffer.from(key).toString('hex')); fs.writeFileSync(file, JSON.stringify(value)); run(['r2', 'object', 'put', 'iptv/' + key, '--file', file, '--local', '--persist-to', PERSIST, '--config', CONFIG], 'r2 put ' + key);};
put('epg/published-generation.json', {phase: 'published', programmeRunId: 'p1'});
put('programme.json', {runId: 'p1', films: []});
put('sync.json', {runId: 'p1', stage: 'complete'});
put('enrichment/profile/versions/1.json', {version: 1, profileHash: 'p', profile: {ratingScale: 'Half stars'}});

// The TMDB stub: `Фильм N` is found as TMDB N and verified.
let tmdbCalls = 0;
stub = http.createServer((req, res) => {
  tmdbCalls++; const url = new URL(req.url, 'http://x'); let body = {}, status = 404;
  if (url.pathname.includes('/search/movie')) {const m = /Фильм (\d+)/.exec(url.searchParams.get('query') || ''); status = 200; body = {page: 1, results: m ? [{id: Number(m[1]), title: 'Фильм ' + m[1], original_title: 'Фильм ' + m[1], release_date: (1950 + Number(m[1]) % 70) + '-01-01'}] : [], total_pages: 1};}
  else {const m = /\/movie\/(\d+)/.exec(url.pathname); if (m) {const id = Number(m[1]); status = 200; body = {id, title: 'Фильм ' + id, original_title: 'Фильм ' + id, release_date: (1950 + id % 70) + '-01-01', runtime: 100, genres: [{id: 18, name: 'Drama'}], overview: 'Описание ' + id, credits: {cast: [], crew: []}, translations: {translations: []}, alternative_titles: {titles: []}, poster_path: '/p' + id + '.jpg'};}}
  res.writeHead(status, {'Content-Type': 'application/json'}); res.end(JSON.stringify(body));
}).listen(STUB, '127.0.0.1');

dev = spawn(wrangler, ['dev', '--config', CONFIG, '--local', '--ip', '127.0.0.1', '--port', String(PORT), '--inspector-port', String(INSPECTOR), '--persist-to', PERSIST, '--show-interactive-dev-session=false'], {cwd: STATE, env});
let log = ''; dev.stdout.on('data', data => {log += data;}); dev.stderr.on('data', data => {log += data;});
for (let i = 0; i < 900 && !/Ready on/.test(log); i++) await new Promise(resolve => setTimeout(resolve, 200));
if (!/Ready on/.test(log)) {console.error(log.slice(-2500)); stop(); process.exit(1);}
const targets = await (await fetch(`http://127.0.0.1:${INSPECTOR}/json`)).json();
// The wrangler inspector proxy accepts DevTools origins only.
const socket = new WebSocket(targets[0].webSocketDebuggerUrl, {headers: {Origin: 'https://devtools.devprod.cloudflare.dev'}});
await new Promise((resolve, reject) => {socket.onopen = resolve; socket.onerror = event => reject(new Error('inspector: ' + (event?.message || 'connection failed')));});
let id = 0; const waiting = new Map();
socket.onmessage = event => {const message = JSON.parse(event.data); if (message.id && waiting.has(message.id)) {waiting.get(message.id)(message.result || message.error); waiting.delete(message.id);}};
const call = (method, params = {}) => new Promise(resolve => {const n = ++id; const timer = setTimeout(() => {waiting.delete(n); resolve(null);}, 5000); waiting.set(n, value => {clearTimeout(timer); resolve(value);}); socket.send(JSON.stringify({id: n, method, params}));});
const heap = async () => {const r = await call('Runtime.getHeapUsage'); return r ? {used: r.usedSize, total: r.totalSize} : null;};
const MB = bytes => +(bytes / 1048576).toFixed(1);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const fresh = await heap();
console.log(JSON.stringify({fixture: path.basename(FIXTURE), freshIsolateUsedMB: fresh && MB(fresh.used), freshIsolateCommittedMB: fresh && MB(fresh.total)}));

let running = true, maxUsed = 0, maxCommitted = 0, samples = 0; const series = [], started = Date.now();
const sampler = (async () => {
  let next = 0;
  while (running) {
    const h = await heap(), now = Date.now() - started;
    if (h) {samples++; maxUsed = Math.max(maxUsed, h.used); maxCommitted = Math.max(maxCommitted, h.total); if (now >= next) {series.push({t: Math.round(now / 1000), used: MB(h.used), committed: MB(h.total), peakUsed: MB(maxUsed), tmdbCalls}); next = now + 5000;}}
    await sleep(25);
  }
})();
const trigger = await fetch(`http://127.0.0.1:${PORT}/api/enrichment/discovery/resolve`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({limit: 24, chunkBudgetMs: 300000})}).then(async r => ({status: r.status, body: await r.json()})).catch(e => ({status: 'error', body: String(e.message)}));
console.error('Workflow start:', trigger.status, JSON.stringify(trigger.body?.workflow ?? trigger.body).slice(0, 200));
await sleep(SECONDS * 1000);
running = false; await sampler;
console.log(JSON.stringify({seconds: SECONDS, samples, maxUsedMB: MB(maxUsed), maxCommittedMB: MB(maxCommitted), tmdbCalls}));
console.log(series.map(row => `${row.t}s used=${row.used} committed=${row.committed} peakUsed=${row.peakUsed} tmdbCalls=${row.tmdbCalls}`).join('\n'));
stop(); process.exit(0);
