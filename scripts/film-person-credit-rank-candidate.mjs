// AIR-764: the unnumbered apply text of film_person_credit_record_by_rank.
//
// It writes no file and reserves no migration number. The caller passes the accepted chain head. The text is one refusing
// guard, the staged CREATE INDEX byte for byte, and one monotonic bump to predecessor+1. Numbered admission, a shared --window
// operator extension and the production apply stay separate and are not authorized here.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {migrationStatements} from './published-epg-production.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const gitBlob = bytes => createHash('sha1').update(Buffer.concat([Buffer.from('blob ' + bytes.length + '\0'), bytes])).digest('hex');

export const CARRIER_FILE = 'migrations/staged/film-person-credit-record-rank.sql';
export const INDEX = 'film_person_credit_record_by_rank';
export const TABLE = 'film_person_credit_record';
export const COLUMNS = ['film_id', 'role', 'source', 'source_ordinal', 'record_id'];
export const DDL = "CREATE INDEX film_person_credit_record_by_rank ON film_person_credit_record (film_id, role, (CASE WHEN source='legacy' THEN 0 ELSE 1 END), source_ordinal, record_id, source);";

export function chainHead(root = ROOT) {
  const names = fs.readdirSync(path.join(root, 'migrations')).filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
  const file = names.at(-1);
  const version = Number(file.slice(0, 4));
  if (!Number.isInteger(version) || version < 1) throw new Error('chain head');
  return {version, file};
}

export function numberedCarrier(root = ROOT) {
  const hits = fs.readdirSync(path.join(root, 'migrations')).filter(name => /^\d{4}_.*\.sql$/.test(name) && fs.readFileSync(path.join(root, 'migrations', name), 'utf8').includes(INDEX));
  if (hits.length > 1) throw new Error('more than one numbered rank-index file');
  if (!hits.length) return null;
  const file = hits[0];
  const bytes = fs.readFileSync(path.join(root, 'migrations', file));
  return {file, version: Number(file.slice(0, 4)), text: bytes.toString('utf8'), sha256: sha256(bytes), blob: gitBlob(bytes)};
}

export function carrierBody(root = ROOT) {
  const text = fs.readFileSync(path.join(root, CARRIER_FILE), 'utf8');
  const body = text.split('\n').filter(line => !line.startsWith('--')).join('\n').trim();
  if (body !== DDL) throw new Error('carrier drift');
  return body;
}

export function statementsOf(text) {
  return migrationStatements(text);
}

export function buildCandidate({predecessor, root = ROOT} = {}) {
  if (!Number.isInteger(predecessor) || predecessor < 1 || predecessor > 9998) throw new Error('predecessor must be an integer');
  const next = predecessor + 1;
  const body = carrierBody(root);
  const header = `-- UNNUMBERED CANDIDATE (AIR-764). Not a migration file. Predecessor version ${predecessor} is an argument, not a reserved number.
-- Refuses anything but a complete version ${predecessor} before it creates an object. No object of any type may be named ${INDEX}, and ${TABLE} must already have ${COLUMNS.join(', ')}.
-- Then the staged index, byte for byte, and one bump to ${next}. No existing row is rewritten. A deploy does not apply this text.
`;
  const guard = `
INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = ${predecessor})
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${TABLE}')
 AND (SELECT COUNT(*) FROM pragma_table_info('${TABLE}') WHERE name IN (${COLUMNS.map(name => "'" + name + "'").join(', ')})) = ${COLUMNS.length}
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = '${INDEX}')
);
`;
  const bump = `
UPDATE schema_contract
SET version = ${next},
    note = 'Schema v${next}: index ${INDEX}. No film_person_credit_record row rewritten. Follows a complete version ${predecessor}.'
WHERE id = 1 AND version = ${predecessor};
`;
  const text = header + guard + '\n' + body + '\n' + bump;
  if (/\?/.test(body) || /\?/.test(guard) || /\?/.test(bump)) throw new Error('the candidate uses no bound parameters');
  const bytes = Buffer.from(text, 'utf8');
  return {predecessor, next, text, sha256: sha256(bytes), blob: gitBlob(bytes), statements: statementsOf(text)};
}
