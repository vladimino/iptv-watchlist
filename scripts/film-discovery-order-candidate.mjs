// AIR-944 (ADR 0257): the unnumbered apply text of the Film discovery-order columns.
//
// It writes no file and reserves no migration number. The caller passes the accepted chain head. The text is one refusing
// guard, the staged carrier byte for byte, and one monotonic bump to predecessor+1. Numbered admission, the shared --window
// operator and the production apply stay separate and are not authorized here.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {FILM_DISCOVERY_ORDER_DDL} from '../src/film-discovery-order.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const gitBlob = bytes => createHash('sha1').update(Buffer.concat([Buffer.from('blob ' + bytes.length + '\0'), bytes])).digest('hex');

export const CARRIER_FILE = 'migrations/staged/film-discovery-order.sql';
export const COLUMNS = ['discovered_at_ms', 'discovery_source', 'discovery_generation', 'discovery_programme_run_id', 'discovery_proof_digest'];
export const INDEX_NAME = 'film_discovery_order';

export function chainHead(root = ROOT) {
  const names = fs.readdirSync(path.join(root, 'migrations')).filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
  const file = names.at(-1);
  const version = Number(file.slice(0, 4));
  if (!Number.isInteger(version) || version < 1) throw new Error('chain head');
  return {version, file};
}

export function numberedCarrier(root = ROOT) {
  const hits = fs.readdirSync(path.join(root, 'migrations')).filter(name => /^\d{4}_.*\.sql$/.test(name) && fs.readFileSync(path.join(root, 'migrations', name), 'utf8').includes(INDEX_NAME));
  if (hits.length > 1) throw new Error('more than one numbered discovery-order file');
  if (!hits.length) return null;
  const file = hits[0];
  const bytes = fs.readFileSync(path.join(root, 'migrations', file));
  return {file, version: Number(file.slice(0, 4)), text: bytes.toString('utf8'), sha256: sha256(bytes), blob: gitBlob(bytes)};
}

export function carrierBody(root = ROOT) {
  const text = fs.readFileSync(path.join(root, CARRIER_FILE), 'utf8');
  const body = text.split('\n').filter(line => !line.startsWith('--')).join('\n').trim();
  if (body !== FILM_DISCOVERY_ORDER_DDL) throw new Error('carrier drift: staged SQL is not FILM_DISCOVERY_ORDER_DDL');
  return body;
}

export function statementsOf(text) {
  return text.split('\n').filter(line => !line.startsWith('--')).join('\n').split(';').map(part => part.trim()).filter(Boolean);
}

export function buildCandidate({predecessor, root = ROOT} = {}) {
  if (!Number.isInteger(predecessor) || predecessor < 1 || predecessor > 9998) throw new Error('predecessor must be an integer');
  const next = predecessor + 1;
  const body = carrierBody(root);
  const names = COLUMNS.map(name => "'" + name + "'").join(', ');
  const header = `-- UNNUMBERED CANDIDATE (AIR-944). Not a migration file. Predecessor version ${predecessor} is an argument, not a reserved number.
-- Refuses anything but a complete version ${predecessor} before it changes film. The five columns and ${INDEX_NAME} must be absent.
-- Then the staged carrier, byte for byte, and one bump to ${next}. No film row is rewritten. A deploy does not apply this text.
`;
  const guard = `
INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = ${predecessor})
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film')
 AND (SELECT COUNT(*) FROM pragma_table_info('film') WHERE name IN (${names})) = 0
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = '${INDEX_NAME}')
);
`;
  const bump = `
UPDATE schema_contract
SET version = ${next},
    note = 'Schema v${next}: nullable film discovery-order columns and ${INDEX_NAME}. No film row rewritten. Follows a complete version ${predecessor}.'
WHERE id = 1 AND version = ${predecessor};
`;
  const text = header + guard + '\n' + body + '\n' + bump;
  if (/\?/.test(body) || /\?/.test(guard) || /\?/.test(bump)) throw new Error('the candidate uses no bound parameters');
  const bytes = Buffer.from(text, 'utf8');
  return {predecessor, next, text, sha256: sha256(bytes), blob: gitBlob(bytes), statements: statementsOf(text)};
}

const norm = text => String(text || '').replace(/\s+/g, ' ').trim();

// Exact readback against the carrier text. A missing digest is a gap, not a match. This is the offline check; it is not an apply operator.
export function acceptanceGaps(readback, {predecessor, body}) {
  if (!readback) return ['readback_unreadable'];
  const gaps = [];
  if (typeof readback.rowDigest !== 'string' || !/^[0-9a-f]{64}$/.test(readback.rowDigest)) gaps.push('row_digest_missing');
  if (typeof readback.beforeDigest !== 'string' || !/^[0-9a-f]{64}$/.test(readback.beforeDigest)) gaps.push('before_digest_missing');
  if (readback.version !== predecessor + 1) gaps.push('version');
  const alters = statementsOf(body).filter(part => part.startsWith('ALTER TABLE film ADD COLUMN '));
  const index = statementsOf(body).find(part => part.startsWith('CREATE INDEX'));
  for (const alter of alters) {
    const column = alter.slice('ALTER TABLE film ADD COLUMN '.length);
    const name = column.split(' ')[0];
    if (!norm(readback.filmSql).includes(norm(column))) gaps.push('column_sql:' + name);
    const info = (readback.columns || []).find(row => row.name === name);
    if (!info || info.notnull !== 0 || info.pk !== 0 || info.dflt_value != null) gaps.push('column_nullable:' + name);
  }
  if (norm(readback.indexSql) !== norm(index)) gaps.push('index_sql');
  if (readback.otherDigest !== readback.beforeOtherDigest) gaps.push('other_objects');
  if (readback.preserved !== true) gaps.push('existing_rows');
  if (readback.newValuesNull !== true) gaps.push('new_values');
  return gaps;
}
