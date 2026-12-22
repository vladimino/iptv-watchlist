import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {FILES} from '../scripts/test-classification.mjs';

// AIR-995 regression: a test file run on its own must leave no `iptv-*` entry in its temporary directory after a passing run.
const here = path.dirname(fileURLToPath(import.meta.url));
const scopeUrl = path.join(here, 'tmp-scope.mjs');

// 1. Static rule: a test file that creates temporary directories imports tests/tmp-scope.mjs as its very first import.
const offenders = [];
for (const [file, entry] of Object.entries(FILES)) {
  if (!['core', 'split', 'non-functional'].includes(entry.suite) || entry.parked) continue;
  const full = path.join(here, file);
  if (!fs.existsSync(full)) continue;
  const source = fs.readFileSync(full, 'utf8');
  if (!/mkdtemp|os\.tmpdir\(|\btmpdir\(\)/.test(source)) continue;
  const first = source.split('\n').find(line => /^\s*import\b/.test(line));
  if (!first || !/['"]\.\/tmp-scope\.mjs['"]/.test(first)) offenders.push(file);
}
assert.deepEqual(offenders, [], 'these test files create temporary directories without importing ./tmp-scope.mjs first: ' + offenders.join(', '));

// 2. Dynamic: run a fixture in a child with a fresh empty TMPDIR and look at what is left.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-fixture-'));
function run(body, extraEnv = {}) {
  const parent = fs.mkdtempSync(path.join(sandbox, 'tmp-'));
  const script = path.join(sandbox, 'fixture-' + path.basename(parent) + '.mjs');
  fs.writeFileSync(script, `import ${JSON.stringify(scopeUrl)};\nimport fs from 'node:fs';import os from 'node:os';import path from 'node:path';\n`
    + `const d=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-leaky-'));fs.writeFileSync(path.join(d,'x.sqlite'),'data');\n${body}\n`);
  const env = {...process.env, TMPDIR: parent, TMP: parent, TEMP: parent, ...extraEnv};
  delete env.IPTV_TEST_DIRECT_ROOT;
  if (!('IPTV_TEST_RUN_ROOT' in extraEnv)) delete env.IPTV_TEST_RUN_ROOT;
  const result = spawnSync(process.execPath, [script], {env, encoding: 'utf8'});
  return {result, left: fs.readdirSync(parent), parent};
}
{
  const {result, left} = run('');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(left, [], 'a passing direct run leaves nothing');
}
{
  const {result, left, parent} = run('process.exitCode = 3;');
  assert.equal(result.status, 3);
  assert.equal(left.length, 1, 'a failing run keeps exactly its own root as evidence');
  assert.match(left[0], /^iptv-direct-/);
  assert.match(result.stderr, /temporary root kept/);
  assert.ok(fs.readdirSync(path.join(parent, left[0])).some(name => name.startsWith('iptv-leaky-')));
}
{
  const {result, left} = run('', {IPTV_TEST_RUN_ROOT: '/nonexistent-runner-root'});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(left.length, 1, 'under the runner the guard does nothing: the creator wrote straight into TMPDIR (the runner deletes that root)');
  assert.match(left[0], /^iptv-leaky-/);
}
{
  const {result, left} = run('process.kill(process.pid, "SIGTERM"); await new Promise(r => setTimeout(r, 5000));');
  assert.equal(result.signal, 'SIGTERM');
  assert.deepEqual(left, [], 'a SIGTERM removes the root');
}
console.log('tmp-scope-leak: ok');
