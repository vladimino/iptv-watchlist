// AIR-982: mutation check of the guards of the Person search index operator (confirmGo, expect pins, batch fences, parity pass, activation gate). Each mutant is a copy of the operator with ONE rule
// removed; tests/person-search-index-operator.mjs must FAIL on it. The resolve hook (tests/support/mutant-hooks.mjs) makes the mutant the module the test imports.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const X = 'src/person-search-index-operator.js', TEST = 'tests/person-search-index-operator.mjs';
const MUTANTS = [
  ['confirmGo is not required', "if (args.confirmGo !== true) return 'confirm_required';", ""],
  ['requestId is not required', "return 'invalid_request_id';", "return null;"],
  ['expect pins are optional', "return 'expect_pins_required';", "return null;"],
  ['the authority mode is not checked', "if (context.authorityMode !== 'canonical') return 'person_authority_not_canonical';", ""],
  ['the authority generation pin is not compared', "return 'authority_generation_moved';", "return null;"],
  ['the schema version pin is not compared', "return 'schema_version_moved';", "return null;"],
  ['the batch does not assert the generation', "mode='canonical' AND generation=?)\")).bind(args.expectedAuthorityGeneration)", "mode='canonical' AND ?>=0)\")).bind(args.expectedAuthorityGeneration)"],
  ['the batch does not assert the schema version', "WHERE id=1 AND version=?)')).bind(args.expectedSchemaVersion)", "WHERE id=1 AND ?>0)')).bind(args.expectedSchemaVersion)"],
  ['the write batch carries no pin assertions', "await db.batch([...pinStatements(db, args), ...batch", "await db.batch([...batch"],
  ['the S2 unit fence is dropped', "...batch.statementList.map(item =>", "...batch.statementList.filter(item => !/film_person_cas/.test(item.sql)).map(item =>"],
  ['unavailable units are written anyway', "if (page.unavailable) stopped = 'unavailable_units';", "if (false) stopped = 'unavailable_units';"],
  ['an over-reference batch needs no acceptance', "&& args.acceptOverReference !== true", "&& false"],
  ['the cursor advances without a readback', "if (readback.actions.length || readback.unavailable) { stopped = 'readback_differs'; break; }", ""],
  ['dry_run accepts an absent schema', "if (context.schemaState === 'absent') return 'index_schema_absent';", "if (context.schemaState === 'absent') return null;"],
  ['a mode accepts arguments it does not use', "if (foreign.length) return", "if (false) return"],
  ['the cursor leaves the Worker as a plain id', "return id ? btoa(", "return id ? (x => id)("],
  ['a moved pin during the Person walk is ignored', "pass.pinsStable = page.pinsStable && same(page.pins.start, pass.pins);", "pass.pinsStable = true;"],
  ['a moved pin during the stray walk is ignored', "pass.pinsStable = await pinned();", "pass.pinsStable = true;"],
  ['the checkpoint write is unconditional', "onlyIf: etag ? {etagMatches: etag} : {etagDoesNotMatch: '*'}", "onlyIf: {}"],
  ['derived rows removed during a pass are accepted', "pass.pinsStable = await unitCount(db) === pass.units;", "pass.pinsStable = true;"],
  ['the gate assumes a complete Person walk', "reachedEnd: pass.persons.reachedEnd}],", "reachedEnd: true}],"],
  ['the gate assumes a complete stray walk', "reachedEnd: pass.strays.reachedEnd, strays", "reachedEnd: true, strays"],
  ['the gate ignores the differences', "pages: [{...walk, ...pass.persons.counts,", "pages: [{...walk, ...zero(COUNTS),"],
  ['the marker opens on a refused gate', "if (!verdict.ok || !pass.completedAt) return", "if (false) return"],
  ['a pass never expires', "<= PERSON_SEARCH_PASS_MAX_AGE_MS)) return", ">= 0)) return"],
  ['pins moved after the pass are accepted', "if (!same(await readPersonSearchPins(db), pass.pins) || await unitCount(db) !== pass.units) return", "if (false) return"],
  ['the unit count after the pass is not compared', "|| await unitCount(db) !== pass.units) return", ") return"],
  ['the opening batch does not assert the pins', "(SELECT COUNT(*) FROM person)=? AND (SELECT COUNT(*) FROM person_record)=? AND (SELECT COALESCE(SUM(revision),0) FROM canonical_revision WHERE kind='person')=? AND (SELECT COUNT(*) FROM person_search_sort)=?", "?>=0 AND ?>=0 AND ?>=0 AND ?>=0"],
  ['the opening batch does not assert the authority', "      ...pinStatements(db, args),\n      db.prepare", "      db.prepare"],
];
const source = fs.readFileSync(X, 'utf8');
const missing = MUTANTS.filter(([, from]) => source.split(from).length !== 2).map(([name]) => name);
assert.deepEqual(missing, [], 'mutation texts that do not occur exactly once');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'person-search-operator-mutants-'));
const absolute = text => text.replace(/from '\.\/([^']+)'/g, (_, name) => "from '" + pathToFileURL(path.resolve('src', name)).href + "'");
const run = env => new Promise(resolve => {
  const child = spawn(process.execPath, ['--import', './tests/support/mutant-register.mjs', TEST], {env: {...process.env, ...env}, stdio: ['ignore', 'ignore', 'pipe']});
  let err = '';
  child.stderr.on('data', chunk => { err += chunk; });
  child.on('close', code => resolve({code, err}));
});
try {
  const queue = MUTANTS.map(([name, from, to], index) => {
    const mutant = path.join(dir, 'mutant' + index + '.mjs');
    fs.writeFileSync(mutant, absolute(source.replace(from, () => to)));
    return {name, env: {MUTANT_MAP: JSON.stringify({[pathToFileURL(path.resolve(X)).href]: pathToFileURL(mutant).href})}};
  });
  assert.equal((await run({})).code, 0, 'the unmutated test passes');
  const survivors = [];
  await Promise.all(Array.from({length: 4}, async () => {
    while (queue.length) {
      const item = queue.shift();
      const out = await run(item.env);
      if (out.code === 0) survivors.push(item.name);
      else assert.ok(!/SyntaxError|ReferenceError/.test(out.err), 'broken mutant ' + item.name + ': ' + out.err.slice(0, 600));
    }
  }));
  assert.deepEqual(survivors, [], 'mutants that the test does not kill');
  console.log('person-search-index-operator-mutation: ok (' + MUTANTS.length + ' mutants killed)');
} finally { fs.rmSync(dir, {recursive: true, force: true}); }
