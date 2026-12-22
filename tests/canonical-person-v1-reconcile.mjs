import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-763 (ADR 0236 card V1), part 2: real writers, genuine stops and the completeness cases of the baseline + causal delta runner. Split from canonical-person-v1-parity.mjs so each file stays well inside the per-file time limit; the reconciled-world preamble is identical.
// Offline only: a reconciled scratch sqlite built with the real O2 operator (seed + run, saving the baseline/facts state), then
// the V1 runner over the real S7 reader and the pure S8 harness. Nothing here calls Cloudflare or production.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as O2 from '../scripts/canonical-person-o2-production.mjs';
import * as V1 from '../scripts/canonical-person-v1-parity.mjs';
import * as Reader from '../src/canonical-person-reader.js';
import * as Members from '../src/canonical-person-membership.js';
import {mutateFilm} from '../src/canonical-mutations.js';
import {recordPersonState} from '../src/canonical-person-state.js';

const AT = '2026-12-08T10:00:00.000Z';
const now = () => AT;
const sha = V1.operatorSha256();
assert.match(sha, /^[0-9a-f]{64}$/);
assert.notEqual(sha, O2.operatorSha256(), 'V1 has its own exact-file pin');
const stop = async (promise, reason) => { try { await promise; } catch (error) { assert.equal(error.reason, reason, String(error.reason) + ' ' + String(error.stack).slice(0, 400)); return error; } assert.fail('expected ' + reason); };
const A = (...args) => ['node', 'v1', ...args];

// ---- a reconciled world: the real O2 operator seeds and merges a legacy-shaped scratch database ----
const exec = (file, statements) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + statements, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
const LA = s => 'person:actor/' + s, LD = s => 'person:director/' + s, TA = n => 'person:tmdb_actor/' + n, TD = n => 'person:tmdb_director/' + n;
const ALL = [LA('clint-eastwood'), LD('clint-eastwood'), TA(190), TD(190), LA('b-actor'), TA(700), TA(600), TA(601), 'person:role/alone'];
const NAMES = {[LA('clint-eastwood')]: 'Clint Eastwood', [LD('clint-eastwood')]: 'Clint Eastwood', [TA(190)]: 'Clint Eastwood', [TD(190)]: 'Clint Eastwood', [TA(600)]: 'Same Name', [TA(601)]: 'Same Name'};
function reconciledWorld(prefill = true) {
  const file = migrated();
  exec(file, `
    UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
    UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
    UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
    INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('film:tmdb:1',1,'tmdb:1','${AT}'),('film:tmdb:2',1,'tmdb:2','${AT}');
    INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ${ALL.map(id => `('${id}','${id.slice(7)}',1,'${AT}')`).join(',')};
    ${prefill ? `INSERT INTO canonical_revision (kind,id,revision,updated_at) SELECT 'person',id,1,'${AT}' FROM person;` : ''}
    INSERT INTO person_external_id (person_id,scheme,value,trusted,conflicting,provenance_json) VALUES
      ('${LA('clint-eastwood')}','wikidata','Q43203',1,0,'{"source":"letterboxd","obtained":"bridge"}'),('${TA(190)}','wikidata','Q43203',1,0,'{"source":"tmdb","obtained":"external_ids"}'),
      ('${LA('b-actor')}','imdb','nm0000999',1,0,'{"source":"letterboxd","obtained":"bridge"}'),('${TA(700)}','imdb','nm0000999',1,0,'{"source":"tmdb","obtained":"external_ids"}');
    INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ${ALL.map(id => `('${id}','name','${NAMES[id] ?? id.split('/')[1]}','{"source":"legacy"}')`).join(',')};
    INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES
      ('film:tmdb:1','${LA('clint-eastwood')}','actor',0),('film:tmdb:1','${TA(190)}','actor',1),('film:tmdb:1','${LD('clint-eastwood')}','director',0),('film:tmdb:1','${TD(190)}','director',1),
      ('film:tmdb:1','${TA(600)}','actor',2),('film:tmdb:1','${TA(601)}','actor',3),('film:tmdb:2','${TA(700)}','actor',0),('film:tmdb:2','${LA('b-actor')}','actor',1);
  `);
  return file;
}
const file = reconciledWorld();
const db = d1Standin(file);
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air763-o2-'));
const o2sha = O2.operatorSha256();
await O2.execute('seed', {binding: db, params: {operatorSha256: o2sha, at: AT, batchSize: 4}, now});
await O2.execute('preflight', {binding: db, now, params: {stateDir}});
const ran = await O2.execute('run', {binding: db, params: {operatorSha256: o2sha, at: AT, stateDir}, now});
assert.equal(ran.done, true);
assert.equal(ran.validation.ok, true);
const membership = Object.fromEntries(sql(file, 'SELECT record_id,person_id FROM person_record ORDER BY record_id').map(row => [row.record_id, row.person_id]));
assert.equal(new Set([LA('clint-eastwood'), LD('clint-eastwood'), TA(190), TD(190)].map(id => membership[id])).size, 1, 'O2 merged the clint group');

