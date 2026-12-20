// Numbered apply text of the three staged Predictions P8 schema carriers (AIR-926).
//
// This module GENERATES the numbered SQL from the staged carriers, byte for byte. It writes nothing. The owner assigned
// 0084, 0085 and 0086 on 20 Dec 2026 after a complete version 83. Assignment is not an apply GO. A deploy applies nothing.
//
// Apply order, each following the previous file's version:
//   1. 0084 prediction-shadow-artifact-witness.sql     additive film_prediction_shadow_artifact
//   2. 0085 film-prediction-reconciliation-decision.sql additive G5-A decision history
//   3. 0086 prediction-recovery-canonical-owner.sql    rebuild of prediction_recovery_intent (elevated)
//
// Each numbered file is: a refusing predecessor guard, the staged carrier verbatim, and one monotonic schema_contract bump.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {migrationStatements} from './published-epg-production.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const gitBlob = bytes => createHash('sha1').update(Buffer.concat([Buffer.from('blob ' + bytes.length + '\0'), bytes])).digest('hex');

export const PACKAGE_SIZE = 3;
export const ASSIGNED_PREDECESSOR = 83;
export const ASSIGNED_NUMBERS = Object.freeze([84, 85, 86]);
export const NUMBERED_FILES = Object.freeze([
  'migrations/0084_prediction_shadow_artifact_witness.sql',
  'migrations/0085_film_prediction_reconciliation_decision.sql',
  'migrations/0086_prediction_recovery_canonical_owner.sql',
]);

export const CARRIERS = Object.freeze([
  {
    id: 'witness',
    file: 'migrations/staged/prediction-shadow-artifact-witness.sql',
    risk: 'compatible_additive',
    objects: ['film_prediction_shadow_artifact'],
    requires: ['film', 'film_prediction_pointer', 'prediction_shadow_ack'],
    note: 'empty durable snapshot-artifact witness; consume needs this table',
  },
  {
    id: 'decision',
    file: 'migrations/staged/film-prediction-reconciliation-decision.sql',
    risk: 'compatible_additive',
    objects: [
      'film_prediction_reconciliation_decision',
      'film_prediction_reconciliation_decision_no_update',
      'film_prediction_reconciliation_decision_no_delete',
      'film_prediction_reconciliation_decision_sequence',
    ],
    requires: ['film_prediction_reconciliation', 'film_prediction_version', 'film_prediction_fingerprint_generation'],
    note: 'append-only G5-A decision history; repository decisionHistory reads it',
  },
  {
    id: 'recovery',
    file: 'migrations/staged/prediction-recovery-canonical-owner.sql',
    risk: 'elevated_rebuild',
    objects: [
      'prediction_recovery_intent_next',
      'prediction_recovery_intent_one_active_canonical',
    ],
    requires: ['prediction_recovery_intent', 'prediction_recovery_cohort', 'prediction_domain_authority'],
    note: 'rebuilds prediction_recovery_intent onto (cohort_id, canonical_film_id); refuses two active aliases',
  },
]);

export function chainHead(root = ROOT) {
  const names = fs.readdirSync(path.join(root, 'migrations')).filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
  const file = names.at(-1);
  const version = Number(file.slice(0, 4));
  if (!Number.isInteger(version) || version < 1) throw new Error('chain head');
  return {version, file};
}

export function numberedHits(root = ROOT) {
  const names = fs.readdirSync(path.join(root, 'migrations')).filter(name => /^\d{4}_.*\.sql$/.test(name));
  return CARRIERS.map(carrier => {
    const hits = names.filter(name => {
      const text = fs.readFileSync(path.join(root, 'migrations', name), 'utf8');
      return carrier.objects.some(object => text.includes(object));
    });
    return {id: carrier.id, hits};
  });
}

export function carrierBytes(carrier, root = ROOT) {
  return fs.readFileSync(path.join(root, carrier.file));
}

export function carrierPin(carrier, root = ROOT) {
  const bytes = carrierBytes(carrier, root);
  return {file: carrier.file, sha256: sha256(bytes), blob: gitBlob(bytes), bytes: bytes.length};
}

export function requiredNumbers(predecessor) {
  if (!Number.isInteger(predecessor) || predecessor < 1 || predecessor > 9996) throw new Error('predecessor must be an integer');
  return CARRIERS.map((carrier, index) => ({
    id: carrier.id,
    file: carrier.file,
    predecessor: predecessor + index,
    number: predecessor + index + 1,
    padded: String(predecessor + index + 1).padStart(4, '0'),
    risk: carrier.risk,
  }));
}

function names(list) {
  return list.map(name => "'" + name + "'").join(', ');
}

export function numberedFile(carrier, number) {
  const index = CARRIERS.findIndex(item => item.id === carrier.id);
  if (index < 0) throw new Error('carrier required');
  if (number !== ASSIGNED_PREDECESSOR + index + 1) throw new Error('assigned number');
  return NUMBERED_FILES[index];
}

