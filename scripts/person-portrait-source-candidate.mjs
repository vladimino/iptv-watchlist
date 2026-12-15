// AIR-898: the unnumbered apply text of person_portrait_source.
//
// It writes no file and reserves no migration number. The caller passes the accepted chain head. The text is one refusing
// guard, the staged carrier byte for byte, and one monotonic bump to predecessor+1. Numbered admission, a shared --window
// operator extension and the production apply stay separate and are not authorized here.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {migrationStatements} from './published-epg-production.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const gitBlob = bytes => createHash('sha1').update(Buffer.concat([Buffer.from('blob ' + bytes.length + '\0'), bytes])).digest('hex');

export const CARRIER_FILE = 'migrations/staged/person-portrait-source.sql';
export const TABLE = 'person_portrait_source';
export const INDEX = 'person_portrait_source_by_person';
export const TRIGGERS = [
  'person_portrait_source_marker_insert',
  'person_portrait_source_marker_update',
  'person_portrait_source_marker_delete',
  'person_portrait_source_membership_insert',
  'person_portrait_source_membership_update',
  'person_portrait_source_immutable',
];

export function chainHead(root = ROOT) {
  const names = fs.readdirSync(path.join(root, 'migrations')).filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
  const file = names.at(-1);
  const version = Number(file.slice(0, 4));
  if (!Number.isInteger(version) || version < 1) throw new Error('chain head');
  return {version, file};
}

export function numberedCarrier(root = ROOT) {
  const hits = fs.readdirSync(path.join(root, 'migrations')).filter(name => /^\d{4}_.*\.sql$/.test(name) && fs.readFileSync(path.join(root, 'migrations', name), 'utf8').includes('CREATE TABLE ' + TABLE));
  if (hits.length > 1) throw new Error('more than one numbered portrait-source file');
  if (!hits.length) return null;
  const file = hits[0];
  const bytes = fs.readFileSync(path.join(root, 'migrations', file));
  return {file, version: Number(file.slice(0, 4)), text: bytes.toString('utf8'), sha256: sha256(bytes), blob: gitBlob(bytes)};
}

export function carrierBody(root = ROOT) {
  const text = fs.readFileSync(path.join(root, CARRIER_FILE), 'utf8');
  const body = text.split('\n').filter(line => !line.startsWith('--')).join('\n').trim();
  if (!body.includes('CREATE TABLE ' + TABLE)) throw new Error('carrier drift');
  if (TRIGGERS.some(name => !body.includes(name))) throw new Error('carrier drift: trigger set');
  return body;
}

export function statementsOf(text) {
  return migrationStatements(text);
}

export function buildCandidate({predecessor, root = ROOT} = {}) {
  if (!Number.isInteger(predecessor) || predecessor < 1 || predecessor > 9998) throw new Error('predecessor must be an integer');
  const next = predecessor + 1;
  const body = carrierBody(root);
  const header = `-- UNNUMBERED CANDIDATE (AIR-898). Not a migration file. Predecessor version ${predecessor} is an argument, not a reserved number.
-- Refuses anything but a complete version ${predecessor} before it creates an object. ${TABLE}, ${INDEX} and the six triggers must be absent.
-- Then the staged carrier, byte for byte, and one bump to ${next}. No existing row is rewritten. A deploy does not apply this text.
`;
  const guard = `
INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = ${predecessor})
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'person')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'person_record')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'film_person_authority')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = '${TABLE}')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = '${INDEX}')
);
`;
  const bump = `
UPDATE schema_contract
SET version = ${next},
    note = 'Schema v${next}: empty STRICT ${TABLE}, ${INDEX} and six triggers. No existing row rewritten. Follows a complete version ${predecessor}.'
WHERE id = 1 AND version = ${predecessor};
`;
  const text = header + guard + '\n' + body + '\n' + bump;
  if (/\?/.test(body) || /\?/.test(guard) || /\?/.test(bump)) throw new Error('the candidate uses no bound parameters');
  const bytes = Buffer.from(text, 'utf8');
  return {predecessor, next, text, sha256: sha256(bytes), blob: gitBlob(bytes), statements: statementsOf(text)};
}
