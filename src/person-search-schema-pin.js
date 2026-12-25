// AIR-982: the part of the D1 schema that can change a verdict of the Person search parity pass, and the rule by which a later schema keeps an earlier pass.
// Two independent proofs, both fail closed: the live definitions (a digest of sqlite_master) catch any redefinition, and the migration files of the deployed commit catch a data write that moves no
// revision (the range fingerprints cannot see one).
import {many} from './film-person-authority.js';

// Every table the planner, the range fingerprints, the stray count, the structure check and the hard pins read. The operator test fails when one of those reads another table.
export const PERSON_SEARCH_PINNED_TABLES = Object.freeze(['person', 'person_redirect', 'person_record', 'person_dimension', 'person_localization_source', 'person_record_alias', 'canonical_revision',
  'canonical_person_authority', 'film_person_authority', 'person_search_term', 'person_search_sort', 'person_search_state']);

const WRITE = /\b(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update(?:\s+or\s+\w+)?|delete\s+from)\s+["'`[]?(\w+)/gi;
const CASCADE = /\breferences\s+["'`[]?(\w+)["'`\]]?\s*(?:\([^)]*\))?\s*on\s+(?:delete|update)\s+(?:cascade|set)\b/gi;
const found = (pattern, sql) => [...String(sql ?? '').matchAll(pattern)].map(match => match[1].toLowerCase());

// {digest, names}. The digest covers every object ON a pinned table and every trigger that writes one, directly or through other triggers. `names` adds the tables a write to which can reach a pinned
// table (through such a trigger or a cascading foreign key).
export async function readPersonSearchSchemaPin(db) {
  const objects = await many(db, 'SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name');
  const pinned = new Set(PERSON_SEARCH_PINNED_TABLES), names = new Set(pinned), covered = new Set(objects.filter(item => pinned.has(item.tbl_name)));
  for (const item of covered) if (item.type === 'table') for (const parent of found(CASCADE, item.sql)) names.add(parent);
  for (let grew = true; grew;) {
    grew = false;
    for (const item of objects) {
      if (item.type !== 'trigger' || !found(WRITE, item.sql).some(table => names.has(table))) continue;
      covered.add(item);
      if (!names.has(item.tbl_name)) { names.add(item.tbl_name); grew = true; }
    }
  }
  const text = JSON.stringify(objects.filter(item => covered.has(item)).map(item => [item.type, item.name, item.tbl_name, item.sql]));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return {digest: [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join(''), names};
}

// PURE. How a migration's table is carried into the Worker bundle: a short key (FNV-1a), so the bundle names no table that no code of it uses. A collision can only end a pass.
export function personSearchTableKey(name) {
  let hash = 0x811c9dc5;
  for (const char of name.toLowerCase()) hash = Math.imul(hash ^ char.codePointAt(0), 0x01000193) >>> 0;
  return hash.toString(36);
}

// PURE. True when every version after `from` up to `to` is a migration this code knows and none writes or redefines one of `names`. `strict` is for a pass that stored no digest: a dropped index or
// trigger, which names no table, then refuses too.
export function personSearchSchemaMoveIsUnrelated({from, to, names, migrations, strict}) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || to < from) return false;
  const reachable = new Set([...names].map(personSearchTableKey));
  for (let version = from + 1; version <= to; version += 1) {
    const migration = migrations[version];
    if (!migration || (strict && migration.drops) || migration.targets.some(key => reachable.has(key))) return false;
  }
  return true;
}
