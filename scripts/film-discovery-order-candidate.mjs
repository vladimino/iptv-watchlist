// AIR-944 (ADR 0257): the unnumbered apply candidate of the Film discovery-order columns.
//
// It writes no file and reserves no migration number. 0077 belongs to AIR-946. The caller passes the actual predecessor version
// (the accepted chain head at admission). The generated text is the same shape as a numbered file: one refusing guard, the staged
// carrier byte for byte, and one monotonic bump to predecessor+1. Until the owner assigns that next number, the text stays in memory.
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

export function carrierBody(root = ROOT) {
  const text = fs.readFileSync(path.join(root, CARRIER_FILE), 'utf8');
  const body = text.split('\n').filter(line => !line.startsWith('--')).join('\n').trim();
  if (body !== FILM_DISCOVERY_ORDER_DDL) throw new Error('carrier drift: staged SQL is not FILM_DISCOVERY_ORDER_DDL');
  return body;
}

export function buildCandidate({predecessor, root = ROOT} = {}) {
  if (!Number.isInteger(predecessor) || predecessor < 1 || predecessor > 9998) throw new Error('predecessor must be an integer');
  const next = predecessor + 1;
  const body = carrierBody(root);
  const names = COLUMNS.map(name => "'" + name + "'").join(', ');
  const header = `-- UNNUMBERED CANDIDATE (AIR-944). Not a migration file. Predecessor version ${predecessor} is an argument, not a reserved number.
-- Refuses anything but a complete version ${predecessor} before it changes film. The five columns and ${INDEX_NAME} must be absent.
-- Then the staged carrier, byte for byte, and one bump to ${next}. No row is rewritten. A deploy does not apply this text.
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
    note = 'Schema v${next}: nullable film discovery-order columns and ${INDEX_NAME}. No row rewritten. Follows a complete version ${predecessor}.'
WHERE id = 1 AND version = ${predecessor};
`;
  const text = header + guard + '\n' + body + '\n' + bump;
  if (/\?/.test(text)) throw new Error('the candidate uses no bound parameters');
  const bytes = Buffer.from(text, 'utf8');
  return {predecessor, next, text, sha256: sha256(bytes), blob: gitBlob(bytes), statements: statementsOf(text)};
}

export function statementsOf(text) {
  return text.split('\n').filter(line => !line.startsWith('--')).join('\n').split(';').map(part => part.trim()).filter(Boolean);
}

export function filmDigest(rows) {
  return sha256(JSON.stringify(rows));
}

// before/after are {version, columns, index, digest}. A null after is an unreadable readback.
export function decideOutcome({transport, before, after}) {
  if (transport !== 'ok' && transport !== 'rejected' && transport !== 'lost_response') throw new Error('transport');
  if (!after) return {landing: 'unknown', stop: 'readback_unreadable'};
  const sameRows = before.digest === after.digest;
  const ready = after.columns === COLUMNS.length && after.index === true;
  const untouched = after.version === before.version && after.columns === 0 && after.index === false && sameRows;
  if (before.version + 1 === after.version && before.columns === 0 && !before.index && ready && sameRows) {
    if (transport === 'rejected') return {landing: 'unknown', stop: 'rejected_but_landed'};
    return {landing: 'landed', stop: null};
  }
  if (untouched) return {landing: 'not_landed', stop: transport === 'rejected' ? 'statement_failed' : 'lost_response_not_landed'};
  return {landing: 'unknown', stop: sameRows ? 'partial_or_mismatch' : 'rows_changed'};
}
