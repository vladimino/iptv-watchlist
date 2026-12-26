// AIR-982: mutation check of the guards of the Person search index operator (confirmGo, expect pins, batch fences, parity pass, activation gate). Each mutant is a copy of the operator with ONE rule
// removed; tests/person-search-index-operator.mjs or tests/person-search-index-operator-pass.mjs must FAIL on it. The resolve hook (tests/support/mutant-hooks.mjs) makes the mutant the module the test imports.
// Three entry files run one third each (AIR-983): one file no longer fitted the 300 s file limit. Every part checks all anchors and the unmutated test first.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const X = 'src/person-search-index-operator.js', FIRST = 'tests/person-search-index-operator.mjs', PASS = 'tests/person-search-index-operator-pass.mjs';
// 'pass' as the last value names the file that is expected to kill the mutant, so it runs first. A mutant survives only when BOTH files pass on it, so a wrong or missing hint costs time and hides nothing.
const MUTANTS = [
  ['confirmGo is not required', "if (args.confirmGo !== true) return 'confirm_required';", ""],
  ['requestId is not required', "return 'invalid_request_id';", "return null;"],
  ['expect pins are optional', "return 'expect_pins_required';", "return null;"],
  ['the authority mode is not checked', "if (context.authorityMode !== 'canonical') return 'person_authority_not_canonical';", ""],
  ['the authority generation pin is not compared', "return 'authority_generation_moved';", "return null;"],
  ['the schema version pin is not compared', "return 'schema_version_moved';", "return null;"],
  ['a Film/Person hold does not refuse a write', "return filmRefusal(context);\n}", "return null;\n}", 'pass'],
  ['the batch does not assert the Film/Person gate', "db.prepare(fenced.FENCE).bind(context.filmPersonGeneration),", ""],
  ['the batch does not assert the generation', "mode='canonical' AND generation=?)\")).bind(args.expectedAuthorityGeneration)", "mode='canonical' AND ?>=0)\")).bind(args.expectedAuthorityGeneration)"],
  ['the batch does not assert the schema version', "WHERE id=1 AND version=?)')).bind(args.expectedSchemaVersion)", "WHERE id=1 AND ?>0)')).bind(args.expectedSchemaVersion)"],
  ['the write batch carries no pin assertions', "await db.batch([...pinStatements(db, args, context), ...batch", "await db.batch([...batch"],
  ['the S2 unit fence is dropped', "...batch.statementList.map(item =>", "...batch.statementList.filter(item => !/film_person_cas/.test(item.sql)).map(item =>"],
  ['unavailable units are written anyway', "if (page.unavailable) stopped = 'unavailable_units';", "if (false) stopped = 'unavailable_units';"],
  ['an over-reference batch needs no acceptance', "&& args.acceptOverReference !== true", "&& false"],
  ['the cursor advances without a readback', "if (readback.actions.length || readback.unavailable) { stopped = 'readback_differs'; break; }", ""],
  ['a failure class is not reported', "failure = {failureClass: personSearchFailureClass(error), batchIndex};", "failure = {batchIndex};", 'pass'],
  ['a read fault is not caught', "stopped = 'read_failed';\n    failure", "throw error;\n    failure", 'pass'],
  ['dry_run accepts an absent schema', "if (context.schemaState === 'absent') return 'index_schema_absent';", "if (context.schemaState === 'absent') return null;"],
  ['dry_run claims stable pins', "const stable = await pinsHold(hardPins(context), await readContext(db), migrations);", "const stable = true;", 'pass'],
  ['a page plan reads the global pins', "planPage(db, {after: cursor, limit, withStatements: true})", "planPage(db, {after: cursor, limit, withStatements: true, globalPins: true})", 'pass'],
  ['the Persons are counted on every parity call', "pass.minimumLimit ??=", "pass.minimumLimit =", 'pass'],
  ['a parity call settles without a bound', " || settles >= PARITY_SETTLES_MAX", "", 'pass'],
  ['an unavailable code is passed through', "const safe = /^[a-z0-9_]{1,80}$/.test(code) ? code : 'person_search_unit_unbuildable';", "const safe = code;", 'pass'],
  ['a mode accepts arguments it does not use', "if (foreign.length) return", "if (false) return"],
  ['the cursor leaves the Worker as a plain id', "return id ? btoa(", "return id ? (x => id)("],
  ['a fingerprint ignores the person count', " (SELECT COUNT(*) FROM person WHERE id>=r.lo AND id<r.hi) AS persons,", " 0 AS persons,"],
  ['a fingerprint ignores member record revisions', " (SELECT COALESCE(SUM(v.revision),0) FROM person_record", " 0*(SELECT COALESCE(SUM(v.revision),0) FROM person_record"],
  ['a difference read beside a writer is counted', "if (unsure) { range.p = null; range.c = null; }", "", 'pass'],
  ['a range that lost a Person in the page is verified', "if (page.examined === print[0]) { range.p = print;", "if (true) { range.p = print;"],
  ['a grown range is not cut', "t: ids.length > limit ? ids[limit].id : t,", "t,"],
  ['moved ranges are not walked again', "range.p = null; range.c = null; moved += 1;", "moved += 0;"],
  ['a moved hard pin is still walked', "  await judge(context);\n", "", 'pass'],
  ['a hard pin moved during a call does not end the pass', "if (pass.pinsStable) await judge(await readContext(db));", ""],
  ['the builder version is not a hard pin', "builderVersion: PERSON_SEARCH_BUILDER_VERSION, ", "", 'pass'],
  ['the schema digest is not a hard pin', "return from.schemaDigest === context.schemaPin.digest;", "return true;", 'pass'],
  ['a later migration is not judged', "if (!personSearchSchemaMoveIsUnrelated(", "if (false && !personSearchSchemaMoveIsUnrelated(", 'pass'],
  ['a dropped object does not refuse a checkpoint without digest', "migrations, strict: legacy})) return false;", "migrations, strict: false})) return false;", 'pass'],
  ['a pass with a stored end reason is revived', "if (pass.pinsStable || pass.endReason || ", "if (pass.pinsStable || ", 'pass'],
  ['a defective pass of the current form is revived', "return !pass.strays && !DEFECTS.some(key => totalsOf(pass)[key]);", "return true;", 'pass'],
  ['an unknown schema version ends the pass', "if (!(context.schemaVersion > known)) return false;", "return false;", 'pass'],
  ['an unknown schema version hides a changed definition', "if (from.schemaPinForm === SCHEMA_PIN_FORM && from.schemaDigest !== context.schemaPin.digest) return false;", "", 'pass'],
  ['a portion under an unknown schema version is saved', "if (behind) return ahead();", "", 'pass'],
  ['the self-running pass does not wait for the Worker', "if (body.reason === 'schema_ahead_of_worker') {", "if (false) {", 'pass'],
  ['a digest of the earlier form is not verified', "migrations})).holds;", "migrations})).holds || true;", 'pass'],
  ['a dead pass of the earlier form is revived with nothing left out', ".left > 0;", ".left >= 0;", 'pass'],
  ['an end that no version move explains is revived', "!(context.schemaVersion > from.schemaVersion) || ", "", 'pass'],
  ['a kept pass does not move to the newer pins', "pass.hard = hardPins(current); // The pass", "{} // The pass", 'pass'],
  ['the opening batch does not assert the definitions', "        db.prepare(fenced.assertSql(schema.condition)).bind(...schema.params),\n", "", 'pass'],
  ['the checkpoint write is unconditional', "onlyIf: etag ? {etagMatches: etag} : {etagDoesNotMatch: '*'}", "onlyIf: {}", 'pass'],
  ['strays are not counted', "const strayCount = async db => Number((await one(db, STRAYS_SQL)).n);", "const strayCount = async () => 0;"],
  ['the gate assumes a complete walk', "const complete = !!pass.completedAt && pendingCount(pass) === 0;", "const complete = true;"],
  ['the gate ignores the differences', "pins: {authorityMode: pass.hard.authorityMode}, ...totalsOf(pass),", "pins: {authorityMode: pass.hard.authorityMode},"],
  ['the marker opens on a refused gate', "if (!verdict.ok) return", "if (false) return"],
  ['a settled pass with differences opens', "if (!settledVerdict.ok) return", "if (false) return"],
  ['a pass never expires', "<= PERSON_SEARCH_PASS_MAX_AGE_MS)) return", ">= 0)) return"],
  ['hard pins moved after the pass are accepted', "if (!await pinsHold(pass.hard, context, migrations)) return refuse(409, mode, 'pins_moved_since_pass', {writes: 0});", "", 'pass'],
  ['open walks without a bound', "if (walks >= PERSON_SEARCH_OPEN_WALKS_MAX) return", "if (false) return", 'pass'],
  ['the opening batch does not assert the sums', "(SELECT COUNT(*) FROM person)=? AND (SELECT COUNT(*) FROM person_record)=? AND (SELECT COALESCE(SUM(revision),0) FROM canonical_revision WHERE kind='person')=?", "?>=0 AND ?>=0 AND ?>=0"],
  ['the opening batch does not assert the person count', "(SELECT COUNT(*) FROM person)=? AND", "?>=0 AND"],
  ['the opening batch does not assert the record count', "(SELECT COUNT(*) FROM person_record)=? AND", "?>=0 AND"],
  ['the opening batch does not assert the structure', "...Object.values(BROKEN).map(condition => db.prepare(fenced.assertSql('NOT ' + condition)).bind()),", ""],
  ['a missing required index opens', "required_index_missing: \"(SELECT", "required_index_missing: \"0 AND (SELECT", 'pass'],
  ['a record without a unit opens', "record_without_unit: 'EXISTS", "record_without_unit: '0 AND EXISTS"],
  ['a named unit without terms opens', "named_unit_without_terms: 'EXISTS", "named_unit_without_terms: '0 AND EXISTS"],
  ['the opening batch does not assert the authority', "        ...pinStatements(db, args, context),\n        db.prepare", "        db.prepare"],
  ['the opening is tried once', "const OPEN_ATTEMPTS = 3;", "const OPEN_ATTEMPTS = 1;"],
  ['a harmless change blocks the opening', "if (current) context = current;", "", 'pass'],
  ['the marker is not read back', "return marker === 'open' ?", "return true ?"],
  ['a missing marker row is not refused', "if (context.marker !== 'closed') return refuse(409, mode, 'marker_absent', {writes: 0});", ""],
];
export async function runMutationPart(part, parts) {
  const selected = MUTANTS.filter((_, index) => index % parts === part);
  const source = fs.readFileSync(X, 'utf8');
  const missing = MUTANTS.filter(([, from]) => source.split(from).length !== 2).map(([name]) => name);
  assert.deepEqual(missing, [], 'mutation texts that do not occur exactly once');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'person-search-operator-mutants-'));
  const absolute = text => text.replace(/from '\.\/([^']+)'/g, (_, name) => "from '" + pathToFileURL(path.resolve('src', name)).href + "'");
  const run = (test, env) => new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', './tests/support/mutant-register.mjs', test], {env: {...process.env, ...env}, stdio: ['ignore', 'ignore', 'pipe'], timeout: 15 * 60 * 1000});
    let err = '';
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => resolve({code, err}));
  });
  try {
    const queue = selected.map(([name, from, to, hint], index) => {
      const mutant = path.join(dir, 'mutant' + index + '.mjs');
      fs.writeFileSync(mutant, absolute(source.replace(from, () => to)));
      return {name, tests: hint === 'pass' ? [PASS, FIRST] : [FIRST, PASS], env: {MUTANT_MAP: JSON.stringify({[pathToFileURL(path.resolve(X)).href]: pathToFileURL(mutant).href})}};
    });
    for (const base of await Promise.all([FIRST, PASS].map(test => run(test, {})))) assert.equal(base.code, 0, 'the unmutated tests pass: ' + base.err.slice(0, 600));
    const survivors = [];
    await Promise.all(Array.from({length: 4}, async () => {
      while (queue.length) {
        const item = queue.shift();
        let out = await run(item.tests[0], item.env);
        if (out.code === 0) out = await run(item.tests[1], item.env);
        if (out.code === 0) survivors.push(item.name);
        else assert.ok(!/SyntaxError|ReferenceError/.test(out.err), 'broken mutant ' + item.name + ': ' + out.err.slice(0, 600));
      }
    }));
    assert.deepEqual(survivors, [], 'mutants that the test does not kill');
    console.log('person-search-index-operator-mutation part ' + (part + 1) + ' of ' + parts + ': ok (' + selected.length + ' of ' + MUTANTS.length + ' mutants killed)');
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}
