#!/usr/bin/env node
// AIR-951 numbered package builder (OFFLINE; reads one repository file, writes only stdout). Number 0083 was assigned to AIR-951 by the Product Owner on 16 Dec 2026 (recorded by the Controller at
// https://github.com/vladimino/iptv-watchlist/pull/1662#issuecomment-7776531359); assignment authorizes no apply and no activation. This renders the numbered migration `migrations/0083_upstream_cooldown_resource_class.sql`
// from the staged carrier `migrations/staged/upstream-cooldown-resource-class.sql`: a header, a fail-closed guard, the staged statements with comments removed byte for byte, and the monotonic version raise.
// The numbered file is that output; `tests/upstream-cooldown-resource-class-package.mjs` enforces the equality. Nothing here applies anything.
//   node scripts/upstream-cooldown-resource-class-package.mjs [--number 83] [--print]      (without --print: the pins)
import crypto from 'node:crypto';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';

export const STAGED_PATH = 'migrations/staged/upstream-cooldown-resource-class.sql';
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const gitBlob = text => crypto.createHash('sha1').update('blob ' + Buffer.byteLength(text) + '\0').update(text).digest('hex');

export const stripComments = text => text.split('\n').filter(line => !/^\s*--/.test(line)).join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';

export const NUMBER = 83;
export const ASSIGNMENT = 'https://github.com/vladimino/iptv-watchlist/pull/1662#issuecomment-7776531359';
// The legacy objects the carrier rebuilds, exactly as the applied chain defines them (migrations 0001 to 0082). The guard compares whitespace-collapsed definitions, so a same-named object whose
// definition drifted, an extra index/trigger/view attached to either table, or a leftover rebuild table stops the batch before anything changes.
export const LEGACY = {
  upstream_cooldown: "CREATE TABLE upstream_cooldown (\n scope TEXT PRIMARY KEY CHECK (scope IN ('tmdb', 'letterboxd', 'wikidata')),\n until_at INTEGER NOT NULL CHECK (until_at >= 0),\n reason TEXT NOT NULL CHECK (reason IN ('rate_limited', 'challenge', 'forbidden')),\n retry_after_s INTEGER CHECK (retry_after_s IS NULL OR retry_after_s >= 0),\n set_by TEXT NOT NULL,\n updated_at INTEGER NOT NULL CHECK (updated_at >= 0)\n)",
  upstream_cooldown_monotonic: "CREATE TRIGGER upstream_cooldown_monotonic BEFORE UPDATE ON upstream_cooldown\nWHEN NEW.until_at < OLD.until_at\nBEGIN\n SELECT RAISE(ABORT, 'upstream_cooldown_shortened');\nEND",
  upstream_cooldown_no_delete: "CREATE TRIGGER upstream_cooldown_no_delete BEFORE DELETE ON upstream_cooldown\nBEGIN\n SELECT RAISE(ABORT, 'upstream_cooldown_no_delete');\nEND",
  upstream_coordination: "CREATE TABLE upstream_coordination (\n id INTEGER PRIMARY KEY CHECK (id = 1),\n mode TEXT NOT NULL CHECK (mode IN ('off', 'observe', 'enforce')),\n revision INTEGER NOT NULL CHECK (revision >= 1),\n updated_at INTEGER NOT NULL CHECK (updated_at >= 0)\n)"
};
const collapse = text => text.replace(/\s+/g, ' ').trim();
const lit = text => "'" + collapse(text).replace(/'/g, "''") + "'";
// SQL expression: the stored definition with every whitespace run collapsed to one space (three passes of the double-space fold cover any realistic run).
const folded = name => `trim(replace(replace(replace(replace(replace(replace((SELECT sql FROM sqlite_master WHERE name = '${name}'), char(13), ' '), char(10), ' '), char(9), ' '), '  ', ' '), '  ', ' '), '  ', ' '))`;

export function buildNumbered(number = NUMBER, staged = fs.readFileSync(STAGED_PATH, 'utf8')) {
  if (!Number.isInteger(number) || number < 83) throw new Error('number_must_follow_the_applied_chain');
  const previous = number - 1;
  const header = `-- Schema v${number} (AIR-951): the Letterboxd resource-class cooldown carrier (ADR 0260, Accepted, option B; dormant).
-- The Product Owner assigned the number ${String(number).padStart(4, '0')} on 16 Dec 2026 (${ASSIGNMENT}); assignment authorizes no apply and no activation.
-- It follows a complete version ${previous}. It refuses anything else before it creates an object: the first statement inserts a schema_contract row with id 0, which the id check rejects, unless the contract
-- is exactly version ${previous}, the no-downgrade trigger exists, upstream_cooldown, both of its triggers and upstream_coordination match their legacy definitions (whitespace-collapsed), nothing else is attached
-- to either table (index, trigger, view or foreign key), and no rebuild table or resource_isolation column exists. A deploy does not apply it.
-- Applying it widens the upstream_cooldown scope CHECK by the two Letterboxd cooldown keys (rows copied unchanged, both triggers recreated) and adds upstream_coordination.resource_isolation, default 'off'. It creates no class row
-- and turns nothing on: the owner switch is a separate operation that cites a dated passive evidence report. The version becomes ${number} and never goes back.
-- The statements after the guard are migrations/staged/upstream-cooldown-resource-class.sql with comments removed, byte for byte.

`;
  const guard = `INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = ${previous})
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND ${folded('upstream_cooldown')} = ${lit(LEGACY.upstream_cooldown)}
 AND ${folded('upstream_cooldown_monotonic')} = ${lit(LEGACY.upstream_cooldown_monotonic)}
 AND ${folded('upstream_cooldown_no_delete')} = ${lit(LEGACY.upstream_cooldown_no_delete)}
 AND ${folded('upstream_coordination')} = ${lit(LEGACY.upstream_coordination)}
 AND (SELECT COUNT(*) FROM sqlite_master WHERE tbl_name = 'upstream_cooldown') = 4
 AND (SELECT COUNT(*) FROM sqlite_master WHERE tbl_name = 'upstream_coordination') = 1
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'upstream_cooldown_next')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE tbl_name NOT IN ('upstream_cooldown', 'upstream_coordination') AND (type IN ('trigger', 'view', 'index') OR sql LIKE '%REFERENCES%upstream_co%') AND (sql LIKE '%upstream_cooldown%' OR sql LIKE '%upstream_coordination%'))
 AND NOT EXISTS (SELECT 1 FROM sqlite_master m WHERE m.type = 'table' AND m.tbl_name NOT IN ('upstream_cooldown', 'upstream_coordination') AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name) f WHERE lower(f."table") IN ('upstream_cooldown', 'upstream_coordination')))
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'view' AND (sql LIKE '%upstream_cooldown%' OR sql LIKE '%upstream_coordination%'))
);
`;
  const bump = `
UPDATE schema_contract
SET version = ${number},
    note = 'Schema v${number}: Letterboxd resource-class cooldown carrier (upstream_cooldown scope CHECK widened by letterboxd:diary and letterboxd:watchlist, upstream_coordination.resource_isolation default off). Inert: no class row exists and the switch is off. Follows a complete version ${previous}.'
WHERE id = 1 AND version = ${previous};
`;
  return header + guard + '\n' + stripComments(staged) + bump;
}
export const buildDraft = buildNumbered;

export function pins(number = NUMBER) {
  const staged = fs.readFileSync(STAGED_PATH, 'utf8'), draft = buildNumbered(number, staged);
  return {number, staged: {sha256: sha256(staged), gitBlob: gitBlob(staged)}, draft: {sha256: sha256(draft), bytes: Buffer.byteLength(draft)}};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), index = args.indexOf('--number');
  const number = index >= 0 ? Number(args[index + 1]) : NUMBER;
  if (!Number.isInteger(number)) {process.stderr.write('usage: upstream-cooldown-resource-class-package.mjs --number N [--print]\n'); process.exit(2);}
  process.stdout.write(args.includes('--print') ? buildNumbered(number) : JSON.stringify(pins(number), null, 1) + '\n');
}