// ---- helpers for the replica design ----
const dump = () => sqliteSync(['-bail', file], {input: '.dump', encoding: 'utf8', maxBuffer: 1 << 28}).stdout;
const digestOfFile = target => crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
const stateBytes = () => [path.join(stateDir, 'baseline.json'), path.join(stateDir, 'facts.json')].map(digestOfFile);
const o2State = V1.loadO2State(stateDir);
const TREE = 'a'.repeat(40);
const gitProbe = () => ({tree: TREE, commit: 'b'.repeat(40), clean: true});
const work = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'air763-w-')), 'replica');
const verifyArgs = (extra = {}) => ({operatorSha256: sha, tree: TREE, stateDir, workDir: work(), keyProbes: 'claims', witnessesPerClass: 3, keepReplica: false, reconcileBudget: 100000, ...extra});
const run = (binding, extra = {}, more = {}) => V1.execute('verify', {binding, params: verifyArgs(extra), now, gitProbe, ...more});
const copyWorld = tag => { const copy = file.replace(/\.sqlite$/, '-' + tag + '.sqlite'); fs.copyFileSync(file, copy); return copy; };
// d1Standin AWAITS what onQuery returns, so an injected effect must be RETURNED (a Promise from an async real writer is awaited and its rejection propagates before the read it interrupts)
const firstRecursive = (copy, effect) => { let done = false; return d1Standin(copy, {onQuery: text => { if (!done && /^\s*WITH RECURSIVE/i.test(text)) { done = true; return effect(); } }}); };
const filmWorld = (tag, setup = '') => { const copy = copyWorld(tag); if (setup) exec(copy, setup); return copy; };
const duringCapture = (copy, effect, late = false) => { let fired = false; const at = late ? /^SELECT \* FROM owner_review_entry/ : /^SELECT \* FROM film_person_credit_record ORDER BY/; return {live: d1Standin(copy, {onQuery: text => { if (!fired && at.test(text)) { fired = true; return effect(copy); } }}), fired: () => fired}; };

