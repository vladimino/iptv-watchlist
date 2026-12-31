// AIR-982 S1 (ADR 0270 decision 3): the staged carrier of the Person search index schema on the REAL chain, plus the D1 query-plan fixture.
// Offline scratch sqlite only. The staged file writes no version; it is applied here on top of the chain up to 91, the predecessor of its numbered admission 0092.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Index from '../src/domain/person-search-index.js';
import {normalizeFilmSearchText} from '../src/domain/film-search.js';

const STAGED = fs.readFileSync('migrations/staged/person-search-index.sql', 'utf8');
const run = (file, text) => sqliteSync(['-bail', file], {input: text, encoding: 'utf8', maxBuffer: 1 << 28});
const exec = (file, text) => { const r = run(file, 'PRAGMA foreign_keys=ON;\n' + text); if (r.status !== 0) throw new Error(r.stderr); };
const names = file => sql(file, "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
const count = (file, table) => Number(sql(file, `SELECT COUNT(*) AS n FROM ${table}`)[0].n);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-c' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const plan = (file, query) => { const r = run(file, 'EXPLAIN QUERY PLAN ' + query + ';'); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout).split('\n').map(l => l.replace(/^[|`\\\-\s]+/, '')).filter(l => l && l !== 'QUERY PLAN').join(' ; '); };

// ---- Staged discipline: no version, no trigger, no pattern; numbered once, as 0092 (tests/migration-0092-person-search-index.mjs) ----------------------------
assert.ok(!/schema_contract/.test(STAGED.replace(/^--.*$/gm, '')), 'the staged file writes no schema_contract row');
assert.ok(!/CREATE\s+TRIGGER|\bGLOB\b|\bLIKE\b/i.test(STAGED.replace(/^--.*$/gm, '')), 'no trigger, no pattern');
assert.ok(/STAGED CARRIER/.test(STAGED) && /0092_person_search_index\.sql/.test(STAGED));
assert.deepEqual(fs.readdirSync('migrations').filter(n => /person_search|person-search/.test(n)), ['0092_person_search_index.sql'], 'one numbered admission of this carrier');

// ---- Inert, additive apply on the complete chain ------------------------------------------------------------------------------
const chain = migrated(91);
const versionBefore = sql(chain, 'SELECT version FROM schema_contract WHERE id=1')[0].version;
exec(chain, "INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:p1','role:p1',1,'2026-12-21T00:00:00.000Z'),('person:p2','role:p2',1,'2026-12-21T00:00:00.000Z')");
const before = names(chain);
const personRows = sql(chain, 'SELECT * FROM person ORDER BY id');
const full = copyOf(chain);
exec(full, STAGED);
assert.deepEqual(names(full).filter(n => !before.includes(n)).sort(), ['person_search_sort', 'person_search_sort_order', 'person_search_state', 'person_search_term', 'person_search_term_by_person']);
assert.deepEqual(before.filter(n => !names(full).includes(n)), [], 'nothing removed');
assert.deepEqual(sql(full, 'SELECT * FROM person ORDER BY id'), personRows, 'existing rows untouched');
assert.equal(sql(full, 'SELECT version FROM schema_contract WHERE id=1')[0].version, versionBefore, 'the version does not move');
assert.equal(count(full, 'person_search_term') + count(full, 'person_search_sort'), 0, 'no term or sort row');
assert.deepEqual(sql(full, 'SELECT * FROM person_search_state'), [{id: 1, state: 'closed'}], 'the readiness marker is one closed row');
assert.notEqual(run(full, STAGED).status, 0, 'a second apply fails (objects exist)');
// Droppable without touching any other table.
{ const f = copyOf(full); exec(f, 'DROP TABLE person_search_term; DROP TABLE person_search_sort; DROP TABLE person_search_state;'); assert.deepEqual(names(f), before); }

// ---- Constraints --------------------------------------------------------------------------------------------------------------
const bad = (statement, label) => { const f = copyOf(full); assert.notEqual(run(f, 'PRAGMA foreign_keys=ON;\n' + statement).status, 0, label); };
const ok = statement => { const f = copyOf(full); const r = run(f, 'PRAGMA foreign_keys=ON;\n' + statement); assert.equal(r.status, 0, r.stderr); };
ok("INSERT INTO person_search_term VALUES ('name','ян ли','person:p1',0,1),('gram','ян ','person:p1',0,1)".replace("'ян '", "'янл'") + ",('token','ян','person:p1',0,15)");
ok("INSERT INTO person_search_term VALUES ('name','x','person:p1',63,8)");
bad("INSERT INTO person_search_term VALUES ('name','x','person:404',0,1)", 'unknown Person (foreign key)');
bad("INSERT INTO person_search_term VALUES ('word','x','person:p1',0,1)", 'unknown kind');
bad("INSERT INTO person_search_term VALUES ('gram','ab','person:p1',0,1)", 'gram is three characters');
bad("INSERT INTO person_search_term VALUES ('gram','abcd','person:p1',0,1)", 'gram is three characters');
bad("INSERT INTO person_search_term VALUES ('token','a b','person:p1',0,1)", 'token has no space');
bad("INSERT INTO person_search_term VALUES ('name','','person:p1',0,1)", 'empty term');
bad(`INSERT INTO person_search_term VALUES ('name','${'x'.repeat(121)}','person:p1',0,1)`, 'term above 120 characters');
ok(`INSERT INTO person_search_term VALUES ('name','${'x'.repeat(120)}','person:p1',0,1)`);
bad("INSERT INTO person_search_term VALUES ('name','x','person:p1',64,1)", 'name_id above 63');
bad("INSERT INTO person_search_term VALUES ('name','x','person:p1',-1,1)", 'negative name_id');
bad("INSERT INTO person_search_term VALUES ('name','x','person:p1',0,0)", 'empty mask');
bad("INSERT INTO person_search_term VALUES ('name','x','person:p1',0,16)", 'mask beyond four sources');
bad("INSERT INTO person_search_term VALUES ('name','x','person:p1',0,1),('name','x','person:p1',0,2)", 'one row per (kind, term, person, name)');
ok("INSERT INTO person_search_sort VALUES ('person:p1','ян ли',0,0),('person:p2','',1,0)");
ok("INSERT INTO person_search_sort VALUES ('person:p1','ян ли',0,1)");
bad("INSERT INTO person_search_sort VALUES ('person:p1','a',0,0),('person:p1','b',0,0)", 'one sort row per Person');
bad("INSERT INTO person_search_sort VALUES ('person:p1','x',1,0)", 'unnamed has the empty key');
bad("INSERT INTO person_search_sort VALUES ('person:p1','',1,1)", 'unnamed is never partial');
bad("INSERT INTO person_search_sort VALUES ('person:p1','',0,0)", 'named has a key');
bad("INSERT INTO person_search_sort VALUES ('person:p1','a',0,2)", 'partial is 0 or 1');
bad(`INSERT INTO person_search_sort VALUES ('person:p1','${'x'.repeat(121)}',0,0)`, 'sort key above 120');
bad("INSERT INTO person_search_sort VALUES ('person:404','a',0,0)", 'unknown Person');
bad("INSERT INTO person_search_state VALUES (2,'open')", 'one marker row');
bad("UPDATE person_search_state SET state='half'", 'closed or open');
ok("UPDATE person_search_state SET state='open'");
// A Person with index rows cannot be deleted from `person` (foreign keys), the unit must go first.
bad("INSERT INTO person_search_sort VALUES ('person:p1','a',0,0); DELETE FROM person WHERE id='person:p1'", 'index rows block the Person delete');

// ---- Real-schema unit replace and the oracle ----------------------------------------------------------------------------------
const world = copyOf(full);
const apply = (rows) => { const statements = Index.planPersonSearchReplace(rows); exec(world, 'BEGIN;\n' + statements.map(s => { let i = 0; return s.sql.replace(/\?/g, () => { const v = s.params[i++]; return typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'"; }); }).join(';\n') + ';\nCOMMIT;'); };
const people = [];
const surnames = ['Иванов', 'Петров', 'Смит', 'Мюллер', 'Ковальски', 'Нгуен', 'Ли', 'Ким', 'Бо', 'Ан'];
const firsts = ['Иван', 'Пётр', 'John', 'Amélie', 'Jan', 'Мария', 'Yu', 'Al', 'Ёж', 'Zoë'];
exec(world, Array.from({length: 120}, (_, i) => `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:w${i}','role:w${i}',1,'2026-12-21T00:00:00.000Z')`).join(';\n'));
for (let i = 0; i < 120; i += 1) {
  const preferred = i % 17 === 16 ? null : `${firsts[i % 10]} ${surnames[(i * 3) % 10]}`;
  const rows = Index.buildPersonSearchRows({personId: 'person:w' + i, preferredName: preferred, originalName: i % 4 === 0 ? `${surnames[i % 10]} ${firsts[(i + 1) % 10]}` : null, aliases: i % 3 === 0 ? [{recordId: 'person:r' + i, kind: 'name', value: `${firsts[(i + 2) % 10]} ${surnames[(i + 5) % 10]}`, source: 'tmdb'}] : []});
  people.push({id: 'person:w' + i, rows});
  apply(rows);
}
const storedUnit = id => sql(world, `SELECT kind,term,name_id AS nameId,src_mask AS srcMask FROM person_search_term WHERE person_id='${id}' ORDER BY kind,term,name_id`);
for (const p of people) {
  const want = p.rows.terms.map(t => ({kind: t.kind, term: t.term, nameId: t.nameId, srcMask: t.srcMask})).sort((a, b) => (a.kind + a.term + String(a.nameId).padStart(3, '0')).localeCompare(b.kind + b.term + String(b.nameId).padStart(3, '0'), 'en', {sensitivity: 'variant'}));
  assert.equal(storedUnit(p.id).length, want.length, 'the unit of ' + p.id + ' is stored whole');
}
// Replacing a unit is idempotent and replaces, never appends.
{ const id = 'person:w3'; const first = JSON.stringify(storedUnit(id)); apply(people[3].rows); apply(people[3].rows); assert.equal(JSON.stringify(storedUnit(id)), first); assert.equal(count(world, "person_search_sort WHERE person_id='person:w3'"), 1); }
assert.equal(count(world, 'person_search_sort'), 120, 'one sort row per Person');
// Candidate drivers against an in-JS oracle over the real stored rows: every person whose normalized name contains the (>= 3 char) token is a gram candidate for each of its trigrams.
for (const q of ['иван', 'мюл', 'amel', 'john', 'ковал', 'ёж']) {
  const token = normalizeFilmSearchText(q);
  const grams = Array.from({length: Math.max(0, Array.from(token).length - 2)}, (_, i) => Array.from(token).slice(i, i + 3).join(''));
  const truth = new Set(people.filter(p => p.rows.names.some(n => n.text.includes(token))).map(p => p.id));
  if (grams.length) {
    const sets = grams.map(g => new Set(sql(world, `SELECT DISTINCT person_id FROM person_search_term WHERE kind='gram' AND term='${g}'`).map(r => r.person_id)));
    const candidates = [...sets[0]].filter(id => sets.every(s => s.has(id)));
    for (const id of truth) assert.ok(candidates.includes(id), `${q}: candidate set contains ${id}`);
  } else {
    // a query shorter than three characters is the prefix of a word: the token driver is a primary-key range
    const wordTruth = new Set(people.filter(x => x.rows.names.some(n => n.text.split(' ').some(w => w.startsWith(token)))).map(x => x.id));
    const range = new Set(sql(world, `SELECT DISTINCT person_id FROM person_search_term WHERE kind='token' AND term>='${token}' AND term<'${token}\u{10ffff}'`).map(r => r.person_id));
    assert.deepEqual([...range].sort(), [...wordTruth].sort(), q + ': token range equals the word-prefix oracle');
    assert.ok(wordTruth.size > 0);
  }
}

// ---- D1 query-plan fixture (EXPLAIN on the real schema): every driver is an indexed, bounded access; no scan of the table, no temp B-tree --
const P1 = 'person:w1';
const plans = {
  exact: plan(world, "SELECT person_id,name_id FROM person_search_term WHERE kind='name' AND term='иван иванов'"),
  prefix: plan(world, "SELECT term,person_id,name_id FROM person_search_term WHERE kind='name' AND term>='иван' AND term<'ивао' ORDER BY term,person_id,name_id"),
  gram: plan(world, `SELECT person_id,name_id FROM person_search_term WHERE kind='gram' AND term='ива' AND (person_id,name_id)>('${P1}',0) ORDER BY person_id,name_id LIMIT 100`),
  token: plan(world, "SELECT term,person_id,name_id FROM person_search_term WHERE kind='token' AND term>='ан' AND term<'ао' ORDER BY term,person_id,name_id"),
  verifyName: plan(world, `SELECT term FROM person_search_term WHERE kind='name' AND person_id='${P1}' AND name_id=1`),
  byPerson: plan(world, `SELECT kind,name_id FROM person_search_term INDEXED BY person_search_term_by_person WHERE person_id='${P1}' AND kind='name' ORDER BY name_id`),
  sortWalk: plan(world, `SELECT person_id FROM person_search_sort WHERE (unnamed,sort_key,person_id)>(0,'иван','${P1}') ORDER BY unnamed,sort_key,person_id LIMIT 25`),
  sortBrowse: plan(world, 'SELECT person_id FROM person_search_sort ORDER BY unnamed,sort_key,person_id LIMIT 25'),
  sortProbe: plan(world, `SELECT sort_key,indexed_partial FROM person_search_sort WHERE person_id='${P1}'`),
  unitDeleteTerms: plan(world, `DELETE FROM person_search_term WHERE person_id='${P1}'`),
  unitDeleteSort: plan(world, `DELETE FROM person_search_sort WHERE person_id='${P1}'`),
  marker: plan(world, 'SELECT state FROM person_search_state WHERE id=1'),
};
const SEARCH = /SEARCH person_search_term USING (?:COVERING )?(?:PRIMARY KEY|INDEX person_search_term_by_person)/;
assert.match(plans.exact, /SEARCH person_search_term USING PRIMARY KEY \(kind=\? AND term=\?\)/);
assert.match(plans.prefix, /SEARCH person_search_term USING PRIMARY KEY \(kind=\? AND term>\? AND term<\?\)/);
assert.match(plans.gram, /SEARCH person_search_term USING PRIMARY KEY \(kind=\? AND term=\?/);
assert.match(plans.token, /SEARCH person_search_term USING PRIMARY KEY \(kind=\? AND term>\? AND term<\?\)/);
assert.match(plans.verifyName, SEARCH);
assert.match(plans.byPerson, /SEARCH person_search_term USING (?:COVERING )?INDEX person_search_term_by_person \(person_id=\? AND kind=\?\)/);
assert.match(plans.sortWalk, /SEARCH person_search_sort USING (?:COVERING )?INDEX person_search_sort_order/);
assert.match(plans.sortBrowse, /SCAN person_search_sort USING (?:COVERING )?INDEX person_search_sort_order/);
assert.match(plans.sortProbe, /SEARCH person_search_sort USING PRIMARY KEY \(person_id=\?\)/);
assert.match(plans.unitDeleteTerms, SEARCH);
assert.match(plans.unitDeleteSort, /SEARCH person_search_sort USING PRIMARY KEY \(person_id=\?\)/);
assert.match(plans.marker, /SEARCH person_search_state USING INTEGER PRIMARY KEY \(rowid=\?\)/);
for (const [name, text] of Object.entries(plans)) {
  assert.ok(!/TEMP B-TREE/.test(text), name + ': no temporary B-tree');
  assert.ok(!/SCAN person_search_term\b(?! USING)/.test(text), name + ': no table scan of the term table');
}
assert.ok(!/TEMP B-TREE/.test(plans.sortBrowse), 'browse is a bounded index range, no sort');
console.log('PLANS ' + JSON.stringify(plans));

// ---- D1 limits for every plan statement and every query of the fixture -------------------------------------------------------------
{
  const encoder = new TextEncoder();
  for (const p of [...people.slice(0, 5).map(x => x.rows), Index.buildPersonSearchRows({personId: 'person:big', preferredName: 'я'.repeat(500), aliases: Array.from({length: 90}, (_, i) => ({recordId: 'r' + i, kind: 'name', value: 'имя ' + i, source: 's'}))})]) {
    for (const s of Index.planPersonSearchReplace(p)) {
      assert.ok(s.params.length <= 100 && encoder.encode(s.sql).length <= 100000);
    }
  }
}
// ---- Inert delivery: nothing imports the builder; the bundle does not serve it; no other table mentions the new objects ----------
{
  const importers = [];
  for (const dir of ['src', 'public']) {
    const walk = path => fs.readdirSync(path, {withFileTypes: true}).forEach(entry => {
      const file = path + '/' + entry.name;
      if (entry.isDirectory()) return walk(file);
      if (/\.(m?js|html)$/.test(entry.name) && file !== 'src/domain/person-search-index.js' && file !== 'src/person-search-index-writer.js' && /person-search-index|person_search_(term|sort|state)/.test(fs.readFileSync(file, 'utf8'))) importers.push(file);
    });
    walk(dir);
  }
  // AIR-982 S3: the read-only reconciler/backfill planner names the tables (SELECT only; tests/person-search-index-reconciler.mjs). Its one importer is the owner-only operator, which runs on an explicit MCP
  // call and is the one place outside the writers that executes unit statements and opens the marker (tests/person-search-index-operator.mjs).
  // AIR-982 S2 + S4: the WRITERS name the seam (the closed list is tests/person-search-writer-inventory.mjs), and the read-only reader with its one index seam name the tables; the BUILDER
  // (src/domain/person-search-index.js) is imported only by the writer seam (the reader never builds a unit).
  // AIR-1113: the Admin live reader reads the indexed full names through the same seam (SELECT only; tests/admin-person-duplicates.mjs).
  // AIR-1310: the duplicate merge (open-marker read) and its facts leaf read the full names through the same seam (SELECT only; tests/person-duplicate-merge.mjs).
  // AIR-1311: the backlog run reads namesakes through the same seam (SELECT only; tests/canonical-person-name-link-english.mjs).
  assert.deepEqual(importers.sort(), ['src/admin-live-reader.js', 'src/canonical-mutations.js', 'src/canonical-person-evidence-writer.js', 'src/canonical-person-membership.js', 'src/canonical-person-owner-preview.js', 'src/canonical-person-state.js', 'src/localization-sources.js', 'src/person-duplicate-sweep.js', 'src/person-enrichment-writer.js', 'src/person-name-link-backlog.js', 'src/person-same-film-facts.js', 'src/person-search-index-access.js', 'src/person-search-index-operator.js', 'src/person-search-index-reconciler.js', 'src/person-search-reader.js', 'src/person-search-schema-pin.js'], 'only the Person writers (through the seam), the S3 read-only planner, the owner-only operator, its schema pin (the pinned table list, no SQL on them) and the S4 read seam and reader name the Person search index');
  for (const file of importers.filter(f => f === 'src/person-search-index-access.js' || f === 'src/person-search-reader.js')) assert.ok(!/from '[^']*domain\/person-search-index\.js'/.test(fs.readFileSync(file, 'utf8')), file + ' does not import the builder');
  // The bundle scopes the builder and the writer seam for the Worker writers, and nothing else of the builder family.
  for (const file of ['build.mjs', 'scripts/bundle-scope.mjs']) assert.deepEqual([...new Set(fs.readFileSync(file, 'utf8').match(/src\/(?:domain\/)?person-search-index(?:-writer)?\.js/g))].sort(), ['src/domain/person-search-index.js', 'src/person-search-index-writer.js'], file + ' scopes only the builder and the writer seam');
}
console.log('person-search-index-schema: ok');
