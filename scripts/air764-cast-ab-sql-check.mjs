// AIR-764 cast A/B: bounded static/SQLite check of the OUTER statement actually sent per Film by each variant.
// Usage: node scripts/air764-cast-ab-sql-check.mjs <canonical.sqlite> [film]
// Builds each arm in a temp copy of src/ and build.mjs at the pinned baseline 0c08cb3 (base + docs/evidence/film-person/air-764-cast-ab/variant-*.patch), extracts the
// outer statement text from the patched reader, and reports UTF-8 bytes, row parity over every cohort Film, SQLite VM
// steps and credit-index seeks for one Film. No workerd, no profiling, no write (read-only database).
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const [,, dbFile, film = 'film:tmdb:1001'] = process.argv;
if (!dbFile) { console.error('usage: node scripts/air764-cast-ab-sql-check.mjs <canonical.sqlite> [film]'); process.exit(2); }
const PINNED = '0c08cb3'; // main at the start of the A/B (the baseline of the evidence)
const ARMS = {base: null, A: 'variant-A.patch', A2: 'variant-A2.patch', A3: 'variant-A3.patch', B: 'variant-B.patch'};
const run = (cmd, args, input) => spawnSync(cmd, args, {input, encoding: 'utf8'});
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16);
const db = new DatabaseSync(dbFile, {readOnly: true});
const ids = db.prepare("SELECT DISTINCT film_id FROM film_person_credit_record WHERE film_id LIKE 'film:tmdb:%' ORDER BY film_id").all().map(r => r.film_id);
const arms = {};
for (const [name, patch] of Object.entries(ARMS)) {
  const dir = mkdtempSync(path.join(tmpdir(), `air764-${name}-`));
  // the pinned baseline of the experiment, not the working tree: the implementation has since landed in src/
  const tar = spawnSync('sh', ['-c', `git -C '${repo}' archive ${PINNED} src build.mjs | tar -x -C '${dir}'`], {encoding: 'utf8'});
  if (tar.status) throw new Error(`${name}: git archive ${PINNED} failed\n${tar.stderr}`);
  if (patch) {
    const r = run('patch', ['-p1', '-d', dir, '--no-backup-if-mismatch', '-i', path.join(repo, 'docs/evidence/film-person/air-764-cast-ab', patch)]);
    if (r.status) throw new Error(`${name}: patch failed\n${r.stdout}${r.stderr}`);
  }
  const reader = readFileSync(path.join(dir, 'src/canonical-catalog-reader.js'), 'utf8');
  const outer = /\[`(SELECT c[^`]*?FROM \(\$\{([A-Z_]+)\}\) c)`,\[id/.exec(reader);
  if (!outer) throw new Error(`${name}: outer statement not found in the patched reader`);
  const mod = await import(pathToFileURL(path.join(dir, 'src/film-person-authority.js')).href);
  const inner = mod[outer[2]];
  if (typeof inner !== 'string') throw new Error(`${name}: ${outer[2]} is not exported`);
  const sql = outer[1].replace(`\${${outer[2]}}`, () => inner);
  arms[name] = {sql, innerName: outer[2], bytes: Buffer.byteLength(sql), guard: /'guard'/.test(sql)};
}
const keys = ['role', 'person_id', 'role_id', 'name', 'probe_full', 'name_facts', 'original', 'holder_revision'];
const stmt = Object.fromEntries(Object.entries(arms).map(([n, a]) => [n, db.prepare(a.sql)]));
const acc = Object.fromEntries(Object.keys(arms).map(n => [n, {hash: createHash('sha256'), rows: 0}]));
let differing = 0;
for (const id of ids) {
  const norms = Object.keys(arms).map(n => {
    const rows = stmt[n].all(id, 201, id, 201).filter(r => Number(r.rank) >= 0 || r.rank === undefined);
    const norm = JSON.stringify(rows.map(r => keys.map(k => r[k] ?? null)));
    acc[n].hash.update(norm); acc[n].rows += rows.length; return norm;
  });
  if (norms.some(x => x !== norms[0])) differing++;
}
const params = `.parameter init\n.parameter set ?1 '${film}'\n.parameter set ?2 201\n.parameter set ?3 '${film}'\n.parameter set ?4 201\n`;
const out = {};
for (const [n, a] of Object.entries(arms)) {
  const stats = run('sqlite3', ['-readonly', dbFile], params + `.stats on\nSELECT count(*) FROM (${a.sql});\n`).stdout;
  const full = run('sqlite3', ['-readonly', dbFile], params + `.stats on\n${a.sql};\n`).stdout; // the statement itself: every projected column is evaluated and returned
  const plan = run('sqlite3', ['-readonly', dbFile], params + `EXPLAIN QUERY PLAN ${a.sql};\n`).stdout.split('\n');
  out[n] = {statementUtf8Bytes: a.bytes, innerConstant: a.innerName, guardRow: a.guard, rows: acc[n].rows, rowsHash: acc[n].hash.digest('hex').slice(0, 12),
    vmSteps: Number(/Virtual Machine Steps:\s*(\d+)/.exec(stats)?.[1]), vmStepsFullProjection: Number(/Virtual Machine Steps:\s*(\d+)/.exec(full)?.[1]), fullscanSteps: Number(/Fullscan Steps:\s*(\d+)/.exec(stats)?.[1]),
    creditIndexSeeks: plan.filter(l => /SEARCH .*film_person_credit_record/.test(l)).length};
}
console.log(JSON.stringify({fixture: path.basename(path.dirname(dbFile)) + '/' + path.basename(dbFile), fixtureSha256: sha(dbFile), film, cohortFilms: ids.length, filmsWithDifferingRows: differing, arms: out}, null, 1));