// ---- REAL writers moving the data during the capture: followed through their real bump paths (not artificial counter edits) ----
{
  const during = async (tag, effect) => {
    const copy = copyWorld(tag); let fired = false;
    const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM film_person_credit_record ORDER BY/.test(text)) { fired = true; return effect(copy); } }});
    const result = await run(live);
    assert.equal(fired, true, tag);
    return result;
  };
  const envOf = copy => ({DB: d1Standin(copy)});
  const revOf = (copy, id) => sql(copy, `SELECT revision FROM canonical_revision WHERE kind='person' AND id='${id}'`)[0]?.revision ?? 0;
  const filmRevOf = (copy, id) => Number(sql(copy, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id='${id}'),0) r`)[0].r);
  const first = result => result.evidence.fences.reconcile.afterCapture[0];
  // splitPerson (a real membership writer: creates a Person row the O2 seed gate does not know). The replica FOLLOWS the split (holder, created Person, membership, redirects); the unchanged
  // O2 seed-completeness gate then judges the followed state and stops the run with its own reason (not a movement stop) - the gate is not weakened by the delta path.
  {
    const holder = membership[TA(190)];
    const copy = copyWorld('w-split'); let fired = false;
    const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM film_person_credit_record ORDER BY/.test(text)) { fired = true; return Members.splitPerson(envOf(copy), {splitId: 'v1:split', personId: holder, expectedRevision: revOf(copy, holder), separate: [TA(190), TD(190)], at: AT}); } }});
    const error = await stop(run(live), 'seed_incomplete');
    assert.equal(fired, true);
    assert.ok(error.stopEvidence.reconcile.AfterCapture[0].movedPersons >= 2, 'the split moved the holder and the Person it created: ' + JSON.stringify(error.stopEvidence.reconcile));
  }
  // a merge-shaped movement (records re-parented, credits re-pointed, a redirect added, both Person revisions bumped, a key claim moved). Simulated with direct statements: the world has no pair of Persons a
  // real mergePersons would accept (it needs same-key evidence); the real writer's bump path is covered by the split and state writers around it.
  {
    const one = membership[TA(600)], two = membership[TA(601)];
    const result = await during('w-merge', copy => {
      const triggers = sql(copy, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('person_record','film_person_credit_record','person_redirect','person_key_claim','person')");
      exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + `
        UPDATE person_record SET person_id='${one}' WHERE person_id='${two}';
        UPDATE film_person_credit_record SET person_id='${one}' WHERE person_id='${two}';
        UPDATE person_key_claim SET person_id='${one}' WHERE person_id='${two}';
        INSERT INTO person_redirect (from_id,to_person_id,at) VALUES ('${two}','${one}','${AT}');
        INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${one}',1,'${AT}'),('person','${two}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;
        ` + triggers.map(row => row.sql + ';').join('\n'));
    });
    assert.ok(first(result).movedPersons >= 2, JSON.stringify(first(result)));
    assert.ok(first(result).refreshed.rows.person_redirect >= 1 && first(result).refreshed.rows.person_record >= 2, 'both holders, their records and the old/new redirect endpoints were re-read: ' + JSON.stringify(first(result).refreshed));
  }
  // mutateFilm (film kind: a Film-only writer, no Person revision at all)
  {
    const result = await during('w-film', copy => mutateFilm(envOf(copy), {id: 'film:tmdb:1', expectedRevision: filmRevOf(copy, 'film:tmdb:1'), at: AT, film: {contractVersion: 1, originalTitle: 'Moved', externalIds: [{scheme: 'tmdb', value: '1', trusted: true}]}}));
    assert.equal(first(result).movedFilms, 1, 'a real Film writer moves only the film fence: ' + JSON.stringify(first(result)));
    assert.equal(first(result).movedPersons, 0);
  }
  // metadata-only real Film writer: followed, the run still passes
  {
    const copy = filmWorld('w-film-meta', `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:1','tmdb','1',1,0);`);
    let seen = null;
    const {live, fired} = duringCapture(copy, c => { seen = filmRevOf(c, 'film:tmdb:1'); return mutateFilm(envOf(c), {id: 'film:tmdb:1', expectedRevision: seen, at: AT, film: {contractVersion: 1, originalTitle: 'Retitled', externalIds: [{scheme: 'tmdb', value: '1', trusted: true}]}}); }, true);
    const result = await run(live);
    assert.equal(fired(), true);
    assert.equal(sql(copy, "SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:tmdb:1'")[0]?.revision ?? 0, seen + 1, 'the real writer committed before the run finished');
    assert.equal(result.passed, true);
    assert.equal(result.evidence.fences.reconcile.afterCapture[0].movedFilms, 1);
  }
  // recordPersonState (localization of a Person)
  {
    const id = TA(600);
    const result = await during('w-state', copy => recordPersonState(envOf(copy), {id, expectedRevision: revOf(copy, id), at: AT, requestId: 'v1-r', person: {identity: {dimension: 'identity', status: 'resolved', updatedAt: AT, source: 'tmdb', sourceVersion: 'x', provenance: {scope: 'role'}, nextAction: 'stop'}, localization: {dimension: 'localization', status: 'provisional', updatedAt: AT, source: 'wikidata', sourceVersion: 'provisional', provenance: {value: 'Новое'}, value: 'Новое', nextAction: 'keep_provisional'}}}));
    assert.ok(first(result).movedPersons >= 1, JSON.stringify(first(result)));
  }
}
// ---- GENUINE failures still stop, with their own reasons (never a false PASS) ----
{
  // a write path with NO revision bump (the O2 seed statements) that lands AFTER its table was captured: the live count moves, no revision explains it, the replica does not hold it
  const copy = copyWorld('w-nobump'); let fired = false;
  const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM owner_review_entry/.test(text)) { fired = true; exec(copy, "DELETE FROM person_key_claim WHERE rowid=(SELECT MIN(rowid) FROM person_key_claim);"); } }});
  const error = await stop(run(live), 'unexplained_count_movement');
  assert.deepEqual(Object.keys(error.details.tables), ['person_key_claim']);
}
{
  // a bump-less row next to a legitimately moved Person: the closure refresh cannot explain the extra row, the converged row counts disagree
  const copy = copyWorld('w-count-mismatch'); let fired = false;
  const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM owner_review_entry/.test(text)) { fired = true; exec(copy, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(600)}'; DELETE FROM person_key_claim WHERE rowid=(SELECT MIN(rowid) FROM person_key_claim WHERE person_id<>'${TA(600)}');`); } }});
  const error = await stop(run(live), 'reconcile_count_mismatch');
  assert.ok(error.details.tables.person_key_claim, JSON.stringify(error.details));
}
{
  // continuous movement that never settles exhausts the finite envelope and says so (its own reason: not an integrity finding, not "no progress")
  const copy = copyWorld('w-never'); let n = 0;
  const live = d1Standin(copy, {onQuery: text => { if (/^SELECT kind,id,revision FROM canonical_revision/.test(text) && n++ >= 1) exec(copy, `UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(600)}';`); }});
  const error = await stop(run(live, {reconcileBudget: 250}), 'reconcile_budget_exhausted');
  assert.ok(error.details.statements <= error.details.limit && error.details.limit === 250, JSON.stringify(error.details).slice(0, 300));
}