export function buildCandidate({carrier, predecessor, root = ROOT, numbered = false} = {}) {
  if (!carrier || !CARRIERS.some(item => item.id === carrier.id)) throw new Error('carrier required');
  if (!Number.isInteger(predecessor) || predecessor < 1 || predecessor > 9998) throw new Error('predecessor must be an integer');
  const next = predecessor + 1;
  const bytes0 = carrierBytes(carrier, root);
  const pin = {file: carrier.file, sha256: sha256(bytes0), blob: gitBlob(bytes0)};
  const header = numbered
    ? `-- Schema v${next} (AIR-926): ${carrier.note} (ADR 0245 Amendment 1).
-- GENERATED by scripts/prediction-shadow-schema-candidate.mjs from the staged carrier, byte for byte, below. The Product Owner assigned ${String(next).padStart(4, '0')} on 20 Dec 2026 after a complete version ${predecessor}. Assignment authorizes no apply.
-- It follows a complete version ${predecessor} and refuses anything else before it creates an object: the first statement inserts a schema_contract row with id 0, which the id check rejects, unless the contract is exactly version ${predecessor}, the no-downgrade trigger exists, the predecessor objects the carrier reads exist and none of the carrier objects exists. The version becomes ${next} and never goes back.
-- Risk: ${carrier.risk}. A deploy does not apply this file. Production apply is a separate owner-approved operation.
-- Carrier: ${carrier.file} ${pin.blob}.
`
    : `-- UNNUMBERED CANDIDATE. Not a migration file. Predecessor version ${predecessor} is an argument, not a reserved number.
-- Carrier ${carrier.file} (${pin.blob}), ${carrier.risk}. ${carrier.note}.
-- Refuses anything but a complete version ${predecessor} before it creates an object. The staged carrier follows verbatim.
-- Then one monotonic bump to ${next}. A deploy does not apply this text. Numbered admission and production apply stay separate.
`;
  const guard = `
INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = ${predecessor})
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN (${names(carrier.requires)})) = ${carrier.requires.length}
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN (${names(carrier.objects)}))
);
`;
  const body = '\n-- ==== carrier ' + carrier.file + ' ' + pin.blob + ' ====\n' + bytes0.toString('utf8').replace(/\s*$/, '\n');
  const bump = `
UPDATE schema_contract
SET version = ${next},
    note = 'Schema v${next}: ${carrier.note}. Follows a complete version ${predecessor}.'
WHERE id = 1 AND version = ${predecessor};
`;
  const text = header + guard + body + bump;
  const out = Buffer.from(text, 'utf8');
  return {
    id: carrier.id,
    predecessor,
    next,
    risk: carrier.risk,
    text,
    bytes: out,
    sha256: sha256(out),
    blob: gitBlob(out),
    statements: migrationStatements(text),
    carrier: pin,
  };
}

export function numberedPackagePresent(root = ROOT) {
  return NUMBERED_FILES.every(file => fs.existsSync(path.join(root, file)));
}

export function buildPackage({predecessor, root = ROOT} = {}) {
  const assigned = numberedPackagePresent(root);
  const head = predecessor == null ? (assigned ? ASSIGNED_PREDECESSOR : chainHead(root).version) : predecessor;
  if (!Number.isInteger(head) || head < 1) throw new Error('predecessor must be an integer');
  if (!assigned) {
    const hits = numberedHits(root).filter(item => item.hits.length);
    if (hits.length) throw new Error('numbered carrier already present: ' + hits.map(item => item.id + '=' + item.hits.join(',')).join('; '));
  } else if (head !== ASSIGNED_PREDECESSOR) {
    throw new Error('assigned package predecessor must be ' + ASSIGNED_PREDECESSOR);
  }
  const numbers = requiredNumbers(head);
  const candidates = CARRIERS.map((carrier, index) => buildCandidate({carrier, predecessor: head + index, root, numbered: assigned}));
  return {
    kind: assigned ? 'prediction_p8_numbered_schema_package' : 'prediction_p8_unnumbered_schema_package',
    predecessor: head,
    numbersNeeded: numbers,
    assigned,
    writesNumberedFiles: false,
    candidates,
  };
}

function usage() {
  return 'Usage: node scripts/prediction-shadow-schema-candidate.mjs [--predecessor N]\nPrints the schema package. Writes no file. After numbered admission it prints the assigned 0084-0086 texts.';
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage());
    process.exit(0);
  }
  let predecessor;
  const at = args.indexOf('--predecessor');
  if (at >= 0) predecessor = Number(args[at + 1]);
  const pack = buildPackage({predecessor});
  const head = chainHead();
  console.log(JSON.stringify({
    chainHead: head,
    predecessor: pack.predecessor,
    assigned: pack.assigned,
    writesNumberedFiles: false,
    numbersNeeded: pack.numbersNeeded,
    note: pack.assigned
      ? 'Owner assigned 0084, 0085 and 0086 on 20 Dec 2026. This process writes no file. Assignment is not an apply GO. Last numbered file on this tree is ' + head.file + '.'
      : 'Owner must assign three consecutive numbers after the live predecessor. This process assigns none. Last numbered file on this tree is ' + head.file + '.',
    candidates: pack.candidates.map(item => ({id: item.id, predecessor: item.predecessor, next: item.next, risk: item.risk, sha256: item.sha256, blob: item.blob, statements: item.statements.length, carrier: item.carrier, numberedFile: pack.assigned ? numberedFile(CARRIERS.find(carrier => carrier.id === item.id), item.next) : null})),
  }, null, 2));
}
