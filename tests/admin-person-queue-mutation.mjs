// AIR-982: mutation check of the quality-queue Person card. Each mutant is a copy of ONE file with ONE rule removed; tests/admin-person-page.mjs must FAIL on it. Mutants live OUTSIDE the repository tree and are removed afterwards.
// [file, name, text, replacement]
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const READ = 'src/admin/read.js', CL = 'src/admin/client.js', PV = 'src/admin/person-view.js', PAGE = 'public/admin.js';
const MUTANTS = [
  [READ, 'a canonical-mode queue record keeps the snapshot name review', "&&await CanonicalPersonOwnerPreview.canonicalMode(env))return", "&&false)return"],
  [READ, 'a legacy-mode record is marked canonical', "&&await CanonicalPersonOwnerPreview.canonicalMode(env))return", "&&true)return"],
  [CL, 'the queue view does not open the canonical card', "if(state.kind==='person'&&view.entity?.canonicalPerson){", "if(false){"],
  [PV, 'the card links keep the queue', "state = {...state, queue: ''};\n  if (!detail", "if (!detail"],
  [PAGE, 'a click on a card link keeps the queue', "if (link.closest && link.closest('[data-admin-person-detail]')) state.queue = '';", ""],
];
const missing = MUTANTS.filter(([file, , from]) => fs.readFileSync(file, 'utf8').split(from).length !== 2).map(([file, name]) => name + ' [' + file + ']');
assert.deepEqual(missing, [], 'mutation texts that do not occur exactly once');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'person-queue-mutants-'));
const run = map => spawnSync(process.execPath, ['tests/admin-person-page.mjs'], {env: {...process.env, PERSONPAGE_SOURCE_MAP: JSON.stringify(map)}, encoding: 'utf8'});
try {
  const clean = run({});
  assert.equal(clean.status, 0, 'the unmutated page test passes: ' + clean.stderr.slice(0, 500));
  const survivors = [];
  MUTANTS.forEach(([file, name, from, to], index) => {
    const mutant = path.join(dir, 'mutant' + index + '.js');
    fs.writeFileSync(mutant, fs.readFileSync(file, 'utf8').replace(from, () => to));
    const result = run({[file]: mutant});
    if (result.status === 0) survivors.push(name);
    else assert.match(result.stderr, /AssertionError/, 'broken mutant "' + name + '": ' + result.stderr.slice(0, 500));
  });
  assert.deepEqual(survivors, [], 'mutants that no test kills: ' + survivors.join(', '));
  console.log('admin-person-queue-mutation: ok (' + MUTANTS.length + ' mutants killed)');
} finally { fs.rmSync(dir, {recursive: true, force: true}); }