{
  // sustained admissions: a new Film admitted on EVERY one of the first four fence reads, with an id that sorts BEFORE every captured row (a keyset scan that already passed it never sees it).
  // The delta path follows each; the run converges when the writes stop. Progress is measured, not promised.
  const copy = copyWorld('w-sustained'); let n = 0, fences = 0;
  const live = d1Standin(copy, {onQuery: text => { n++; if (/^SELECT kind,id,revision FROM canonical_revision/.test(text) && fences++ < 6) { const id = 'film:000:' + fences; exec(copy, `INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('${id}',1,'tmdb:${900 + fences}','${AT}'); INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${id}',1,'${AT}');`); } }});
  const result = await run(live);
  const rounds = result.evidence.fences.reconcile.afterCapture.concat(result.evidence.fences.reconcile.afterGrounding);
  assert.ok(rounds.filter(item => item.movedFilms === 1).length >= 5, 'the first insert lands in the opening fence itself, the rest are followed: ' + JSON.stringify(rounds.map(item => item.movedFilms)));
  assert.ok(sql(copy, "SELECT COUNT(*) AS n FROM film WHERE id LIKE 'film:000:%'")[0].n === 6);
  assert.ok(rounds.every(item => item.repeatedFromPreviousRound === 0), 'six DISJOINT equal-size arrivals: new work each round, never classified as stalled');
  assert.equal(result.evidence.snapshot.digest !== undefined, true);
}
{
  // measured cost: following one moved Person re-reads a closure, a restart would re-read the capture again
  const count = async effect => { const copy = copyWorld('w-cost'); let n = 0, fired = false; const live = d1Standin(copy, {onQuery: text => { n++; if (effect && !fired && /^SELECT \* FROM owner_review_entry/.test(text)) { fired = true; exec(copy, effect); } }}); await run(live, {reconcileBudget: null}); return n; };
  const quiet = await count(null);
  const moved = await count(`UPDATE canonical_revision SET revision=revision+1 WHERE kind='person' AND id='${TA(600)}';`);
  assert.ok(moved - quiet > 0 && moved - quiet < quiet / 3, `scoped refresh ${moved - quiet} statements vs ${quiet} for the whole run (a restart costs at least the capture again)`);
}
{
  // a key claim that changes owner after its table was captured: both holders move, the claim is re-read by key (the replica row of the old owner is replaced, not left stale)
  const copy = copyWorld('w-claim-moves'); let fired = false;
  const [claim] = sql(copy, "SELECT scheme,value,person_id FROM person_key_claim WHERE person_id<>'" + TA(600) + "' LIMIT 1");
  assert.ok(claim, 'the world has a claim');
  const live = d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM owner_review_entry/.test(text)) { fired = true; const triggers = sql(copy, "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='person_key_claim'"); exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + `UPDATE person_key_claim SET person_id='${TA(600)}' WHERE scheme='${claim.scheme}' AND value='${claim.value}'; INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${claim.person_id}',1,'${AT}'),('person','${TA(600)}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;` + triggers.map(row => row.sql + ';').join('\n')); } }});
  const result = await run(live);
  assert.equal(fired, true);
  assert.equal(result.evidence.fences.reconcile.afterCapture[0].movedPersons >= 1, true);
  assert.equal(result.evidence.fences.reconcile.afterCapture[0].refreshed.rows.person_key_claim >= 1, true);
}

