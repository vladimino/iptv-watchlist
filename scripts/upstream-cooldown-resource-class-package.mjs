#!/usr/bin/env node
// AIR-951 nomination package helper (OFFLINE; reads one repository file, writes only stdout). It reserves and assigns NO number: it renders the numbered DRAFT form of the staged carrier
// `migrations/staged/upstream-cooldown-resource-class.sql` for a number the owner would assign, so the Controller can review the exact bytes and pins. The draft is the staged file with its
// comments removed, preceded by a fail-closed guard and followed by the monotonic version raise (the same shape as 0082). Nothing here is a migration file, is applied, or changes the active chain.
//   node scripts/upstream-cooldown-resource-class-package.mjs --number N [--print]      (N is the owner-assigned number; the guard requires the complete version N-1)
import crypto from 'node:crypto';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';

export const STAGED_PATH = 'migrations/staged/upstream-cooldown-resource-class.sql';
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const gitBlob = text => crypto.createHash('sha1').update('blob ' + Buffer.byteLength(text) + '\0').update(text).digest('hex');

export const stripComments = text => text.split('\n').filter(line => !/^\s*--/.test(line)).join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';

export function buildDraft(number, staged = fs.readFileSync(STAGED_PATH, 'utf8')) {
  if (!Number.isInteger(number) || number < 83) throw new Error('number_must_follow_the_applied_chain');
  const previous = number - 1;
  const guard = `INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = ${previous})
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'upstream_cooldown_monotonic')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'upstream_cooldown_no_delete')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'upstream_coordination')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'upstream_cooldown_next')
 AND (SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'upstream_cooldown') NOT LIKE '%letterboxd:diary%'
 AND (SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'upstream_coordination') NOT LIKE '%resource_isolation%'
);
`;
  const bump = `
UPDATE schema_contract
SET version = ${number},
    note = 'Schema v${number}: Letterboxd resource-class cooldown carrier (upstream_cooldown scope CHECK widened, upstream_coordination.resource_isolation default off). Inert: no class row exists and the switch is off. Follows a complete version ${previous}.'
WHERE id = 1 AND version = ${previous};
`;
  return guard + '\n' + stripComments(staged) + bump;
}

export function pins(number) {
  const staged = fs.readFileSync(STAGED_PATH, 'utf8'), draft = buildDraft(number, staged);
  return {number, staged: {sha256: sha256(staged), gitBlob: gitBlob(staged)}, draft: {sha256: sha256(draft), bytes: Buffer.byteLength(draft)}};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), index = args.indexOf('--number');
  const number = index >= 0 ? Number(args[index + 1]) : NaN;
  if (!Number.isInteger(number)) {process.stderr.write('usage: upstream-cooldown-resource-class-package.mjs --number N [--print]\n'); process.exit(2);}
  process.stdout.write(args.includes('--print') ? buildDraft(number) : JSON.stringify(pins(number), null, 1) + '\n');
}
