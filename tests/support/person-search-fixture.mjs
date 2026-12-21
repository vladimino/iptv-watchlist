// AIR-982 S4: shared fixture of the Person search, detail and Admin route tests. The REAL migration chain (0058 canonical Person schema included), an opened Film/Person marker, the Person authority
// mode `canonical`, real Persons written through the shipped writers, and an IN-TEST derived index (schema and builder) that follows the PROVISIONAL seam of src/person-search-index-access.js. S1 delivers the real
// migration and builder; this stand-in only has to satisfy the seam, which tests/person-search-index-seam.mjs pins. Offline scratch sqlite only: no Cloudflare, no provider, no network.
import fs from 'node:fs';
import {migrated, sql} from '../prediction-d1-flow-lib.mjs';
import {d1Standin} from '../d1-standin.mjs';
import {sqliteSync} from '../sqlite-session.mjs';
import * as Store from '../../src/canonical-person-store.js';
import * as Members from '../../src/canonical-person-membership.js';
import * as Reader from '../../src/canonical-person-reader.js';
import {normalizeFilmSearchText} from '../../src/domain/film-search.js';
import {personSearchNames, truncateName} from '../../src/domain/person-search-names.js';

export const AT = '2026-12-21T10:00:00.000Z';
export const chain = migrated();
let copies = 0;
export const exec = (file, text) => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
export const rows = (file, text) => sql(file, text);
export const writeEnv = file => ({DB: d1Standin(file)});
export const q = value => (value == null ? 'NULL' : "'" + String(value).replace(/'/g, "''") + "'");

// The provisional index DDL (the seam's names). `state` is the one-row readiness marker.
export const INDEX_DDL = `
CREATE TABLE person_search_term (kind TEXT NOT NULL, term TEXT NOT NULL, person_id TEXT NOT NULL, name_id INTEGER NOT NULL, src_mask INTEGER NOT NULL, PRIMARY KEY (kind, term, person_id, name_id)) STRICT, WITHOUT ROWID;
CREATE INDEX person_search_term_by_person ON person_search_term (person_id, kind, name_id);
CREATE TABLE person_search_sort (person_id TEXT PRIMARY KEY, sort_key TEXT NOT NULL, unnamed INTEGER NOT NULL, partial INTEGER NOT NULL DEFAULT 0) STRICT, WITHOUT ROWID;
CREATE INDEX person_search_sort_order ON person_search_sort (unnamed, sort_key, person_id);
CREATE TABLE person_search_state (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL) STRICT;`;

const grams = name => { const p = Array.from(name); const out = new Set(); for (let i = 0; i + 3 <= p.length; i += 1) out.add(p.slice(i, i + 3).join('')); return [...out]; };
const tokens = name => [...new Set(name.split(' '))].slice(0, 20);

// The fixture builder's unit of one Person: a pure function of its authority read (the same S7 reader the production code uses).
export async function indexUnit(file, personId, {forceNames = null} = {}) {
  const person = await Reader.readCanonicalPerson(writeEnv(file), personId);
  if (!person.found || person.redirected) return {delete: true, personId};
  const set = personSearchNames({preferred: person.name.value, original: person.name.original, facts: [], aliases: person.aliases.map(item => item.value)}, normalizeFilmSearchText);
  const names = forceNames ? forceNames.map((text, i) => ({text, mask: 1 << (i % 4)})) : set.names;
  const termRows = [];
  names.forEach((name, nameId) => {
    termRows.push(['name', name.text, nameId, name.mask]);
    for (const g of grams(truncateName(name.text))) termRows.push(['gram', g, nameId, name.mask]);
    for (const t of tokens(name.text)) termRows.push(['token', t, nameId, name.mask]);
  });
  const sortKey = normalizeFilmSearchText(person.name.value ?? person.name.original ?? '');
  return {personId, termRows, sortKey, unnamed: sortKey ? 0 : 1, partial: set.partial ? 1 : 0};
}
export const unitSql = unit => (unit.delete ? `DELETE FROM person_search_term WHERE person_id=${q(unit.personId)};DELETE FROM person_search_sort WHERE person_id=${q(unit.personId)};`
  : `DELETE FROM person_search_term WHERE person_id=${q(unit.personId)};DELETE FROM person_search_sort WHERE person_id=${q(unit.personId)};`
  + unit.termRows.map(([kind, term, nameId, mask]) => `INSERT INTO person_search_term (kind,term,person_id,name_id,src_mask) VALUES (${q(kind)},${q(term)},${q(unit.personId)},${nameId},${mask});`).join('')
  + `INSERT INTO person_search_sort (person_id,sort_key,unnamed,partial) VALUES (${q(unit.personId)},${q(unit.sortKey)},${unit.unnamed},${unit.partial});`);
export const reindex = async (file, personIds) => { for (const id of personIds) exec(file, unitSql(await indexUnit(file, id))); };

const sourceOf = id => (id.startsWith('person:tmdb') ? 'tmdb' : id.startsWith('person:role') ? 'role' : 'letterboxd');
export const keyOf = id => (id.startsWith('person:tmdb') ? ['tmdb_person', id.split('/')[1]] : id.startsWith('person:role') ? null : ['letterboxd_person', id.split('/')[1]]);

export const canonize = file => exec(file, "UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;");
// Persons are seeded in the legacy shadow mode (the native key of an actor and a director record of one human is claimed twice until they merge); `canonize` flips the one authority switch afterwards.
export function world({canonical = false} = {}) {
  const file = chain.replace(/\.sqlite$/, '-ps' + (copies++) + '.sqlite');
  fs.copyFileSync(chain, file);
  exec(file, `
  UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
  UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
  ${canonical ? "UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;" : ''}`);
  return file;
}
// A Person with one record through the shipped writer (so keys, claims and revisions are the real ones). `aliases` are credit names of the record.
export async function seedPerson(file, id, aliases = [], {films = []} = {}) {
  const key = keyOf(id);
  exec(file, `INSERT OR IGNORE INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id)},${q(id.slice(7))},1,${q(AT)});`);
  await Store.writeRecordEvidence(writeEnv(file), {at: AT, personId: id, expectedRevision: 0, records: [{recordId: id, source: sourceOf(id),
    externalIds: key ? [{scheme: key[0], value: key[1], trusted: true, source: sourceOf(id), obtained: 'credit', observedAt: AT}] : [],
    aliases: aliases.map(value => ({value, source: sourceOf(id), type: 'credit', observedAt: AT})), credits: films}]});
}
// Cheap bulk Persons for paging (one record, one alias, no key evidence): raw rows are enough for the search and detail reads.
export function bulkPersons(file, list) {
  exec(file, list.map(([id, alias]) => `INSERT INTO person (id,role_id,contract_version,updated_at) VALUES (${q(id)},${q(id.slice(7))},1,${q(AT)});INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES (${q(id)},${q(id)},${q(sourceOf(id))},${q(AT)},${q(AT)});`
    + (alias ? `INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES (${q(id)},${q(id)},'name',${q(alias)},${q(sourceOf(id))},'credit',${q(AT)});` : '')).join('\n'));
}
export const ownerName = (file, recordId, value, at = AT) => exec(file, `INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,updated_at) VALUES (${q(recordId)},'localization','reviewed','owner',${q(value)},'owner',${q(at)});`);
export const films = (file, ids) => exec(file, 'INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ' + ids.map((id, i) => `(${q(id)},1,NULL,${q('Original ' + id)},${q(AT)})`).join(',') + ';');
export const credit = (person, record, film, role, ordinal = 0) => `INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES (${q(film)},${q(record)},${q(person)},${q(role)},'tmdb',${ordinal},NULL,NULL,${q(AT)});`;
export const rev = (file, id) => Number(rows(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='person' AND id=${q(id)}),0) r`)[0].r);
export const merge = (file, ids, mergeId = 'm:' + ids.join('+')) => Members.mergePersons(writeEnv(file), {mergeId, personIds: ids, expectedRevisions: Object.fromEntries(ids.map(id => [id, rev(file, id)])), basis: 'same_key', evidence: {note: 'fixture'}, at: AT});
export const plain = value => JSON.parse(JSON.stringify(value));

// A counting D1 view: every statement text, every row written.
export function counting(file) {
  const seen = {statements: [], written: 0};
  const stats = {read: 0, written: 0};
  return {seen, stats, env: {DB: d1Standin(file, {rowStats: stats, onQuery: text => { seen.statements.push(text); }})}};
}