// ---- the review's completeness cases: the final replica must equal an INDEPENDENT live projection (per-table rows and digests), not only the rounds or the counts ----
const bypass = (copy, tables, body) => { const triggers = sql(copy, `SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name IN (${tables.map(name => `'${name}'`).join(',')})`); exec(copy, triggers.map(row => `DROP TRIGGER IF EXISTS ${row.name};`).join('\n') + '\n' + body + '\n' + triggers.map(row => row.sql + ';').join('\n')); };
const lateHook = (copy, effect) => { let fired = false; return {live: d1Standin(copy, {onQuery: text => { if (!fired && /^SELECT \* FROM owner_review_entry/.test(text)) { fired = true; effect(); } }}), fired: () => fired}; };
const replicaEqualsLive = async (copy, workDir) => {
  const replicaDb = d1Standin(path.join(workDir, 'replica.sqlite')), liveDb = d1Standin(copy);
  for (const spec of V1.EXTRACT_TABLES) {
    const a = await V1.extractTable(replicaDb, spec, () => {}), b = await V1.extractTable(liveDb, spec, () => {});
    assert.deepEqual(a, b, 'the terminal replica equals the independent live projection of ' + spec.name);
  }
};
const keepRun = async (live, extra = {}) => { const workDir = work(); const result = await run(live, {keepReplica: true, workDir, ...extra}); return {result, workDir}; };
{
  // (P1.1) a competing evidence record arrives for B: the bridge claim of the UNCHANGED holder X disappears and B gains a claim for another key (balanced counts); only B bumps
  const copy = copyWorld('w-key-closure');
  const {live, fired} = lateHook(copy, () => bypass(copy, ['person_record_external_id', 'person_key_claim'], `
    INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES
      ('${TA(600)}','${TA(600)}','wikidata','Q43203',1,0,'tmdb','external_ids','${AT}'),('${TA(600)}','${TA(600)}','imdb_nm','nm0000600',1,0,'tmdb','external_ids','${AT}');
    DELETE FROM person_key_claim WHERE scheme='wikidata' AND value='Q43203';
    INSERT INTO person_key_claim (scheme,value,person_id,revision) VALUES ('imdb_nm','nm0000600','${TA(600)}',1);
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${TA(600)}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`));
  const {result, workDir} = await keepRun(live);
  assert.equal(fired(), true);
  assert.equal(result.evidence.fences.reconcile.afterCapture[0].movedPersons, 1, 'only B moved; the old holder did not');
  assert.ok(result.evidence.fences.reconcile.afterCapture[0].refreshed.keys >= 2);
  await replicaEqualsLive(copy, workDir);
}
{
  // (P1.1) a scope that crosses a page: 2,100 alias rows of one Person are read in pages, not in one unbounded result
  const copy = copyWorld('w-paged');
  const {live, fired} = lateHook(copy, () => bypass(copy, ['person_alias'], `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2100) INSERT INTO person_alias (person_id,kind,value,provenance_json) SELECT '${TA(600)}','name','Alias '||i,'{"source":"legacy"}' FROM n;
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${TA(600)}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`));
  const {result, workDir} = await keepRun(live);
  assert.equal(fired(), true);
  assert.ok(result.evidence.fences.reconcile.afterCapture[0].refreshed.rows.person_alias >= 2100);
  await replicaEqualsLive(copy, workDir);
}
{
  // the paged reader refuses what a provider-shaped response must never be: a page above the page size, or a cursor that does not advance
  const spec = V1.EXTRACT_TABLES.find(item => item.name === 'person_alias');
  const row = i => ({person_id: 'p', kind: 'name', value: 'v' + i});
  const fake = pages => { let at = 0; return {prepare: () => ({bind: () => ({all: async () => ({results: pages[Math.min(at++, pages.length - 1)]})})})}; };
  assert.equal((await V1.pagedRows(fake([[row(1)]]), spec, 'person_id IN (SELECT value FROM json_each(?))', ['[]'])).length, 1);
  await stop(V1.pagedRows(fake([Array.from({length: V1.PAGE_SIZE + 1}, (_, i) => row(i))]), spec, 'x', []), 'unknown_state');
  const full = Array.from({length: V1.PAGE_SIZE}, () => row(1));
  await stop(V1.pagedRows(fake([full, full]), spec, 'x', []), 'unknown_state');
  const two = await V1.pagedRows(fake([Array.from({length: V1.PAGE_SIZE}, (_, i) => row(i)), [row(99999)]]), spec, 'x', []);
  assert.equal(two.length, V1.PAGE_SIZE + 1, 'a second page is read');
}
{
  // (P1.2) a competing trusted key for B changes the reader output of the UNCHANGED holder of the same key: the stale retained observations are not reused
  const copy = copyWorld('w-competing');
  const live = firstRecursive(copy, () => bypass(copy, ['person_record_external_id', 'person_key_claim'], `
    INSERT INTO person_record_external_id (record_id,person_id,scheme,value,trusted,conflicting,source,obtained,observed_at) VALUES ('${TA(600)}','${TA(600)}','imdb_nm','nm0000999',1,0,'tmdb','external_ids','${AT}');
    DELETE FROM person_key_claim WHERE scheme='imdb_nm' AND value='nm0000999';
    INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${TA(600)}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`));
  const {result, workDir} = await keepRun(live);
  const second = result.evidence.fences.reconcile.groundingPasses[1];
  assert.ok(second.retained < second.calls && second.liveStatements > 0, JSON.stringify(result.evidence.fences.reconcile.groundingPasses));
  assert.equal(result.evidence.grounding.observed, result.evidence.grounding.attempted);
  await replicaEqualsLive(copy, workDir);
}
{
  // (P1.2) a whole-table-only change (a bump-less small table; no revision moves) still re-derives and re-judges the grounding
  const copy = copyWorld('w-whole-only');
  const live = firstRecursive(copy, () => bypass(copy, ['person_localization_source'], `INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('${TA(600)}','wikidata','Same Name','v1','{}','r1','2026-12-10T00:00:00.000Z','${AT}');`));
  const {result, workDir} = await keepRun(live);
  const log = result.evidence.fences.reconcile;
  assert.equal(log.afterGrounding[0].movedPersons + log.afterGrounding[0].movedFilms, 0);
  assert.deepEqual(log.afterGrounding[0].wholeTablesReplaced, ['person_localization_source']);
  assert.equal(log.regroundingPasses, 1);
  await replicaEqualsLive(copy, workDir);
}
{
  // terminal evidence describes the terminal replica, the initial capture is kept apart
  const copy = copyWorld('w-terminal');
  const {live} = lateHook(copy, () => bypass(copy, ['person_alias'], `INSERT INTO person_alias (person_id,kind,value,provenance_json) VALUES ('${TA(600)}','name','Late alias','{"source":"legacy"}'); INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('person','${TA(600)}',1,'${AT}') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1;`));
  const {result} = await keepRun(live);
  const e = result.evidence;
  assert.equal(e.tables.person_alias.rows, e.captureManifest.person_alias.rows + 1);
  assert.notEqual(e.tables.person_alias.sha256, e.captureManifest.person_alias.sha256);
  assert.match(e.consistency?.guarantee ?? result.consistency.guarantee, /baseline \+ causal delta/);
}

console.log('canonical-person-v1-reconcile: ok');
