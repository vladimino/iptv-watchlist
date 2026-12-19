import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/canonical-person-store.js';
import * as Members from '../src/canonical-person-membership.js';
import {compareStoredCreditsBasis, recordBackedCredits, rawRecordCredits, currentHolders} from '../src/prediction-model-input.js';
import {basisSql, BASIS_SCALARS} from '../src/film-prediction-selection.js';

const AT = '2026-12-19T10:00:00.000Z';
const TA = 'person:tmdb_actor/190', TD = 'person:tmdb_director/190', LA = 'person:actor/ada', TB = 'person:tmdb_actor/191';
const FILM = 'film:tmdb:1';
const exec = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (r.status !== 0) throw new Error(r.stderr); };
const chain = migrated();
exec(chain, `
UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('${FILM}',1,'tmdb:1','${AT}');
INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${TA}','tmdb_actor/190',1,'${AT}'),('${TD}','tmdb_director/190',1,'${AT}'),('${LA}','actor/ada',1,'${AT}'),('${TB}','tmdb_actor/191',1,'${AT}');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${FILM}','tmdb','1',1,0,NULL);
`);
let copies = 0;
const copyOf = file => { const target = file.replace(/\.sqlite$/, '-e' + (copies++) + '.sqlite'); fs.copyFileSync(file, target); return target; };
const envOf = file => ({DB: d1Standin(file)});
const rev = (file, kind, id) => Number(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='${kind}' AND id='${id}'),0) r`)[0].r);
const evidence = (scheme, value, source, obtained = 'credit') => ({scheme, value, trusted: true, source, obtained, observedAt: AT});
const bridge = source => evidence('imdb_nm', 'nm0000001', source, 'external_ids');
const credit = (role, ordinal) => ({filmId: FILM, role, source: 'legacy', sourceOrdinal: ordinal, observedAt: AT});
const write = (file, personId, source, scheme, value, credits, extra = []) => Store.writeRecordEvidence(envOf(file), {personId, expectedRevision: rev(file, 'person', personId), at: AT, records: [{recordId: personId, source, externalIds: [evidence(scheme, value, source), ...extra], aliases: [], credits}]});
const legacyRows = file => sql(file, `SELECT role,record_id,source_ordinal FROM film_person_credit_record WHERE film_id='${FILM}' AND source='legacy' ORDER BY role,source_ordinal`);
const signatureOf = file => legacyRows(file).map(row => row.role + ':' + row.record_id).join('|');
const present = signature => ({state: 'present', signature});

const world = async (file, withBridge) => {
await write(file, TA, 'tmdb', 'tmdb_person', '190', [credit('actor', 0)], (withBridge ? [bridge('tmdb')] : []));
await write(file, TD, 'tmdb', 'tmdb_person', '190', [credit('director', 0)]);
await write(file, LA, 'letterboxd', 'letterboxd_person', 'ada', [credit('actor', 1)], (withBridge ? [bridge('letterboxd')] : []));
await write(file, TB, 'tmdb', 'tmdb_person', '191', [credit('actor', 2)]);
exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;");
};
const plain = copyOf(chain);
await world(chain, true);
await world(plain, false);
const SIG = signatureOf(chain);
assert.equal(SIG, `actor:${TA}|actor:${LA}|actor:${TB}|director:${TD}`, 'the format the legacy reader writes: role lexically, then ordinal');
const compare = (file, stored = present(SIG), options) => compareStoredCreditsBasis(envOf(file), FILM, stored, options);
const same = {status: 'same', reason: null};


// AIR-764 G8 slice 2: (A) the P5 SQL prefilter gives no false same or changed for either basis owner when a credits state is not proven; (B) record-backed credits tokens keep the v1 grammar and stay compatible across merge, split and rollback.

// ---- A. the prefilter predicates, both basis owners (version `b` and generation `gb`), evaluated in sqlite -------------------------------------------------------------------------------------------------------------
{
  const cols = [...BASIS_SCALARS.flatMap(n => [n + '_state', n + '_digest']), 'original_title_state', 'original_title', 'credits_state', 'credits_signature'];
  const ddl = alias => `CREATE TABLE ${alias} (id INTEGER, basis_version INTEGER, ${cols.map(c => c + ' TEXT').join(', ')});`;
  const row = (credits, sig) => [...BASIS_SCALARS.flatMap(n => [`'present'`, `'${n}d'`]), `'present'`, `'T'`, credits === null ? 'NULL' : `'${credits}'`, sig === null ? 'NULL' : `'${sig}'`].join(',');
  const file = copyOf(chain).replace(/\.sqlite$/, '-p5.sqlite');
  const states = [['present', 'actor:a'], ['present', 'actor:b'], ['missing', null], ['unknown', null], [null, null]];
  const verdicts = {};
  const sqls = basisSql();
  for (const [owner, alias] of [['version', 'b'], ['generation', 'gb']]) {
    let statements = `CREATE TABLE ${alias} (id INTEGER, basis_version INTEGER, ${cols.map(c => c + ' TEXT').join(', ')});CREATE TABLE cb (film_id TEXT, basis_version INTEGER, ${cols.map(c => c + ' TEXT').join(', ')});`;
    let n = 0;
    for (const stored of states) for (const current of states) { n++; statements += `INSERT INTO ${alias} VALUES (${n},1,${row(...stored)});INSERT INTO cb VALUES ('f${n}',1,${row(...current)});`; }
    fs.writeFileSync(file + '.' + owner + '.sql', statements);
    exec(file, 'DROP TABLE IF EXISTS ' + alias + ';DROP TABLE IF EXISTS cb;');
    exec(file, statements);
    const out = sql(file, `SELECT ${alias}.id AS id, (${sqls[owner].same}) AS same, (${sqls[owner].changed}) AS changed FROM ${alias} JOIN cb ON cb.film_id='f'||${alias}.id`);
    n = 0;
    for (const stored of states) for (const current of states) {
      n++;
      const r = out.find(x => Number(x.id) === n);
      const proven = ['present', 'missing'].includes(stored[0]) && ['present', 'missing'].includes(current[0]);
      const truth = !proven ? null : stored[0] !== current[0] ? 'changed' : stored[0] === 'missing' ? 'same' : stored[1] === current[1] ? 'same' : 'changed';
      const got = Number(r.same) === 1 ? 'same' : Number(r.changed) === 1 ? 'changed' : null;
      assert.equal(got, truth, `${owner}: stored ${stored} current ${current}`);
      if (!proven) assert.equal(got, null, `${owner}: an unproven credits state is neither same nor changed (a candidate for the residual proof)`);
    }
    exec(file, 'DROP TABLE ' + alias + ';DROP TABLE cb;');
  }
  fs.rmSync(file, {force: true});
  for (const owner of ['version', 'generation']) fs.rmSync(file + '.' + owner + '.sql', {force: true});
}

// ---- B. record-backed tokens ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
const db = file => d1Standin(file);
const recordBacked = async file => { const handle = db(file); const raw = await rawRecordCredits(handle, FILM, 100); return {raw, basis: recordBackedCredits(raw, await currentHolders(handle, raw.map(r => r.holder)))}; };
{
  const file = copyOf(chain);
  const {basis: S0} = await recordBacked(file);
  assert.equal(S0.signature, SIG, 'with no duplicate human the record-backed signature equals the legacy v1 signature');
  const members = new Set(sql(file, 'SELECT record_id FROM person_record').map(r => r.record_id));
  for (const token of S0.signature.split('|')) assert.ok(members.has(token.slice(token.indexOf(':') + 1)), 'every token is a permanent record id, never a holder id');
  assert.deepEqual(await compare(file, S0), same);
  // a bridge merge of two actor records: S0 stays proven same; the NEW record-backed signature drops the duplicate record
  await Members.mergePersons(envOf(file), {mergeId: 'm:rb', personIds: [TA, TD, LA], expectedRevisions: {[TA]: rev(file, 'person', TA), [TD]: rev(file, 'person', TD), [LA]: rev(file, 'person', LA)}, basis: 'external_bridge', evidence: {note: 'fixture'}, at: AT});
  assert.deepEqual(await compare(file, S0), same, 'a record token written before the merge is compatible after it');
  const {basis: S1} = await recordBacked(file);
  assert.equal(S1.signature, `actor:${TA}|actor:${TB}|director:${TD}`, 'the duplicate record of the same human collapses to the record that won');
  assert.deepEqual(await compare(file, S1), same);
  // rollback: the legacy reader compares record ids as strings; a collapsed duplicate differs from the stored legacy signature (a refresh, never a false same), and the canonical comparator still proves identity regrouping
  assert.notEqual(S1.signature, SIG, 'legacy string equality sees the collapse as a difference: the safe direction (a spurious refresh at worst)');
  assert.deepEqual(await compare(file, present(SIG)), same, 'a legacy-written token stays interpretable by record identity after the merge');
  // split back: the stored S1 lacks the record that is a distinct holder again: a proven change, never same
  await Members.splitPerson(envOf(file), {splitId: 's:rb', personId: TA, expectedRevision: rev(file, 'person', TA), separate: [LA], reverts: 'm:rb', at: AT});
  const afterSplit = await compare(file, S1);
  const holderOfLA = sql(file, `SELECT person_id FROM person_record WHERE record_id='${LA}'`)[0].person_id;
  assert.deepEqual([afterSplit.status, afterSplit.detail.actor.added], ['changed', [holderOfLA]]);
  assert.deepEqual(await compare(file, S0), same, 'the pre-merge signature is same again after the split');
  // the writer never needs a holder id: record tokens of a legacy-mode rollback are the film_person_credit person ids by construction (0058: record_id = legacy person id)
  assert.equal(S0.signature, signatureOf(file));
  fs.rmSync(file, {force: true});
}
console.log('prediction-credits-record-basis: ok');
