import './tmp-scope.mjs'; // this file's own fixtures live under a private root too
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

// AIR-995 regression. (a) tests/tmp-scope.mjs, the preload behind `npm run test:one -- tests/x.mjs`; (b) the shared helpers that used to leave a directory behind.
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const scopeUrl = pathToFileURL(path.join(here, 'tmp-scope.mjs')).href;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-fixture-'));

function childEnv(parent, extra = {}) {
  const env = {...process.env, TMPDIR: parent, TMP: parent, TEMP: parent, ...extra};
  delete env.IPTV_TEST_DIRECT_ROOT;
  if (!('IPTV_TEST_RUN_ROOT' in extra)) delete env.IPTV_TEST_RUN_ROOT;
  return env;
}
// mode 'import': the fixture imports tmp-scope itself; mode 'preload': it is loaded with `node --import`, as `npm run test:one` does.
function run(body, {mode = 'import', env: extra = {}} = {}) {
  const parent = fs.mkdtempSync(path.join(sandbox, 'tmp-'));
  const script = path.join(sandbox, 'fixture-' + path.basename(parent) + '.mjs');
  fs.writeFileSync(script, (mode === 'import' ? `import ${JSON.stringify(scopeUrl)};\n` : '')
    + `import fs from 'node:fs';import os from 'node:os';import path from 'node:path';\n`
    + `const d=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-leaky-'));fs.writeFileSync(path.join(d,'x.sqlite'),'data');\n${body}\n`);
  const args = mode === 'preload' ? ['--import', scopeUrl, script] : [script];
  const result = spawnSync(process.execPath, args, {env: childEnv(parent, extra), encoding: 'utf8'});
  return {result, left: fs.readdirSync(parent), parent};
}

for (const mode of ['import', 'preload']) {
  {
    const {result, left} = run('', {mode});
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(left, [], mode + ': a passing run leaves nothing');
  }
  {
    const {result, left, parent} = run('process.exitCode = 3;', {mode});
    assert.equal(result.status, 3);
    assert.equal(left.length, 1, mode + ': a failing run keeps exactly its own root');
    assert.match(left[0], /^iptv-direct-/);
    assert.match(result.stderr, /temporary root kept/);
    assert.ok(fs.readdirSync(path.join(parent, left[0])).some(name => name.startsWith('iptv-leaky-')));
  }
  {
    const {result, left} = run('process.kill(process.pid, "SIGTERM"); await new Promise(r => setTimeout(r, 5000));', {mode});
    assert.equal(result.signal, 'SIGTERM');
    assert.deepEqual(left, [], mode + ': SIGTERM removes the root');
  }
}
{
  const {result, left} = run('', {env: {IPTV_TEST_RUN_ROOT: '/nonexistent-runner-root'}});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(left.length, 1, 'under a runner root the guard does nothing (the runner deletes that root)');
  assert.match(left[0], /^iptv-leaky-/);
}

// (b) Shared helpers: after a passing use, nothing of theirs remains in TMPDIR. Run bare (no tmp-scope), from the repository root.
const helpers = ['prediction-d1-flow-lib.mjs', 'on-hold-chain.mjs', 'prediction-p17e-bundle-lib.mjs'];
for (const helper of helpers) {
  const parent = fs.mkdtempSync(path.join(sandbox, 'helper-'));
  const source = `import ${JSON.stringify(pathToFileURL(path.join(here, helper)).href)};`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {cwd: repo, env: childEnv(parent), encoding: 'utf8'});
  assert.equal(result.status, 0, helper + ': ' + result.stderr);
  assert.deepEqual(fs.readdirSync(parent), [], helper + ' leaves nothing behind after a passing use');
}
{
  // The helper itself: removes only what it created, keeps it after a failure.
  const parent = fs.mkdtempSync(path.join(sandbox, 'sd-'));
  const url = JSON.stringify(pathToFileURL(path.join(here, 'scratch-dir.mjs')).href);
  const make = exit => spawnSync(process.execPath, ['--input-type=module', '-e', `import {scratchDir} from ${url};import fs from 'node:fs';fs.writeFileSync(scratchDir('iptv-sd-')+'/f','x');process.exitCode=${exit};`], {env: childEnv(parent), encoding: 'utf8'});
  fs.mkdirSync(path.join(parent, 'iptv-bystander'));
  assert.equal(make(0).status, 0);
  assert.deepEqual(fs.readdirSync(parent), ['iptv-bystander'], 'a pass removes its own directory and nothing else');
  assert.equal(make(2).status, 2);
  assert.equal(fs.readdirSync(parent).filter(n => n.startsWith('iptv-sd-')).length, 1, 'a failure keeps it');
}
console.log('tmp-scope-leak: ok');
