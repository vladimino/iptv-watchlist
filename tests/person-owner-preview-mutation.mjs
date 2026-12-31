// AIR-982 S6a: mutation check of the safety-critical rules of src/canonical-person-owner-preview.js, in the pattern of tests/canonical-person-state-mutation.mjs. Each mutant is a copy of the module with ONE rule removed or inverted;
// tests/person-owner-preview.mjs, pointed at the mutant through OWNER_PREVIEW_SOURCE, must FAIL on it. The mutants live OUTSIDE the repository tree (a temporary directory, removed afterwards).
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const FILE = 'src/canonical-person-owner-preview.js';
const source = fs.readFileSync(FILE, 'utf8');
// [name, text, replacement, the sections of the test that must kill it]
const STATE = 'src/canonical-person-state.js';
const MUTANTS = [
  // a mutant of ANOTHER module (5th element): loaded through the resolve hook, the module every importer uses
  ['the holder fence does not require the carrier to still belong to the holder', "=? AND EXISTS (SELECT 1 FROM person_record WHERE record_id=? AND person_id=?)\"),[holder.personId,holder.expectedRevision,id,holder.personId]]", "=?\"),[holder.personId,holder.expectedRevision]]", '11', STATE],
  ['the preview writes (a revision bump)', "const holder = await readHolder(env, input);\n", "const holder = await readHolder(env, input);\n  await database(env).prepare(\"UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id=?\").bind(input.personId).run();\n", '2'],
  ['the digest binds nothing of the input', "return {...body, digest: await digestOf(body)};", "return {...body, digest: await digestOf({contract: OWNER_PREVIEW_CONTRACT})};", '3'],
  ['the confirmation does not compare the digest', "if (preview.digest !== digest) throw failed('person_preview_digest_mismatch');\n  const at", "const at", '3'],
  ['the confirmation accepts any well-formed digest shape check', "if (typeof digest !== 'string' || !DIGEST.test(digest)) throw failed('person_preview_digest_invalid');", "", '3'],
  ['a stale revision is accepted', "if (revision !== input.revision) throw failed('person_owner_decision_stale');", "", '4'],
  ['a name replay is never recognised', "if (byName) replay = await storedNameCommand(env, input, id);", "if (byName) replay = null;", '5'],
  ['a replay under another digest is accepted', "if (replay.previewDigest !== digest) throw failed('person_preview_digest_mismatch');\n    return result({state: 'replayed'", "return result({state: 'replayed'", '5'],
  ['the owner provenance does not name the command', "authority: 'owner', source: 'owner', ownerCommand: id, previewDigest: digest}", "authority: 'owner', source: 'owner', previewDigest: digest}", '5'],
  ['an effective name is written again', "if (input.replaces === undefined && name.value !== null && name.tier === 'owner' && foldName(name.value) === folded) throw failed('person_owner_already_effective');", "", '5'],
  ['a native key row can be rejected', "if (isNativeRow(input.recordId, input.scheme, input.value)) throw failed('person_native_key_fixed');", "", '6'],
  ['a reverse needs no active rejection', "if (rejecting !== (Number(row.conflicting) === 0)) throw failed('person_owner_decision_state');", "", '6'],
  ['the modeled claim ignores native holders', "  if (nativeHolders.length) {\n    const holders = new Set(nativeHolders);", "  if (false) {\n    const holders = new Set(nativeHolders);", '6,7'],
  ['the detach bound is never measured', "const bound = checkUnitBound(read.index ? read.index.statements : null, read.index ? read.index.units : 0);", "const bound = {state: 'inert', units: 0};", '7'],
  ['the unit bound never refuses', "if (measured.statements > limit.statements || measured.bytes > limit.bytes) {", "if (false) {", '8'],
  ['the byte bound never refuses', "measured.statements > limit.statements || measured.bytes > limit.bytes", "measured.statements > limit.statements", '8'],
  ['the name batch does not fence the holder', "person, ...(retract ? {retract} : {}), holder: {personId: input.personId, expectedRevision: input.revision}});", "person});", '11'],
  ['an authority fence is reported as a stale decision', "if (/^film_person_(revision_conflict|precondition)$/.test(String(error?.code || ''))) {", "if (/revision_conflict|precondition|fence/.test(String(error?.code || ''))) {", '11'],
  ['the legacy mode is not refused', "if (schema.mode !== 'canonical') throw failed('person_authority_legacy');", "", '9'],
  ['detach keeps nothing', "|| have.size <= input.recordIds.length) throw failed('person_owner_decision_state');", ") throw failed('person_owner_decision_state');", '9'],
  ['unknown input fields are accepted', "const only = (raw, keys) => { for (const key of Object.keys(raw)) if (!keys.includes(key)) throw invalid(); };", "const only = () => {};", '1,9'],
  ['the command id ignores the revision', "const base = {action: raw.action, personId: raw.personId, revision: raw.revision};", "const base = {action: raw.action, personId: raw.personId, revision: 0};", '1,4'],
];
for (const [name, from, , , file] of MUTANTS) assert.equal((file ? fs.readFileSync(file, 'utf8') : source).split(from).length, 2, 'the mutation text of "' + name + '" must occur exactly once in ' + FILE);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'person-owner-preview-mutants-'));
const absolute = text => text.replace(/from '\.\/([^']+)'/g, (_, name) => "from '" + pathToFileURL(path.resolve('src', name)).href + "'");
const run = env => new Promise(resolve => {
  const child = spawn(process.execPath, ['--import', './tests/support/mutant-register.mjs', 'tests/person-owner-preview.mjs'], {env: {...process.env, ...env}, stdio: ['ignore', 'ignore', 'pipe']});
  let err = '';
  child.stderr.on('data', chunk => { err += chunk; });
  child.on('close', code => { assert.ok(!/SyntaxError|ReferenceError/.test(err), 'broken mutant ' + JSON.stringify(env) + ': ' + err.slice(0, 300)); resolve(code); });
});
try {
  const queue = MUTANTS.map(([name, from, to, sections, file], index) => {
    const mutant = path.join(dir, 'mutant' + index + '.mjs');
    if (file) {
      const text = fs.readFileSync(file, 'utf8').replace(/from '\.\/([^']+)'/g, (_, rel) => "from '" + pathToFileURL(path.resolve(path.dirname(file), rel)).href + "'");
      fs.writeFileSync(mutant, text.replace(from, () => to));
      return {name, env: {MUTANT_MAP: JSON.stringify({[pathToFileURL(path.resolve(file)).href]: pathToFileURL(mutant).href}), OWNER_PREVIEW_ONLY: sections}};
    }
    fs.writeFileSync(mutant, absolute(source.replace(from, () => to)));
    return {name, env: {OWNER_PREVIEW_SOURCE: mutant, OWNER_PREVIEW_ONLY: sections}};
  });
  assert.equal(await run({}), 0, 'the unmutated test passes');
  const survivors = [];
  await Promise.all(Array.from({length: 4}, async () => { while (queue.length) { const item = queue.shift(); if (await run(item.env) === 0) survivors.push(item.name); } }));
  assert.deepEqual(survivors, [], 'mutants that no test kills: ' + survivors.join(', '));
  console.log('person-owner-preview-mutation: ok (' + MUTANTS.length + ' mutants killed)');
} finally { fs.rmSync(dir, {recursive: true, force: true}); }
