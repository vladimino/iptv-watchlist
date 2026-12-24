// AIR-1034: proof that the golden guard of the Person search unit sees a rule change in every module that feeds the builder. Each mutant is a copy of one module with ONE rule
// changed, without a version bump; tests/person-search-index-inputs-golden.mjs must FAIL on it. The resolve hook (tests/support/mutant-hooks.mjs) makes the mutant the module the test imports.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const TEST = 'tests/person-search-index-inputs-golden.mjs';
const MODEL = 'src/domain/canonical-person-read-model.js', POLICY = 'src/domain/person-name-policy.js', FOLD = 'src/domain/film-search.js';
const BUILDER = 'src/domain/person-search-index.js', WRITER = 'src/person-search-index-writer.js', LANGUAGE = 'src/localization-resolution.js';
const MUTANTS = [
  [MODEL, 'originalName without the Russian TMDB priority (the c6fa9a97 change)', 'tmdbRussian(a) - tmdbRussian(b) || rank(a)', 'rank(a)'],
  [MODEL, 'another order of the original alias types', "['original', 'credit', 'legacy']", "['credit', 'original', 'legacy']"],
  [MODEL, 'the newest observation no longer wins', 'sort((a, b) => compareCandidates(a.candidate, b.candidate))', 'sort((a, b) => compareCandidates({...a.candidate, observedAt: null}, {...b.candidate, observedAt: null}))'],
  [POLICY, 'another tier rank', 'tmdb_ru_translation: 80, tmdb_aka: 70', 'tmdb_ru_translation: 70, tmdb_aka: 80'],
  [POLICY, 'an external name needs no response digest', ' && present(proof.responseDigest)', ''],
  [LANGUAGE, 'the language basis is not checked', "languageBasis!=='explicit'||", ''],
  [FOLD, 'another fold of the letter yo', ".replace(/ё/gi, 'е')", ''],
  [BUILDER, 'a lower token cap', 'PERSON_SEARCH_TOKEN_CAP = 20', 'PERSON_SEARCH_TOKEN_CAP = 19'],
  [WRITER, 'the writer reads every alias kind', " AND a.kind='name' ORDER BY r.person_id", ' ORDER BY r.person_id'],
  [WRITER, 'the scope of an AI name is ignored', 'scope.some(item => !members.has(item)) ? 1 : 0', '0'],
  [POLICY, 'an owner name needs Cyrillic', "tier === 'owner' || hasCyrillic(value)", 'hasCyrillic(value)'],
  [POLICY, 'the record id tie-break is reversed', "byText(a.recordId || '', b.recordId || '')", "byText(b.recordId || '', a.recordId || '')"],
  [POLICY, 'the value tie-break is reversed', 'byText(a.value, b.value);', 'byText(b.value, a.value);'],
  [POLICY, 'an AI name needs no model', ' && present(p.model)', ''],
  [POLICY, 'an AI name needs no prompt version', ' && present(p.promptVersion)', ''],
  [POLICY, 'an AI name needs no input digest', ' && present(p.inputDigest)', ''],
  [POLICY, 'the accepted AI value is not compared', ' && clean(p.acceptedValue) === clean(fact.value)', ''],
  [POLICY, 'a reviewed value of dictionary authority is a name again', "if (fact.authority === 'owner')", "if (fact.authority === 'owner' || fact.authority === 'dictionary')"],
  [POLICY, 'a reviewed value of dictionary source is a name again', "if (fact.authority === 'owner')", "if (fact.authority === 'owner' || fact.source === 'dictionary')"],
  [POLICY, 'any dimension status is accepted', "if (fact.origin === 'dimension' && fact.status !== 'provisional') return null;", ''],
  [WRITER, 'an unaccepted fact ranks as AI', "?? 'unverified'", "?? 'ai'"],
];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'person-search-golden-mutants-'));
const absolute = (file, text) => text.replace(/from '(\.\.?\/[^']+)'/g, (_, name) => "from '" + pathToFileURL(path.resolve(path.dirname(file), name)).href + "'");
const run = env => spawnSync(process.execPath, ['--import', './tests/support/mutant-register.mjs', TEST], {env: {...process.env, ...env}, encoding: 'utf8', timeout: 5 * 60 * 1000});
try {
  assert.equal(run({}).status, 0, 'the unmutated test passes');
  MUTANTS.forEach(([file, name, from, to], index) => {
    const source = fs.readFileSync(file, 'utf8');
    assert.equal(source.split(from).length, 2, 'mutation text does not occur exactly once: ' + name);
    const mutant = path.join(dir, 'mutant' + index + '.mjs');
    fs.writeFileSync(mutant, absolute(file, source.replace(from, () => to)));
    const out = run({MUTANT_MAP: JSON.stringify({[pathToFileURL(path.resolve(file)).href]: pathToFileURL(mutant).href})});
    assert.match(out.stderr, /person_search_unit_rules_changed/, 'the guard does not report: ' + name);
  });
  console.log('person-search-index-inputs-golden-mutation: ok (' + MUTANTS.length + ' mutants killed)');
} finally { fs.rmSync(dir, {recursive: true, force: true}); }
