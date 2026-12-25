// AIR-982: the part of the D1 schema that can change a verdict of the Person search parity pass, and the rule by which a later schema keeps an earlier pass.
// Two independent proofs, both fail closed: the live definitions (a digest of sqlite_master) catch any redefinition, and the migration files of the deployed commit catch a data write that moves no
// revision (the range fingerprints cannot see one).
import {many} from './film-person-authority.js';

// Every table the planner, the range fingerprints, the stray count, the structure check and the hard pins read. The operator test fails when one of those reads another table.
export const PERSON_SEARCH_PINNED_TABLES = Object.freeze(['person', 'person_redirect', 'person_record', 'person_dimension', 'person_localization_source', 'person_record_alias', 'canonical_revision',
  'canonical_person_authority', 'film_person_authority', 'person_search_term', 'person_search_sort', 'person_search_state']);

// PURE. SQL as tokens: comments and spacing dropped, `word` for a bare word, `name` for a quoted identifier or string, `mark` for anything else. Null when a quote or comment does not close.
const TOKEN = /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z0-9_$\u0080-\uffff]+|./gy;
export function personSearchSqlTokens(sql) {
  const tokens = [];
  const text = String(sql ?? '');
  for (const {0: part, index} of text.matchAll(TOKEN)) {
    if (/^(\s|--|\/\*)/.test(part)) continue;
    if (part.length === 1 && ('\'"`['.includes(part) || (part === '/' && text[index + 1] === '*'))) return null;
    if ('\'"`['.includes(part[0])) tokens.push({name: (part[0] === '[' ? part.slice(1, -1) : part.slice(1, -1).replaceAll(part[0] + part[0], part[0])).toLowerCase()});
    else if (/^[A-Za-z0-9_$\u0080-\uffff]/.test(part)) tokens.push({word: part.toLowerCase()});
    else tokens.push({mark: part});
  }
  return tokens;
}

const nameOf = token => token?.word ?? token?.name;
// `[schema .] name` at `at`, or null.
function qualified(tokens, at) {
  if (tokens[at + 1]?.mark === '.') at += 2;
  const name = nameOf(tokens[at]);
  return name === undefined ? null : {name, next: at + 1};
}
// What follows UPDATE where it writes no table: an upsert's SET, a trigger's event, a foreign key action.
const NOT_A_TABLE = new Set(['set', 'of', 'on', 'cascade', 'restrict', 'no']);

// PURE. {writes, targets, drops} of a text, or null when it cannot be read. `writes` are the tables of data writes; `targets` adds the tables defined, altered, renamed to or named by ON.
export function personSearchSqlTargets(sql) {
  const tokens = personSearchSqlTokens(sql);
  if (!tokens) return null;
  const writes = new Set(), targets = new Set();
  let drops = false;
  const word = at => tokens[at]?.word;
  for (let i = 0; i < tokens.length; i += 1) {
    const keyword = word(i);
    let at = i + 1, write = false, required = true;
    if (keyword === 'insert' || keyword === 'update') {
      if (word(at) === 'or') at += 2;
      if (keyword === 'insert') { if (word(at) !== 'into') continue; at += 1; } else if (NOT_A_TABLE.has(word(at))) continue;
      write = true;
    } else if (keyword === 'replace' || keyword === 'delete') {
      if (word(at) !== (keyword === 'replace' ? 'into' : 'from')) continue;
      at += 1;
      write = true;
    } else if (keyword === 'table') {
      if (word(at) === 'if') at += word(at + 1) === 'not' ? 3 : 2;
    } else if (keyword === 'rename') {
      if (word(at) !== 'to') continue;
      at += 1;
    } else if (keyword === 'on') {
      // Also a join condition or a conflict clause: those name no table to change, and may name none at all.
      if (['delete', 'update', 'conflict'].includes(word(at))) continue;
      required = false;
    } else {
      if (keyword === 'drop' && ['trigger', 'index', 'view'].includes(word(at))) drops = true;
      continue;
    }
    const found = qualified(tokens, at);
    if (!found) { if (required) return null; continue; }
    targets.add(found.name);
    if (write) writes.add(found.name);
  }
  return {writes: [...writes], targets: [...targets], drops};
}

