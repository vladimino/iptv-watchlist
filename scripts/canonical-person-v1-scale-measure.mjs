// AIR-763 / ADR 0253: offline synthetic representative-scale measurement of V1 with PASS-only retention. Synthetic rows only, scratch sqlite under the OS temp directory, no production, no network, no credentials.
// Usage: node scripts/canonical-person-v1-scale-measure.mjs [scale]               full run: real O2 seed/preflight/run, then V1 with retention (scale 1 = the dated production totals: 57,803 records,
//        node scripts/canonical-person-v1-scale-measure.mjs finalization [scale]  56,239 holders, 116,114 credits, 13,000 Films; hours at scale 1, almost all of it the O2 world preparation)
// `finalization` skips O2 and V1: it builds a representative-SIZE source (the world plus rows derived into the record tables, NOT an O2 output) and times the retention finalization/publication path in isolation, 3 repetitions.
// The scratch directories (this run's and the schema-source directory `migrated()` creates) are removed at the end; set AIR763_KEEP=1 to keep them. Not a test, not part of any gate.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
const R = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const {migrated} = await import(R + '/tests/prediction-d1-flow-lib.mjs');
const {d1Standin} = await import(R + '/tests/d1-standin.mjs');
const {sqliteSync} = await import(R + '/tests/sqlite-session.mjs');
const O2 = await import(R + '/scripts/canonical-person-o2-production.mjs');
const V1 = await import(R + '/scripts/canonical-person-v1-parity.mjs');
const Retained = await import(R + '/scripts/canonical-person-v1-retained.mjs');
const MODE = process.argv[2] === 'finalization' ? 'finalization' : 'full';
const SCALE = Number(process.argv[MODE === 'finalization' ? 3 : 2] ?? 1);          // 1 = production-shaped totals from the dated evidence
const RECORDS = Math.round(57803 * SCALE), PAIRS = Math.round(1564 * SCALE), FILMS = Math.round(13000 * SCALE), CREDITS = Math.round(116114 * SCALE), REVROWS = Math.round(2210 * SCALE);
const AT = '2026-12-08T10:00:00.000Z', now = () => AT;
const out = {mode: MODE, scale: SCALE, params: {RECORDS, PAIRS, FILMS, CREDITS, REVROWS}, phases: {}};
const t = async (name, fn) => { const s = performance.now(); const v = await fn(); out.phases[name] = Math.round(performance.now() - s) / 1000; process.stderr.write(name + ' ' + out.phases[name] + 's (process rss sampled after the phase, not a per-phase peak) rss=' + Math.round(process.memoryUsage().rss / 1048576) + 'MB\n'); return v; };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'air763-scale-'));
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 30}); if (r.status !== 0) throw new Error(String(r.stderr).slice(0, 500)); };
const file = migrated();
const chunk = (rows, n) => { const o = []; for (let i = 0; i < rows.length; i += n) o.push(rows.slice(i, i + n)); return o; };
const ins = (table, cols, rows) => chunk(rows, 400).map(c => `INSERT INTO ${table} (${cols}) VALUES ${c.join(',')};`).join('\n');
// records: PAIRS pairs (legacy actor + tmdb actor sharing a wikidata id) + singles
const ids = []; const pair = [];
for (let i = 0; i < PAIRS; i++) { const a = `person:actor/pair-${i}`, b = `person:tmdb_actor/${100000 + i}`; ids.push(a, b); pair.push([a, b, 'Q' + (5000000 + i)]); }
const singles = RECORDS - 2 * PAIRS;
for (let i = 0; i < singles; i++) ids.push(i % 5 === 0 ? `person:tmdb_director/${300000 + i}` : `person:tmdb_actor/${300000 + i}`);
const directors = ids.filter(i => i.includes('tmdb_director'));
const filmIds = Array.from({length: FILMS}, (_, i) => `film:tmdb:${i + 1}`);
await t('build_world', async () => {
  const sqlText = [
    `UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;`,
    `UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;`,
    `UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;`,
    ins('film', 'id,contract_version,canonical_identity,updated_at', filmIds.map((f, i) => `('${f}',1,'tmdb:${i + 1}','${AT}')`)),
    ins('person', 'id,role_id,contract_version,updated_at', ids.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`)),
    ins('canonical_revision', 'kind,id,revision,updated_at', ids.slice(0, REVROWS).map(id => `('person','${id}',1,'${AT}')`)),
    ins('person_external_id', 'person_id,scheme,value,trusted,conflicting,provenance_json', [
      ...pair.flatMap(([a, b, q]) => [`('${a}','wikidata','${q}',1,0,'{"source":"letterboxd","obtained":"bridge"}')`, `('${b}','wikidata','${q}',1,0,'{"source":"tmdb","obtained":"external_ids"}')`]),
      ...ids.filter(i => i.startsWith('person:tmdb_') && !pair.some(p => p[1] === i)).map((id, k) => `('${id}','imdb','nm${String(9000000 + k)}',1,0,'{"source":"tmdb","obtained":"external_ids"}')`)]),
    ins('person_alias', 'person_id,kind,value,provenance_json', ids.map((id, k) => `('${id}','name','Synthetic Person ${k}','{"source":"legacy"}')`)),
  ].join('\n');
  exec(file, 'PRAGMA foreign_keys=ON;\n' + sqlText);
  // credits: ~CREDITS spread over the films, each person credited at least once; directors only as 'director'
  const credits = []; const seen = new Set(); const perFilm = new Map();
  const add = (f, p, role) => { const key = f + '|' + p + '|' + role; if (seen.has(key)) return false; seen.add(key); const o = perFilm.get(f + role) ?? 0; perFilm.set(f + role, o + 1); credits.push(`('${f}','${p}','${role}',${o})`); return true; };
  let rng = 12345; const rand = n => { rng = (rng + 0x6D2B79F5) | 0; let x = Math.imul(rng ^ (rng >>> 15), 1 | rng); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return (((x ^ (x >>> 14)) >>> 0) % n); };
  ids.forEach((p, k) => add(filmIds[k % FILMS], p, p.includes('director') ? 'director' : 'actor'));
  while (credits.length < CREDITS) { const p = ids[rand(ids.length)]; add(filmIds[rand(FILMS)], p, p.includes('director') ? 'director' : 'actor'); }
  exec(file, 'PRAGMA foreign_keys=ON;\n' + ins('film_person_credit', 'film_id,person_id,role,ordinal', credits));
  out.world = {records: ids.length, credits: credits.length, films: FILMS, bytes: fs.statSync(file).size};
});

const cleanup = () => { if (process.env.AIR763_KEEP === '1') { process.stderr.write('kept ' + dir + ' and ' + path.dirname(file) + '\n'); return; } fs.rmSync(dir, {recursive: true, force: true}); if (path.basename(file).startsWith('flow-')) fs.rmSync(path.dirname(file), {recursive: true, force: true}); process.stderr.write('scratch removed\n'); };
if (MODE === 'finalization') {
  // representative-SIZE source: the world plus rows DERIVED into the record tables (not an O2 output; the guard triggers are dropped on this throwaway copy only)
  await t('derive_record_tables', async () => {
    const triggers = sqliteSync(['-json', file, "SELECT name FROM sqlite_master WHERE type='trigger'"], {encoding: 'utf8', maxBuffer: 1 << 28}).stdout;
    const names = JSON.parse(triggers || '[]').map(r => r.name);
    exec(file, 'PRAGMA foreign_keys=ON;\n' + names.map(n => 'DROP TRIGGER IF EXISTS "' + n + '";').join('\n') + `
INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) SELECT id,id,CASE WHEN id LIKE 'person:tmdb%' THEN 'tmdb' ELSE 'letterboxd' END,'${AT}','${AT}' FROM person;
INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) SELECT id,id,'name','Synthetic Person '||rowid,'legacy',NULL,'name','${AT}',NULL FROM person;
INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) SELECT person_id,person_id,CASE scheme WHEN 'imdb' THEN 'imdb_nm' ELSE scheme END,value,trusted,conflicting,'tmdb','external_ids','${AT}',provenance_json FROM person_external_id;
INSERT OR IGNORE INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at,provenance_json) SELECT id,id,'tmdb_person',substr(id,instr(id,'/')+1),1,0,'tmdb','credit','${AT}',NULL FROM person WHERE id LIKE 'person:tmdb%';
INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) SELECT film_id,person_id,person_id,role,'tmdb',ordinal,NULL,NULL,'${AT}' FROM film_person_credit;
INSERT OR IGNORE INTO person_key_claim (scheme,value,person_id,revision) SELECT scheme,value,record_id,1 FROM person_record_external_id;
INSERT OR IGNORE INTO person_key_claim (scheme,value,person_id,revision) SELECT 'letterboxd_person',substr(id,instr(id,'/')+1),id,1 FROM person WHERE id LIKE 'person:actor/%';
INSERT INTO person_redirect (from_id,to_person_id,at) SELECT 'person:tmdb_actor/'||(100000+CAST(substr(id,19) AS INTEGER)),id,'${AT}' FROM person WHERE id LIKE 'person:actor/pair-%';
`);
  });
  out.source = {bytes: fs.statSync(file).size, person_record: sqliteSync(['-json', file, 'SELECT COUNT(*) n FROM person_record'], {encoding: 'utf8'}).stdout.trim()};
  const base = path.join(dir, 'fin'); fs.mkdirSync(base);
  const revisions = {person: Object.fromEntries(ids.map(id => [id, 1])), film: {}};
  const counts = {person: ids.length, film: FILMS};
  const markers = {synthetic: true};
  const sha = x => crypto.createHash('sha256').update(x).digest('hex');
  const {stableJson} = await import(R + '/src/canonical-person-key.js');
  const fence = {at: AT, markers, markersDigest: sha(stableJson(markers)), counts, countsDigest: sha(stableJson(counts)), revisions, personDigest: V1.revisionMapDigest(revisions.person), filmDigest: V1.revisionMapDigest(revisions.film), personRows: ids.length, filmRows: 0};
  const {migrationsIdentity} = await import(R + '/scripts/local-d1.mjs');
  const migrations = await migrationsIdentity();
  const schemaDigest = V1.schemaObjectsDigest(JSON.parse(sqliteSync(['-json', file, V1.schemaObjectsSql], {encoding: 'utf8', maxBuffer: 1 << 28}).stdout));
  const timeIt = (fn) => { const s0 = performance.now(); const v = fn(); return [Math.round((performance.now() - s0)) / 1000, v]; };
  const reps = [];
  for (let i = 0; i < 3; i++) {
    const row = {};
    // isolated primitives of the finalization path, on their own scratch copies of the same source
    const vac = path.join(base, 'vac-' + i + '.sqlite');
    [row.vacuumIntoS] = timeIt(() => { const r = sqliteSync(['-bail', file], {input: "VACUUM INTO '" + vac + "';\n", encoding: 'utf8', maxBuffer: 1 << 24}); if (r.status !== 0) throw new Error('vacuum'); });
    [row.journalModeAndIntegrityCheckS] = timeIt(() => { const r = sqliteSync(['-bail', vac], {input: 'PRAGMA journal_mode=DELETE;\nPRAGMA integrity_check;\n', encoding: 'utf8', maxBuffer: 1 << 24}); if (r.status !== 0) throw new Error('integrity'); });
    let bytes; [row.readFileAndSha256S, bytes] = timeIt(() => { const b = fs.readFileSync(vac); sha(b); return b; });
    row.fileBytes = bytes.length; fs.rmSync(vac);
    // the real functions, end to end
    const dirI = path.join(base, 'artifact-' + i);
    let stage; const t0 = performance.now();
    stage = await V1.stageRetention({dir: dirI, replica: {file, applied: {files: 73, version: 73}}, fence, pins: {tree: 'a'.repeat(40), commit: 'b'.repeat(40)}, o2: {baselineFileSha256: '0'.repeat(64), factsFileSha256: '1'.repeat(64), baselineWatermark: {}}, groundedRecordsSha256: '2'.repeat(64), schemaDigest, migrations});
    row.stageRetentionS = Math.round(performance.now() - t0) / 1000;
    const evidence = {retention: {manifestBodySha256: stage.bodySha256}};
    const result = {passed: true, ok: true, evidence, evidenceSha256: V1.evidenceSha256(evidence)};
    [row.publishRetentionS] = timeIt(() => V1.publishRetention(stage, result));
    row.manifestBytes = fs.statSync(path.join(dirI, 'manifest.json')).size; row.replicaBytes = fs.statSync(path.join(dirI, 'replica.sqlite')).size;
    reps.push(row); process.stderr.write(JSON.stringify(row) + '\n');
    fs.chmodSync(path.join(dirI, 'replica.sqlite'), 0o600); fs.chmodSync(path.join(dirI, 'manifest.json'), 0o600);
  }
  out.finalization = reps;
  out.peakRssMB = Math.round(process.resourceUsage().maxRSS / 1024);
  console.log(JSON.stringify(out, null, 1));
  cleanup();
  process.exit(0);
}

let lastStmt = '', lastAt = Date.now(); const slow = new Map();
const db = d1Standin(file, {onQuery: text => { const n = Date.now(); if (lastStmt && n - lastAt > 3000) slow.set(lastStmt.slice(0, 300), n - lastAt); lastStmt = text; lastAt = n; }}); setInterval(() => { if (Date.now() - lastAt > 60000) process.stderr.write('RUNNING>60s: ' + lastStmt.slice(0, 1500) + '\n'); }, 60000).unref(); const stateDir = path.join(dir, 'o2'); fs.mkdirSync(stateDir, {recursive: true});
const o2sha = O2.operatorSha256();
await t('o2_seed', () => O2.execute('seed', {binding: db, params: {operatorSha256: o2sha, at: AT, batchSize: 100}, now}));
await t('o2_preflight', () => O2.execute('preflight', {binding: db, now, params: {stateDir}}));
const ran = await t('o2_run', () => O2.execute('run', {binding: db, params: {operatorSha256: o2sha, at: AT, stateDir}, now}));
out.o2 = {done: ran.done};
const cnt = q => Number(sqliteSync(['-json', file, q], {encoding: 'utf8'}).stdout.match(/:(\d+)/)?.[1]);
out.postO2 = {person_record: cnt('SELECT COUNT(*) n FROM person_record'), holders: cnt('SELECT COUNT(DISTINCT person_id) n FROM person_record'), person_key_claim: cnt('SELECT COUNT(*) n FROM person_key_claim'), revision_rows: cnt("SELECT COUNT(*) n FROM canonical_revision WHERE kind='person'")};
const TREE = 'a'.repeat(40), gitProbe = () => ({tree: TREE, commit: 'b'.repeat(40), clean: true});
const report = path.join(dir, 'report.json'), retain = path.join(dir, 'artifact'), work = path.join(dir, 'work', 'replica');
fs.mkdirSync(path.dirname(work));
const argv = ['node', 'v1', '--target', 'iptv', '--verify', '--operator-sha256', V1.operatorSha256(), '--tree', TREE, '--state-dir', stateDir, '--work-dir', work, '--report-file', report, '--retain-pass-replica', retain];
const ru0 = process.resourceUsage();
const res = await t('v1_verify_with_retention', () => V1.runCanonicalPersonV1Parity({argv, deps: {binding: db, now, gitProbe, sleep: async () => {}}}));
const ru1 = process.resourceUsage();
out.v1 = {exit: res.exit, passed: res.result.passed, ok: res.result.ok, stop: res.result.stop ?? null, retention: res.result.retention ? {published: res.result.retention.published} : null, userCpuS: Math.round((ru1.userCPUTime - ru0.userCPUTime) / 1000) / 1000, systemCpuS: Math.round((ru1.systemCPUTime - ru0.systemCPUTime) / 1000) / 1000, maxRssMB: Math.round(ru1.maxRSS / 1024)};
if (res.exit === 0) {
  const rep = JSON.parse(fs.readFileSync(report, 'utf8')); const ev = rep.evidence;
  out.evidence = {reportBytes: fs.statSync(report).size, personRows: ev.revisions?.personRows, tables: ev.tables ? Object.fromEntries(Object.entries(ev.tables).map(([k, v]) => [k, v.rows ?? v])) : null, grounding: {attempted: ev.grounding.attempted, observed: ev.grounding.observed, failures: ev.grounding.failures, liveStatementKinds: Array.isArray(ev.grounding.liveStatements?.items) ? ev.grounding.liveStatements.items.length : null, liveStatementTotal: Array.isArray(ev.grounding.liveStatements?.items) ? ev.grounding.liveStatements.items.reduce((n, i) => n + (i.count ?? 1), 0) : null, liveStatementKeys: Object.keys(ev.grounding.liveStatements ?? {})}, statementsFollowing: ev.fences?.reconcile?.statementsFollowing, fenceReads: ev.statements ?? null};
  out.artifact = {replicaBytes: fs.statSync(path.join(retain, 'replica.sqlite')).size, manifestBytes: fs.statSync(path.join(retain, 'manifest.json')).size};
  const expected = {approved: {operatorSha256: V1.operatorSha256(), tree: TREE}, consumer: await Retained.currentCompatibility()};
  const a = {dir: retain, acceptedEvidenceSha256: rep.evidenceSha256, reportFile: report, expected};
  await t('retained_verify', () => Retained.verifyRetained(a));
  await t('retained_sha256_only', () => crypto.createHash('sha256').update(fs.readFileSync(path.join(retain, 'replica.sqlite'))).digest('hex'));
  fs.mkdirSync(path.join(dir, 'wc'));
  const wc = await t('working_copy_open_copy_check', () => Retained.openWorkingCopy({...a, workDir: path.join(dir, 'wc', 'x')}));
  // small causal delta: 20 Films admitted (with their Film revision rows) after the retained run, then refreshed into the working copy. No Person revision is bumped here, so Person closure refresh is NOT covered by this step.
  exec(file, `PRAGMA foreign_keys=ON;\n` + Array.from({length: 20}, (_, i) => `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:9${i + 100000}',1,'tmdb:9${i + 100000}','${AT}'); INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:9${i + 100000}',1,'${AT}');`).join('\n'));
  const fresh = await V1.readFence(db, {now});
  await t('working_copy_refresh_small_delta', () => Retained.refreshWorkingCopy({live: db, working: wc, freshFence: fresh, now}));
  out.workingCopyBytes = fs.statSync(wc.file).size;
}
out.peakRssMB = Math.round(process.resourceUsage().maxRSS / 1024);
fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(out, null, 1));
console.log(JSON.stringify(out, null, 1));
cleanup();
