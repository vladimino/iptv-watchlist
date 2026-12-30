// AIR-378: the bounded parallel test runner never loses a file, names every failure, bounds concurrency, runs serial-only files alone and
// leaves no orphan children. It is exercised against small synthetic test directories, never against the real suite.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {CORE_FIRST_SHARD_HEAVY_CREDIT, CORE_WEIGHTS, DEFAULT_WEIGHT, FIRST_SHARD_HEAVY_CREDIT, FIRST_SHARD_OFFSET, HEAVY_MIN_WEIGHT, HEAVY_MUTATION_PRESSURE, WEIGHTS, capture, HEAD_LIMIT, TAIL_LIMIT, parseShard, planTests} from '../scripts/run-tests.mjs';
import {nonFunctional} from './suite-gate.mjs';

const runner = path.resolve('scripts/run-tests.mjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'air378-runner-'));
let counter = 0;

function suite(files) {
  const directory = path.join(root, 'suite-' + (++counter));
  fs.mkdirSync(directory);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(directory, name), body);
  return directory;
}
function run(args, env = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [runner, ...args], {stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env, ...env}});
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => {stdout += chunk;});
    child.stderr.on('data', chunk => {stderr += chunk;});
    child.on('close', (code, signal) => resolve({code, signal, stdout, stderr}));
  });
}
// A killed process whose parent never reaps it (PID 1 in a container) stays as a zombie: it is dead, not running.
const alive = pid => {
  try {process.kill(pid, 0);} catch {return false;}
  try {return fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ')[1].split(' ')[0] !== 'Z';} catch {return true;}
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// AIR-992: the pid a fixture file records in its marker. `fs.writeFileSync` creates (truncates) the file before it writes the pid, so a poll on the file's mere existence can read an empty
// marker: Number('') is 0 and `alive(0)` signals the caller's own process group, which is always true, so "the running file was stopped" failed under load although the runner had behaved
// correctly. The wait is on a complete pid (digits only), never on existence; the bound is a generous poll count, not an expectation about elapsed time.
async function startedPid(marker, label) {
  let text = '';
  for (let i = 0; i < 300; i++) {
    try {text = fs.readFileSync(marker, 'utf8');} catch {text = '';}
    if (/^[1-9][0-9]*$/.test(text)) return Number(text);
    await sleep(100);
  }
  assert.fail(label + ': the file did not record a complete pid in its marker, got ' + JSON.stringify(text));
}

// AIR-992 guard: a marker that exists but is still empty (created, not yet written) must not be read as pid 0. The child opens the marker, holds it empty for 300 ms (a real child-process
// wait that cannot be injected; startedPid waits for the content, not for the time, so the margin is unbounded) and only then writes its pid.
{
  const marker = path.join(root, 'late-pid-marker');
  const child = spawn(process.execPath, ['-e', "const fs=require('fs');const fd=fs.openSync(process.argv[1],'w');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,300);fs.writeSync(fd,String(process.pid));fs.closeSync(fd);setInterval(()=>{},1000)", marker], {stdio: 'ignore'});
  while (!fs.existsSync(marker)) await sleep(10);
  assert.equal(fs.readFileSync(marker, 'utf8'), '', 'the marker exists and is still empty');
  assert.equal(await startedPid(marker, 'late marker'), child.pid, 'startedPid returns the real pid, never 0');
  child.kill('SIGKILL');
}

// 0. The bounded capture, directly, at its exact boundaries. Nothing is cut up to HEAD_LIMIT + TAIL_LIMIT characters; one more character
// (however the stream was chunked, and also when it ends right after the tail was trimmed) keeps the beginning and the end and says how much
// is missing.
{
  const notice = /\n\.\.\. \[(\d+) characters omitted\] \.\.\.\n/;
  const text = (chunks) => {const c = capture(); for (const chunk of chunks) c.push(chunk); return c;};
  const at = (n) => 'a'.repeat(n);
  // exactly full: no notice, nothing omitted
  let c = text([at(HEAD_LIMIT + TAIL_LIMIT)]);
  assert.equal(c.omitted(), 0);
  assert.equal(c.text().length, HEAD_LIMIT + TAIL_LIMIT);
  assert.doesNotMatch(c.text(), notice);
  // one character over: the notice appears with the right count
  c = text([at(HEAD_LIMIT + TAIL_LIMIT + 1)]);
  assert.equal(c.omitted(), 1);
  assert.equal(notice.exec(c.text())[1], '1');
  // the same overflow split across the head boundary, with a distinct head and tail
  c = text(['H'.repeat(HEAD_LIMIT - 1), 'XYZ', 'T'.repeat(TAIL_LIMIT - 1)]);
  assert.equal(c.omitted(), 1);
  assert.equal(c.text().slice(0, HEAD_LIMIT), 'H'.repeat(HEAD_LIMIT - 1) + 'X');
  assert.equal(c.text().slice(-TAIL_LIMIT), 'Z' + 'T'.repeat(TAIL_LIMIT - 1));
  assert.equal(notice.exec(c.text())[1], '1');
  // the trim boundary: the tail reaches 2 * TAIL_LIMIT + 1, is cut to exactly TAIL_LIMIT, and the stream ends right there
  c = text([at(HEAD_LIMIT), at(2 * TAIL_LIMIT + 1)]);
  assert.equal(c.omitted(), TAIL_LIMIT + 1, 'the dropped characters are counted although the tail is exactly TAIL_LIMIT');
  assert.ok(notice.test(c.text()), 'the separator is present right after a trim, although the tail is exactly TAIL_LIMIT');
  assert.equal(notice.exec(c.text())[1], String(TAIL_LIMIT + 1));
  assert.equal(c.text().length, HEAD_LIMIT + TAIL_LIMIT + c.text().match(notice)[0].length);
  // exactly 2 * TAIL_LIMIT in the tail does not trim yet: omitted is TAIL_LIMIT and the notice says so
  c = text([at(HEAD_LIMIT), at(2 * TAIL_LIMIT)]);
  assert.equal(c.omitted(), TAIL_LIMIT);
  assert.equal(notice.exec(c.text())[1], String(TAIL_LIMIT));
  // property: for any chunking, head + notice + tail covers the stream, the head is its start and the tail is its end
  let seed = 12345;
  const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  await nonFunctional('run-tests-runner-capture-sweep', async () => {
  for (const total of [10, HEAD_LIMIT - 1, HEAD_LIMIT, HEAD_LIMIT + 1, HEAD_LIMIT + TAIL_LIMIT - 1, HEAD_LIMIT + TAIL_LIMIT, HEAD_LIMIT + TAIL_LIMIT + 1, HEAD_LIMIT + 2 * TAIL_LIMIT, HEAD_LIMIT + 2 * TAIL_LIMIT + 1, HEAD_LIMIT + 5 * TAIL_LIMIT + 7]) {
    const stream = Array.from({length: total}, (_, i) => String.fromCharCode(97 + (i * 7 + (i >> 11)) % 26)).join('');
    for (const sizes of [[total], [1 << 16], [4097], [1 + Math.floor(random() * 3000000)]]) {
      const parts = []; let offset = 0, k = 0;
      while (offset < total) {const size = Math.max(1, sizes[k++ % sizes.length]); parts.push(stream.slice(offset, offset + size)); offset += size;}
      const result = text(parts), out = result.text(), lost = result.omitted();
      const label = `total ${total}, chunks ${sizes[0]}`;
      assert.equal(lost, Math.max(0, total - HEAD_LIMIT - TAIL_LIMIT), label);
      if (lost === 0) {assert.equal(out, stream, label); continue;}
      const found = notice.exec(out);
      assert.ok(found, label + ': the cut is marked');
      assert.equal(Number(found[1]), lost, label);
      assert.equal(out.slice(0, HEAD_LIMIT), stream.slice(0, HEAD_LIMIT), label + ': the beginning is kept');
      assert.equal(out.slice(-TAIL_LIMIT), stream.slice(-TAIL_LIMIT), label + ': the end is kept');
      assert.equal(HEAD_LIMIT + lost + TAIL_LIMIT, total, label + ': kept plus omitted is the whole stream');
    }
  }
  });
}

try {
  // 1. Everything passes: every file runs once, its own output is kept, the summary counts files, exit 0.
  {
    const dir = suite({
      'a.mjs': "console.log('alpha passed');",
      'b.mjs': "console.log('beta passed');",
      'c.txt': 'not a test',
      'names.mjs': "throw new Error('fixture-dependent files are excluded by name')",
    });
    const result = await run(['--dir', dir, '--jobs', '2']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /ok   a\.mjs/);
    assert.match(result.stdout, /alpha passed/);
    assert.match(result.stdout, /beta passed/);
    assert.match(result.stdout, /Passed 2 self-contained test files\./);
    assert.match(result.stdout, /Slowest files:/);
    assert.doesNotMatch(result.stdout + result.stderr, /names\.mjs/, 'the fixture-dependent exclusion list is kept');
  }

  // 2. A failing file is named with its exit code and its full stdout and stderr; the run exits non-zero; the other running files finish.
  {
    const dir = suite({
      'a-ok.mjs': "await new Promise(r => setTimeout(r, 300)); console.log('slow sibling finished');",
      'b-fail.mjs': "console.log('before the failure'); console.error('the assertion that failed'); process.exit(3);",
    });
    const result = await run(['--dir', dir, '--jobs', '2']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /FAIL b-fail\.mjs \([\d.]+s\): exit code 3/);
    assert.match(result.stderr, /before the failure/);
    assert.match(result.stderr, /the assertion that failed/);
    assert.match(result.stderr, /FAILED 1 of 2 files: b-fail\.mjs/);
    assert.match(result.stdout, /slow sibling finished/, 'a file that was already running is allowed to finish and is reported');
    assert.doesNotMatch(result.stdout, /Passed \d+ self-contained/, 'no false green');
  }

  // 2b. One byte past the capture limit keeps both ends of stdout and of stderr, and names both omissions.
  {
    const body = `process.stdout.write('S'.repeat(${HEAD_LIMIT}) + 'M' + 'T'.repeat(${TAIL_LIMIT}));
process.stderr.write('U'.repeat(${HEAD_LIMIT}) + 'N' + 'V'.repeat(${TAIL_LIMIT}));
process.exitCode = 1;`;
    const result = await run(['--dir', suite({'a-boundary.mjs': body}), '--jobs', '1']);
    assert.equal(result.code, 1);
    for (const marker of ['S', 'T', 'U', 'V']) assert.ok(result.stderr.includes(marker.repeat(32)), marker + ' end is shown');
    assert.deepEqual([...result.stderr.matchAll(/\.\.\. \[(\d+) characters omitted\] \.\.\./g)].map(match => match[1]), ['1', '1']);
    assert.match(result.stderr, /\(2 characters from the middle of the output of a-boundary\.mjs were omitted; the beginning and the end are shown\)/);
    assert.ok(result.stderr.length < 9 * 1024 * 1024, 'the report itself stays bounded');
  }
  await nonFunctional('run-tests-runner-noisy-capture', async () => {
    const noisy = (stream, marker) => `{ const line = 'x'.repeat(99) + '\\n'; let out = '${marker}-first\\n';
for (let i = 0; i < 70000; i++) out += line; // about 7 MB, well over the capture limit
process.${stream}.write(out + '${marker}-LAST-LINE\\n'); }`;
    const dir = suite({'a-noisy.mjs': noisy('stdout', 'OUT') + '\n' + noisy('stderr', 'ERR') + '\nprocess.exitCode = 1; // not process.exit(): that would cut the output still in the pipe'});
    const result = await run(['--dir', dir, '--jobs', '2']);
    assert.equal(result.code, 1);
    for (const marker of ['OUT-first', 'OUT-LAST-LINE', 'ERR-first', 'ERR-LAST-LINE']) assert.ok(result.stderr.includes(marker), marker + ' is shown');
    assert.match(result.stderr, /characters omitted\] \.\.\./, 'the cut is marked inside the stream');
    assert.match(result.stderr, /characters from the middle of the output of a-noisy\.mjs were omitted; the beginning and the end are shown/);
    assert.ok(result.stderr.length < 9 * 1024 * 1024, 'the 7 MB report itself stays bounded');
  });

  // 3. After the first failure no new file is started and the skipped ones are counted.
  {
    const dir = suite({
      'a-fail.mjs': 'process.exit(1);',
      'b.mjs': "console.log('must not run');",
      'c.mjs': "console.log('must not run');",
    });
    const result = await run(['--dir', dir, '--serial']);
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stdout, /must not run/);
    assert.match(result.stderr, /2 not started after the first failure/);
  }

  // 3b. --continue-on-failure still fails the run and still starts the later files (nightly groups).
  {
    const dir = suite({
      'a-fail.mjs': 'process.exit(1);',
      'b.mjs': "console.log('ran after failure');",
    });
    const result = await run(['--dir', dir, '--serial', '--continue-on-failure']);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /ran after failure/);
    assert.doesNotMatch(result.stderr, /not started after the first failure/);
  }

  // 3c. A failure and a per-file timeout are both in the report; with --continue-on-failure the later file still runs and notStarted is empty.
  {
    const report = path.join(root, 'report-continue.json');
    const dir = suite({
      'a-fail.mjs': 'process.exit(2);',
      'b-hang.mjs': 'setInterval(() => {}, 1000);',
      'c-ok.mjs': "console.log('ran after timeout');",
    });
    const result = await run(['--dir', dir, '--serial', '--continue-on-failure', '--timeout-ms', '400'], {IPTV_TEST_REPORT: report});
    assert.equal(result.code, 1);
    assert.match(result.stdout, /ran after timeout/);
    const written = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.deepEqual(written.failed, ['a-fail.mjs', 'b-hang.mjs']);
    assert.deepEqual(written.notStarted, []);
    assert.equal(written.files.find(item => item.file === 'b-hang.mjs').ok, false);
  }

  // 4. A file killed by a signal is a failure that names the signal.
  {
    const dir = suite({'a-signal.mjs': "process.kill(process.pid, 'SIGKILL'); await new Promise(r => setTimeout(r, 5000));"});
    const result = await run(['--dir', dir, '--jobs', '2']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /FAIL a-signal\.mjs \([\d.]+s\): killed by signal SIGKILL/);
  }

  // 5. A hung file times out, is reported, and nothing it spawned is left running.
  {
    const pidFile = path.join(root, 'orphan.pid');
    const dir = suite({
      'a-hang.mjs': `import {spawn} from 'node:child_process'; import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);`,
    });
    const result = await run(['--dir', dir, '--jobs', '2', '--timeout-ms', '800']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /FAIL a-hang\.mjs \([\d.]+s\): timed out after 800ms/);
    const pid = await startedPid(pidFile, 'the hung file recorded its grandchild');
    await sleep(300);
    assert.equal(alive(pid), false, 'the grandchild of a timed-out file is not left running');
  }

  // 6. Concurrency is bounded by --jobs and really used.
  {
    const log = path.join(root, 'concurrency');
    fs.mkdirSync(log);
    const body = `import fs from 'node:fs'; import path from 'node:path';
const dir = ${JSON.stringify(log)}, me = path.join(dir, String(process.pid));
fs.writeFileSync(me, '');
const now = fs.readdirSync(dir).length;
fs.appendFileSync(path.join(dir, 'max.log'), now + '\\n');
await new Promise(r => setTimeout(r, 400));
fs.unlinkSync(me);`;
    const check = async (count, label) => {
      const files = Object.fromEntries(Array.from({length: count}, (_, i) => [`f${i}.mjs`, body]));
      for (const jobs of [1, 3]) {
        fs.rmSync(path.join(log, 'max.log'), {force: true});
        const result = await run(['--dir', suite(files), '--jobs', String(jobs)]);
        assert.equal(result.code, 0, result.stderr);
        const seen = fs.readFileSync(path.join(log, 'max.log'), 'utf8').trim().split('\n').map(Number);
        const concurrent = Math.max(...seen.map(item => item - 1));
        assert.ok(concurrent <= jobs, `jobs ${jobs}: at most ${jobs} at once, saw ${concurrent}`);
        if (jobs > 1) assert.ok(concurrent >= 2, `jobs ${jobs}: files really run in parallel, saw ${concurrent}`);
        assert.match(result.stdout, new RegExp('Passed ' + count + ' self-contained test files\\.'));
      }
      assert.equal(label, count + ' files');
    };
    await check(4, '4 files');
    await nonFunctional('run-tests-runner-wide-concurrency', async () => {
      await check(8, '8 files');
    });
  }

  // 7. Serial-only files run alone, after the parallel phase.
  {
    const log = path.join(root, 'serial.log');
    const stamp = tag => `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(log)}, '${tag} start ' + Date.now() + '\\n'); await new Promise(r => setTimeout(r, 300)); fs.appendFileSync(${JSON.stringify(log)}, '${tag} end ' + Date.now() + '\\n');`;
    const dir = suite({'a-par.mjs': stamp('par1'), 'b-par.mjs': stamp('par2'), 'c-serial.mjs': stamp('serial'), 'd-par.mjs': stamp('par3')});
    const result = await run(['--dir', dir, '--jobs', '4', '--serial-only', 'c-serial.mjs']);
    assert.equal(result.code, 0, result.stderr);
    const events = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => {const [tag, kind, at] = line.split(' '); return {tag, kind, at: Number(at)};});
    const serial = {start: events.find(e => e.tag === 'serial' && e.kind === 'start').at, end: events.find(e => e.tag === 'serial' && e.kind === 'end').at};
    for (const e of events.filter(e => e.tag !== 'serial' && e.kind === 'end')) assert.ok(e.at <= serial.start, 'the serial-only file starts after every parallel file has finished');
    assert.match(result.stdout, /1 serial-only/);
  }

  // 8. --serial runs in plain name order, one at a time.
  {
    const log = path.join(root, 'order.log');
    const note = tag => `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(log)}, '${tag}\\n');`;
    const dir = suite({'c.mjs': note('c'), 'a.mjs': note('a'), 'b.mjs': note('b')});
    const result = await run(['--dir', dir, '--serial']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(fs.readFileSync(log, 'utf8'), 'a\nb\nc\n');
    assert.match(result.stdout, /serial/);
  }

  // 9. Bad options are refused before anything runs.
  {
    const dir = suite({'a.mjs': "console.log('x');"});
    for (const args of [['--jobs', '0'], ['--jobs', 'two'], ['--timeout-ms', '-5']]) {
      const result = await run(['--dir', dir, ...args]);
      assert.equal(result.code, 2, args.join(' '));
      assert.doesNotMatch(result.stdout, /ok   a\.mjs/);
    }
  }

  // 10. The default concurrency is bounded and at least one.
  {
    const dir = suite({'a.mjs': "console.log('x');"});
    const result = await run(['--dir', dir]);
    assert.match(result.stdout, /up to [1-6] at a time|serial/);
  }

  // 11. A GitHub step summary is written when the variable is set.
  {
    const summary = path.join(root, 'summary.md');
    const dir = suite({'a.mjs': "console.log('x');"});
    const result = await run(['--dir', dir, '--jobs', '2'], {GITHUB_STEP_SUMMARY: summary});
    assert.equal(result.code, 0, result.stderr);
    assert.match(fs.readFileSync(summary, 'utf8'), /### Test runner[\s\S]*1 of 1 files run, jobs 2[\s\S]*\| a\.mjs \|/);
  }

  // 12. AIR-418 shards: every file is in exactly one shard, for any count; the shards of the real suite are disjoint, cover it and split the slow files; a
  // shard runs only its files, the serial-only ones included; a malformed shard is refused before anything runs.
  {
    const names = Array.from({length: 11}, (_, index) => 'f' + String(index).padStart(2, '0') + '.mjs');
    const dir = suite(Object.fromEntries(names.map(name => [name, "console.log('x');"])));
    for (const count of [1, 2, 3, 5, 11, 12]) {
      const seen = [];
      for (let index = 1; index <= count; index++) {
        const plan = planTests({directory: dir, serialOnly: new Set(['f03.mjs']), shard: {index, count}});
        assert.equal(plan.total, plan.parallel.length + plan.serial.length);
        assert.equal(plan.suite, names.length);
        seen.push(...plan.parallel, ...plan.serial);
      }
      assert.deepEqual(seen.sort(), names, `shards of ${count}: every file exactly once`);
    }
    // Two serial-only files never share a shard, whatever else is dealt before them (the 12 Nov 2026 failure: a new mutation file's weight made the greedy deal put both on one shard).
    {
      const trap = suite(Object.fromEntries(['m1-mutation.mjs', 'm2-mutation.mjs', 's1.mjs', 's2.mjs'].map(name => [name, "console.log('x');"])));
      const weights = {'m1-mutation.mjs': 100, 'm2-mutation.mjs': 10, 's1.mjs': 50, 's2.mjs': 49};
      const holders = [1, 2].map(index => planTests({directory: trap, serialOnly: new Set(['s1.mjs', 's2.mjs']), weights, shard: {index, count: 2}}).serial);
      assert.ok(holders.every(list => list.length === 1), `each shard of 2 carries exactly one serial-only file: ${JSON.stringify(holders)}`);
    }
    {
      // The explicit isolation option isolates the non-functional measurement files: every non-mutation file of the nightly suite runs alone after the parallel phase,
      // the mutant-kill files (split parts included) stay parallel, the default serial-only files stay serial, and the plan without the option is unchanged.
      const plain = planTests({directory: 'tests', suite: 'non-functional'});
      const isolated = planTests({directory: 'tests', suite: 'non-functional', isolateMeasurements: true});
      const kill = file => /-mutation(-[a-z0-9]+)?\.mjs$/.test(file);
      assert.equal(isolated.total, plain.total, 'isolation moves files, it does not drop any');
      assert.ok(isolated.parallel.length > 0 && isolated.parallel.every(kill), `only mutant-kill files stay parallel: ${isolated.parallel.filter(file => !kill(file))}`);
      assert.ok(isolated.serial.length > 0 && isolated.serial.every(file => !kill(file)), 'every measurement file runs alone');
      for (const file of ['film-person-reader.mjs', 'discovery-chunk-budget.mjs']) assert.ok(isolated.serial.includes(file), `${file} runs alone in the hook`);
      assert.ok(isolated.parallel.includes('canonical-producer-driver-mutation-b.mjs'), 'a split mutation part stays parallel');
      assert.deepEqual(planTests({directory: 'tests', suite: 'core', isolateMeasurements: true}), planTests({directory: 'tests', suite: 'core'}), 'the core plan ignores the option');
      assert.ok(!plain.serial.includes('film-person-reader.mjs'), 'without the option a measurement file stays in the parallel phase');
    }
    const whole = planTests({directory: 'tests', suite: 'all'});
    const weightOf = file => WEIGHTS[file] ?? DEFAULT_WEIGHT;
    const isMutation = file => /-mutation\.mjs$/.test(file);
    const lightest = Math.min(...Object.values(WEIGHTS));
    const serialFiles = ['local-dev-smoke.mjs', 'sqlite-session-semantics.mjs'];
    const inCohort = file => !serialFiles.includes(file) && (isMutation(file) || weightOf(file) >= HEAVY_MIN_WEIGHT);
    const pressureOf = file => weightOf(file) * (isMutation(file) ? HEAVY_MUTATION_PRESSURE : 1);
    const heaviestMutation = Object.entries(WEIGHTS).filter(entry => isMutation(entry[0])).sort((a, b) => b[1] - a[1]).slice(0, 2).map(entry => entry[0]);
    // The contract holds for the two shards the suite used first and for three. CI runs only the core suite, over four shards; that plan is checked below.
    for (const count of [2, 3]) {
      const parts = Array.from({length: count}, (_, index) => planTests({directory: 'tests', suite: 'all', shard: {index: index + 1, count}}));
      const filesOf = part => [...part.parallel, ...part.serial];
      assert.deepEqual(parts.flatMap(filesOf).sort(), [...whole.parallel, ...whole.serial].sort(), `the ${count} shards of the real suite are the whole suite, once`);
      // AIR-374: the shards are balanced by WEIGHTS (greedy, heaviest first), not by file count: their weights differ by less than the lightest listed file, and the two heaviest files are apart
      const load = parts.map(part => filesOf(part).reduce((sum, file) => sum + weightOf(file), 0));
      // Shard 1 also runs the documentation governance check and the build outside `Run tests`, so it is dealt FIRST_SHARD_OFFSET less: with the offset added back the shards are equal, and shard 1 really is the lightest by about that much.
      const offsetLoad = load.map((value, index) => index === 0 ? value + FIRST_SHARD_OFFSET : value);
      assert.ok(Math.max(...offsetLoad) - Math.min(...offsetLoad) <= lightest, `${count} shards carry the same weight, shard 1 less by the offset: ${load.join(' vs ')} (offset ${FIRST_SHARD_OFFSET})`);
      assert.ok(Math.min(...load.slice(1)) - load[0] >= FIRST_SHARD_OFFSET - lightest, `shard 1 carries less weight than every other shard of ${count}: ${load.join(' vs ')}`);
      assert.ok(Math.max(...parts.map(part => part.total)) - Math.min(...parts.map(part => part.total)) <= 30, `no shard of ${count} is nearly empty`);
      // The serial-only files run after the parallel phase and add their whole duration to a shard's wall time, so their weight is their solo time (times the six files that share a wall second), not their contended time: the shard that carries one is not also dealt a full parallel share.
      const serialOwners = ['local-dev-smoke.mjs', 'sqlite-session-semantics.mjs'].map(file => {
        assert.ok(weightOf(file) >= 30, `${file} is weighted for the serial tail it adds`);
        return parts.findIndex(part => part.serial.includes(file));
      });
      assert.ok(serialOwners.every(owner => owner >= 0), `every serial-only file is in a shard of ${count}`);
      assert.notEqual(serialOwners[0], serialOwners[1], `the two serial-only files are in different shards of ${count}`);
      // AIR-374 contention cohort: the mutation files (CPU-bound, child processes) and every other file of HEAVY_MIN_WEIGHT or more starve each other when they share a shard (12 Nov 2026: 205 s against 103 s, then 177 s and 187 s of `Run tests` for balanced plans that kept a count of only the nine heaviest apart). They are dealt before the rest by pressure (weight, times HEAVY_MUTATION_PRESSURE for a mutation file), shard 1 starting FIRST_SHARD_HEAVY_CREDIT ahead.
      const cohortOf = part => filesOf(part).filter(inCohort);
      const cohortCount = parts.map(part => cohortOf(part).length);
      assert.ok(Math.max(...cohortCount) - Math.min(...cohortCount) <= 1, `the contention cohort is spread by count over ${count} shards: ${cohortCount.join(' vs ')}`);
      const pressure = parts.map(part => cohortOf(part).reduce((sum, file) => sum + pressureOf(file), 0));
      const credited = pressure.map((value, index) => index === 0 ? value - FIRST_SHARD_HEAVY_CREDIT : value);
      const meanPressure = pressure.reduce((a, b) => a + b, 0) / count;
      assert.ok(Math.max(...credited) - Math.min(...credited) <= 0.05 * meanPressure, `the cohort pressure is spread evenly over ${count} shards once shard 1's credit is counted: ${pressure.join(' vs ')} (credit ${FIRST_SHARD_HEAVY_CREDIT})`);
      assert.equal(pressure.indexOf(Math.max(...pressure)), 0, `shard 1 carries the largest cohort pressure of ${count}, it has the most headroom: ${pressure.join(' vs ')}`);
      const mutationWeight = parts.map(part => filesOf(part).filter(isMutation).reduce((sum, file) => sum + weightOf(file), 0));
      assert.ok(Math.max(...mutationWeight) <= 1.15 * (mutationWeight.reduce((a, b) => a + b, 0) / count), `no shard of ${count} collects the mutation files: ${mutationWeight.join(' vs ')}`);
      assert.notEqual(parts.findIndex(part => part.parallel.includes(heaviestMutation[0])), parts.findIndex(part => part.parallel.includes(heaviestMutation[1])), `the two heaviest mutation files are in different shards of ${count}`);
      assert.deepEqual(planTests({directory: 'tests', suite: 'all', shard: {index: count, count}}), parts[count - 1], 'the split does not depend on who asks');
    }
    assert.deepEqual(whole.parallel.slice(0, 3), Object.entries(WEIGHTS).sort((a, b) => b[1] - a[1]).slice(0, 3).map(entry => entry[0]), 'the whole plan starts with the heaviest files');
    // AIR-494: the required jobs plan `--suite core` with CORE_WEIGHTS and CORE_FIRST_SHARD_HEAVY_CREDIT. The nightly map above is unchanged. Every core file still runs once; the two serial-only files stay apart; shard 1 stays lighter by FIRST_SHARD_OFFSET.
    {
      const coreWhole = planTests({directory: 'tests', suite: 'core'});
      const coreWeight = file => CORE_WEIGHTS[file] ?? DEFAULT_WEIGHT;
      const coreLightest = Math.min(...Object.values(CORE_WEIGHTS));
      // CI runs four shards; three stays covered because the plan must hold for a neighbouring count too.
      for (const count of [3, 4]) {
        const coreParts = Array.from({length: count}, (_, index) => planTests({directory: 'tests', suite: 'core', shard: {index: index + 1, count}}));
        const coreFiles = part => [...part.parallel, ...part.serial];
        assert.deepEqual(coreParts.flatMap(coreFiles).sort(), [...coreWhole.parallel, ...coreWhole.serial].sort(), `the ${count} core shards are the core suite, once`);
        const coreLoad = coreParts.map(part => coreFiles(part).reduce((sum, file) => sum + coreWeight(file), 0));
        const coreOffsetLoad = coreLoad.map((value, index) => index === 0 ? value + FIRST_SHARD_OFFSET : value);
        assert.ok(Math.max(...coreOffsetLoad) - Math.min(...coreOffsetLoad) <= coreLightest, `${count} core shards carry the same weight, shard 1 less by the offset: ${coreLoad.join(' vs ')} (offset ${FIRST_SHARD_OFFSET})`);
        assert.ok(Math.min(...coreLoad.slice(1)) - coreLoad[0] >= FIRST_SHARD_OFFSET - coreLightest, `core shard 1 of ${count} carries less weight than the others: ${coreLoad.join(' vs ')}`);
        const coreSerial = ['local-dev-smoke.mjs', 'sqlite-session-semantics.mjs'].map(file => coreParts.findIndex(part => part.serial.includes(file)));
        assert.ok(coreSerial.every(owner => owner >= 0), 'every serial-only file is in a core shard');
        assert.notEqual(coreSerial[0], coreSerial[1], 'the two serial-only files are in different core shards');
        assert.ok(coreParts.every(part => !coreFiles(part).some(file => /-mutation\.mjs$/.test(file))), 'core shards contain no mutant-kill files');
        const coreCohort = part => coreFiles(part).filter(file => !serialFiles.includes(file) && coreWeight(file) >= HEAVY_MIN_WEIGHT);
        const corePressure = coreParts.map(part => coreCohort(part).reduce((sum, file) => sum + coreWeight(file), 0));
        const coreCredited = corePressure.map((value, index) => index === 0 ? value - CORE_FIRST_SHARD_HEAVY_CREDIT : value);
        // AIR-521: deleting the canary suites (the 22-unit epg-diagnostic-run was a heavy-cohort file) left 11 heavy files, so the greedy deal is discrete-limited to 124/113/97 (about 15%); 0.08 was reachable only with that file. Scheduling heuristic only: real shard time is gated by CI.
        const coreMeanPressure = corePressure.reduce((a, b) => a + b, 0) / count;
        assert.ok(Math.max(...coreCredited) - Math.min(...coreCredited) <= 0.16 * coreMeanPressure, `core heavy-file pressure is spread once shard 1's core credit is counted: ${corePressure.join(' vs ')} (credit ${CORE_FIRST_SHARD_HEAVY_CREDIT})`);
        assert.deepEqual(planTests({directory: 'tests', suite: 'core', shard: {index: 2, count}}), coreParts[1], 'the core split does not depend on who asks');
      }
      const nightly = planTests({directory: 'tests', suite: 'non-functional', shard: {index: 1, count: 3}});
      const nightlyOld = planTests({directory: 'tests', suite: 'non-functional', shard: {index: 1, count: 3}, weights: WEIGHTS, heavyCredit: FIRST_SHARD_HEAVY_CREDIT});
      assert.deepEqual(nightly, nightlyOld, 'the non-functional shard plan still uses WEIGHTS and FIRST_SHARD_HEAVY_CREDIT');
    }
    assert.deepEqual(parseShard('2/3'), {index: 2, count: 3});
    assert.equal(parseShard(undefined), null);
    assert.equal(parseShard(''), null);
    for (const bad of ['0/2', '3/2', '1', '1/0', 'a/b', '1/2/3', '-1/2', '1.5/2']) assert.equal(parseShard(bad), undefined, bad);
    const first = await run(['--dir', dir, '--jobs', '2', '--shard', '1/2', '--serial-only', 'f03.mjs']);
    const second = await run(['--dir', dir, '--jobs', '2', '--serial-only', 'f03.mjs'], {TEST_SHARD: '2/2'});
    assert.equal(first.code, 0, first.stderr);
    assert.equal(second.code, 0, second.stderr);
    const ran = out => [...out.matchAll(/^ok   (\S+)/gm)].map(match => match[1]);
    assert.deepEqual([...ran(first.stdout), ...ran(second.stdout)].sort(), names, 'the two runs together ran every file once');
    assert.match(first.stdout, /shard 1\/2 of 11 files/);
    assert.match(second.stdout, /Passed \d+ self-contained test files \(shard 2\/2 of 11 files\)/);
    for (const bad of ['3/2', 'x']) {
      const result = await run(['--dir', dir, '--shard', bad]);
      assert.equal(result.code, 2, bad);
      assert.doesNotMatch(result.stdout, /ok   f/);
    }
  }

// AIR-583. Each run owns one temporary root (iptv-run-*) inside the OS temp directory, hands it to its files as TMPDIR/TMP/TEMP and deletes exactly it as the
// last step: after a pass, a failure, a timeout, a handled SIGTERM and an early failure of `--suite all`, keeping exit code and output. Foreign directories and
// files, a symlink that points outside, other concurrent runs and an IPTV_TEST_KEEP_TMP root are never removed. All of it runs the real runner on synthetic files.
{
  const base = path.join(root, 'temp-base');
  fs.mkdirSync(base);
  const foreignDir = path.join(base, 'iptv-foreign-dir');
  const foreignFile = path.join(base, 'old-file.tmp');
  fs.mkdirSync(foreignDir);
  fs.writeFileSync(path.join(foreignDir, 'keep.txt'), 'foreign');
  fs.writeFileSync(foreignFile, 'old');
  const outside = path.join(root, 'outside-target');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'precious.txt'), 'precious');
  const left = () => fs.readdirSync(base).filter(name => name.startsWith('iptv-run-'));
  const foreignIntact = () => {
    assert.equal(fs.readFileSync(path.join(foreignDir, 'keep.txt'), 'utf8'), 'foreign', 'a foreign directory beside the run root is untouched');
    assert.equal(fs.readFileSync(foreignFile, 'utf8'), 'old', 'a pre-existing temp file is untouched');
    assert.equal(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8'), 'precious', 'a symlink target outside the root is untouched');
  };
  const env = {TMPDIR: base, OUTSIDE: outside};
  // writes into os.tmpdir(), through a nested directory, a sqlite-like file and a symlink out of the root
  const writer = (after) => `
    import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import {spawnSync} from 'node:child_process';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-fixture-'));
    fs.mkdirSync(path.join(dir, 'nested'));
    fs.writeFileSync(path.join(dir, 'nested', 'db.sqlite'), 'x'.repeat(1000));
    fs.symlinkSync(process.env.OUTSIDE, path.join(dir, 'escape'));
    spawnSync(process.execPath, ['-e', "require('fs').writeFileSync(require('path').join(require('os').tmpdir(), 'from-child.tmp'), 'c')"]);
    console.log('TMP=' + os.tmpdir() + ' ROOT=' + process.env.IPTV_TEST_RUN_ROOT);
    ${after}`;
  const rootOf = out => /ROOT=(\S+)/.exec(out)[1];

  // pass: the child sees the root through TMPDIR, TMP and TEMP, and it is gone afterwards
  let result = await run(['--dir', suite({'p.mjs': writer('')}), '--jobs', '1'], env);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /TMP=\S+\/iptv-run-\w+ ROOT=\S+\/iptv-run-\w+/);
  assert.equal(path.dirname(rootOf(result.stdout)), fs.realpathSync(base), 'the root is created inside the OS temp directory');
  assert.match(result.stdout, /Temporary root removed: [1-9]\d* files, [1-9]\d* bytes\./);
  assert.deepEqual(left(), [], 'nothing of a passing run is left');
  foreignIntact();
  for (const variable of ['TMP', 'TEMP']) {
    const echo = suite({'e.mjs': `console.log('V=' + (process.env.${variable} === process.env.TMPDIR && process.env.TMPDIR === process.env.IPTV_TEST_RUN_ROOT));`});
    result = await run(['--dir', echo], env);
    assert.match(result.stdout, /V=true/, variable);
  }

  // failure: exit code, FAIL line and the child's stderr are kept, the root is removed
  result = await run(['--dir', suite({'f.mjs': writer("console.error('boom-detail'); process.exit(3);")})], env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /FAIL f\.mjs .*exit code 3/);
  assert.match(result.stderr, /boom-detail/);
  assert.match(result.stdout, /Temporary root removed/);
  assert.deepEqual(left(), [], 'nothing of a failing run is left');
  foreignIntact();

  // per-file timeout: the hanging file is killed, the failure is named, the root is removed
  result = await run(['--dir', suite({'t.mjs': writer('setInterval(() => {}, 1000);')}), '--timeout-ms', '1500'], env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /FAIL t\.mjs .*timed out after 1500ms/);
  assert.deepEqual(left(), [], 'nothing of a timed-out run is left');
  foreignIntact();

  // handled SIGTERM: exit 143, the running file is stopped, the root is removed
  {
    const marker = path.join(root, 'sigterm-started');
    const dir = suite({'h.mjs': writer("fs.writeFileSync(process.env.MARKER, String(process.pid)); setInterval(() => {}, 1000);")});
    const child = spawn(process.execPath, [runner, '--dir', dir], {stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env, ...env, MARKER: marker}});
    let stderr = '';
    child.stderr.on('data', chunk => {stderr += chunk;});
    const closed = new Promise(resolve => child.on('close', (code, signal) => resolve({code, signal})));
    const filePid = await startedPid(marker, 'the file started');
    child.kill('SIGTERM');
    const end = await closed;
    assert.equal(end.code, 143, stderr);
    assert.match(stderr, /Interrupted by SIGTERM/);
    for (let i = 0; i < 50 && alive(filePid); i++) await sleep(100);
    assert.equal(alive(filePid), false, 'the running file was stopped');
    assert.deepEqual(left(), [], 'nothing of an interrupted run is left');
    foreignIntact();
  }

  // a signal sent to the --suite all wrapper reaches the running stage: files stopped, root removed, 130/143 kept, no second stage
  for (const [signal, expected] of [['SIGTERM', 143], ['SIGINT', 130]]) {
    const marker = path.join(root, 'all-' + signal);
    const dir = suite({'h.mjs': writer("fs.writeFileSync(process.env.MARKER, String(process.pid)); setInterval(() => {}, 1000);")});
    const child = spawn(process.execPath, [runner, '--dir', dir, '--suite', 'all'], {stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env, ...env, MARKER: marker}});
    let stderr = '';
    child.stderr.on('data', chunk => {stderr += chunk;});
    const closed = new Promise(resolve => child.on('close', (code, sig) => resolve({code, sig})));
    const filePid = await startedPid(marker, signal + ': the file started');
    child.kill(signal);
    const end = await closed;
    assert.equal(end.code, expected, `${signal}: ${stderr}`);
    for (let i = 0; i < 50 && alive(filePid); i++) await sleep(100);
    assert.equal(alive(filePid), false, signal + ': the running file of the active stage was stopped');
    assert.deepEqual(left(), [], signal + ': nothing of an interrupted --suite all is left');
    foreignIntact();
  }

  // a file that ignores SIGTERM: the runner waits the grace period, kills its group and only then removes the root
  {
    const marker = path.join(root, 'stubborn-started');
    const dir = suite({'x.mjs': writer("process.on('SIGTERM', () => {}); fs.writeFileSync(process.env.MARKER, String(process.pid)); setInterval(() => {}, 1000);")});
    const child = spawn(process.execPath, [runner, '--dir', dir], {stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env, ...env, MARKER: marker}});
    let stderr = '';
    child.stderr.on('data', chunk => {stderr += chunk;});
    const closed = new Promise(resolve => child.on('close', (code, sig) => resolve({code, sig})));
    const filePid = await startedPid(marker, 'the stubborn file started');
    child.kill('SIGTERM');
    await sleep(500);
    assert.ok(alive(filePid), 'the stubborn file survives SIGTERM');
    assert.equal(left().length, 1, 'the root is not removed while its writer is alive');
    const end = await closed;
    assert.equal(end.code, 143, stderr);
    assert.equal(alive(filePid), false, 'the stubborn file was killed');
    assert.deepEqual(left(), [], 'the root is removed after the forced kill');
    foreignIntact();
  }

  // --suite all: an early failure of the core stage still removes its root, and a passing run removes both stages' roots
  result = await run(['--dir', suite({'a.mjs': writer('process.exit(1);')}), '--suite', 'all'], env);
  assert.equal(result.code, 1);
  assert.deepEqual(left(), [], 'nothing of a failing --suite all is left');
  result = await run(['--dir', suite({'a.mjs': writer('')}), '--suite', 'all'], env);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(left(), [], 'nothing of a passing --suite all is left');

  // two independent runs at the same time never share or delete each other's root
  {
    const keeper = `import fs from 'node:fs'; import path from 'node:path'; const file = path.join(process.env.TMPDIR, 'mine-' + process.pid); fs.writeFileSync(file, 'x');
      await new Promise(resolve => setTimeout(resolve, 1500)); if (!fs.existsSync(file)) {console.error('my file was removed by another run'); process.exit(1);} console.log('ROOT=' + process.env.IPTV_TEST_RUN_ROOT);`;
    const [one, two] = await Promise.all([run(['--dir', suite({'k.mjs': keeper})], env), run(['--dir', suite({'k.mjs': keeper})], env)]);
    assert.equal(one.code, 0, one.stderr);
    assert.equal(two.code, 0, two.stderr);
    assert.notEqual(rootOf(one.stdout), rootOf(two.stdout), 'each run has its own root');
    assert.deepEqual(left(), [], 'nothing of two concurrent runs is left');
    foreignIntact();
  }

  // --serial and a shard take the same path
  result = await run(['--dir', suite({'s1.mjs': writer(''), 's2.mjs': writer('')}), '--serial'], env);
  assert.equal(result.code, 0, result.stderr);
  result = await run(['--dir', suite({'s1.mjs': writer(''), 's2.mjs': writer('')}), '--shard', '1/2'], env);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(left(), [], 'nothing of a serial or sharded run is left');

  // IPTV_TEST_REPORT records the cleanup, the step summary shows it
  {
    const report = path.join(root, 'report.json'), summary = path.join(root, 'summary.md');
    result = await run(['--dir', suite({'r.mjs': writer('')})], {...env, IPTV_TEST_REPORT: report, GITHUB_STEP_SUMMARY: summary});
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.equal(parsed.cleanup.removed, true);
    assert.ok(parsed.cleanup.files >= 3 && parsed.cleanup.bytes >= 1000);
    assert.match(fs.readFileSync(summary, 'utf8'), /Temporary root removed/);
  }

  // opt-in retention: the root stays (and is reported), the operator removes it
  result = await run(['--dir', suite({'k.mjs': writer('')})], {...env, IPTV_TEST_KEEP_TMP: '1'});
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Temporary root kept \(IPTV_TEST_KEEP_TMP=1\)/);
  assert.equal(left().length, 1, 'the retained root is there');
  fs.rmSync(path.join(base, left()[0]), {recursive: true, force: true});
  foreignIntact();

  // the helpers directly: a root that is a symlink, or outside its parent, or not named iptv-run-*, is refused and nothing is deleted
  {
    const {createRunRoot, removeRunRoot, measureTree} = await import('../scripts/run-tests.mjs');
    const made = createRunRoot(base);
    assert.equal(made.parent, fs.realpathSync(base));
    fs.writeFileSync(path.join(made.root, 'a'), 'abc');
    fs.symlinkSync(outside, path.join(made.root, 'link'));
    assert.deepEqual(measureTree(made.root), {files: 2, bytes: 3 + fs.lstatSync(path.join(made.root, 'link')).size}, 'a symlink is one entry and is not followed');
    assert.equal(removeRunRoot({parent: made.parent, root: foreignDir}).removed, false, 'a directory that is not a run root is refused');
    assert.equal(removeRunRoot({parent: made.parent, root: path.join(base, '..', 'outside-target')}).removed, false, 'a directory outside the parent is refused');
    const linkRoot = path.join(base, 'iptv-run-link');
    fs.symlinkSync(outside, linkRoot);
    assert.equal(removeRunRoot({parent: made.parent, root: linkRoot}).removed, false, 'a run root that became a symlink is refused');
    assert.ok(fs.existsSync(path.join(outside, 'precious.txt')), 'the symlink target survived');
    fs.unlinkSync(linkRoot);
    const done = removeRunRoot(made);
    assert.equal(done.removed, true);
    assert.equal(fs.existsSync(made.root), false);
    assert.equal(removeRunRoot(made).removed, true, 'removing twice is harmless');
    foreignIntact();
  }
}
} finally {
  fs.rmSync(root, {recursive: true, force: true});
}

console.log('Test runner: output kept per file, exit code, signal and timeout named, no new file after a failure, no orphan, bounded concurrency, serial-only files alone, name order with --serial, shards that cover the suite once and bad options refused, and a per-run temporary root removed after pass, failure, timeout, SIGTERM and --suite all without touching foreign files or symlink targets passed');