// PURE. The parents whose rows, deleted or updated, change rows of the table of this definition (ON DELETE or ON UPDATE CASCADE, SET NULL, SET DEFAULT). Null when it cannot be read.
function cascadingParents(sql) {
  const tokens = personSearchSqlTokens(sql);
  if (!tokens) return null;
  const parents = [];
  const word = at => tokens[at]?.word;
  for (let i = 0; i < tokens.length; i += 1) {
    if (word(i) !== 'references') continue;
    const parent = qualified(tokens, i + 1);
    if (!parent) return null;
    let at = parent.next;
    if (tokens[at]?.mark === '(') { while (at < tokens.length && tokens[at].mark !== ')') at += 1; at += 1; }
    // The clauses of a foreign key, in any order and number.
    for (;;) {
      if (word(at) === 'on') {
        const action = word(at + 2);
        if (action === 'cascade' || action === 'set') parents.push(parent.name);
        at += action === 'set' || action === 'no' ? 4 : 3;
      } else if (word(at) === 'match' || word(at) === 'initially') at += 2;
      else if (word(at) === 'not' || word(at) === 'deferrable') at += 1;
      else break;
    }
  }
  return parents;
}

// {digest, names, fence}. The digest covers every object ON a pinned table and every trigger that writes one, directly or through other triggers. `names` adds the tables a write to which can reach
// a pinned table (through such a trigger or a chain of cascading foreign keys). `fence` is every trigger and every object on a pinned table, for the in-batch assertion of the marker opening.
// A trigger that cannot be read counts as writing a pinned table; a table definition that cannot be read throws.
export async function readPersonSearchSchemaPin(db) {
  const objects = await many(db, 'SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name');
  const tableOf = item => item.tbl_name.toLowerCase();
  const pinned = new Set(PERSON_SEARCH_PINNED_TABLES), names = new Set(pinned), covered = new Set(objects.filter(item => pinned.has(tableOf(item))));
  const row = item => [item.type, item.name, item.tbl_name, item.sql];
  for (let grew = true; grew;) {
    const before = names.size;
    for (const item of objects) {
      if (item.type === 'table' && names.has(tableOf(item))) {
        const parents = cascadingParents(item.sql);
        if (!parents) throw new Error('person_search_schema_unreadable');
        for (const parent of parents) names.add(parent);
      }
      if (item.type !== 'trigger') continue;
      const read = personSearchSqlTargets(item.sql);
      if (read && !read.writes.some(table => names.has(table))) continue;
      covered.add(item);
      names.add(tableOf(item));
    }
    grew = names.size !== before;
  }
  const text = JSON.stringify(objects.filter(item => covered.has(item)).map(row));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return {digest: [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join(''), names,
    fence: objects.filter(item => item.type === 'trigger' || pinned.has(tableOf(item))).map(row)};
}

// The same set as `fence`, unchanged: as many objects as read, and each of them there as read.
const FENCED = "(m.type='trigger' OR lower(m.tbl_name) IN (SELECT value FROM json_each(?)))";
export const personSearchSchemaAssertion = pin => ({
  condition: '(SELECT COUNT(*) FROM sqlite_master m WHERE ' + FENCED + ')=? AND (SELECT COUNT(*) FROM sqlite_master m WHERE (m.type,m.name,m.tbl_name,ifnull(m.sql,\'\')) IN (SELECT json_extract(value,\'$[0]\'),json_extract(value,\'$[1]\'),json_extract(value,\'$[2]\'),ifnull(json_extract(value,\'$[3]\'),\'\') FROM json_each(?)))=?',
  params: [JSON.stringify(PERSON_SEARCH_PINNED_TABLES), pin.fence.length, JSON.stringify(pin.fence), pin.fence.length],
});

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
    if (!migration || !migration.targets || (strict && migration.drops) || migration.targets.some(key => reachable.has(key))) return false;
  }
  return true;
}
