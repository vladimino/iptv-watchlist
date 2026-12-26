// AIR-982: the part of the D1 schema that can change a verdict of the Person search parity pass, and the rule by which a later schema keeps an earlier pass.
// Two independent proofs, both fail closed: the live definitions (a digest of sqlite_master) catch a redefinition that can change a verdict, and the migration files of the deployed commit catch a data
// write that moves no revision (the range fingerprints cannot see one). Not pinned, because they change no row and nothing needs them: a trigger that writes no table that can reach a pinned one and has
// no RAISE on such a table, and an index that is not UNIQUE and is not on a table of the search index (the reader and the operator name those with INDEXED BY).
import {many} from './film-person-authority.js';

// Every table the planner, the range fingerprints, the stray count, the structure check and the hard pins read. The operator test fails when one of those reads another table.
export const PERSON_SEARCH_PINNED_TABLES = Object.freeze(['person', 'person_redirect', 'person_record', 'person_dimension', 'person_localization_source', 'person_record_alias', 'canonical_revision',
  'canonical_person_authority', 'film_person_authority', 'person_search_term', 'person_search_sort', 'person_search_state']);
// The indexes a query names with INDEXED BY: without one the reader of an open marker answers unbuilt.
export const PERSON_SEARCH_REQUIRED_INDEXES = Object.freeze(['person_search_term_by_person', 'person_search_sort_order']);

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

// PURE. {writes, targets, attached, creates, drops} of a text, or null when it cannot be read. `writes` are the tables of data writes; `targets` adds the tables defined, altered, renamed to or named by
// ON or DROP INDEX. The table a trigger or a non-unique index (not one of the search index) is created on goes to `attached` instead (what such a trigger writes is in `writes`), and the name of the trigger or index to `creates`.
export function personSearchSqlTargets(sql) {
  const tokens = personSearchSqlTokens(sql);
  if (!tokens) return null;
  const writes = new Set(), targets = new Set(), attached = new Set(), creates = new Set();
  let drops = false, attaching = false;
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
    } else if (keyword === 'create') {
      if (['temp', 'temporary'].includes(word(at))) at += 1;
      if (word(at) !== 'trigger' && word(at) !== 'index') continue;
      at += 1;
      if (word(at) === 'if') at += 3;
      const created = qualified(tokens, at);
      if (!created) return null;
      creates.add(created.name);
      attaching = word(i + (['temp', 'temporary'].includes(word(i + 1)) ? 2 : 1));
      continue;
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
      if (keyword !== 'drop' || !['trigger', 'index', 'view'].includes(word(at))) continue;
      drops = true;
      if (word(at) !== 'index') continue;
      const dropped = qualified(tokens, at + (word(at + 1) === 'if' ? 3 : 1));
      if (!dropped) return null;
      targets.add(dropped.name);
      continue;
    }
    const found = qualified(tokens, at);
    if (!found) { if (required) return null; continue; }
    // The first ON after CREATE TRIGGER or CREATE INDEX is its header's.
    if (keyword === 'on' && attaching) {
      (attaching === 'index' && found.name.startsWith('person_search_') ? targets : attached).add(found.name);
      attaching = false;
    } else targets.add(found.name);
    if (write) writes.add(found.name);
  }
  return {writes: [...writes], targets: [...targets], attached: [...attached], creates: [...creates], drops};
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

const sha256 = async rows => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(rows))))].map(byte => byte.toString(16).padStart(2, '0')).join('');

// PURE. An index that can change no row: readable and not UNIQUE (a UNIQUE one decides what OR REPLACE and OR IGNORE leave).
function plainIndex(sql) {
  const tokens = personSearchSqlTokens(sql);
  return !!tokens && tokens[0]?.word === 'create' && tokens[1]?.word === 'index';
}

// {digest, names, fence, former}. The digest covers the definition of every pinned table, every trigger that writes one, directly or through other triggers, every trigger with RAISE on a table of
// `names`, and every index on a search index table, and every other object on a pinned table that is not a non-unique index or a readable trigger. `names` adds to the pinned tables those a write to which can reach one (through such a trigger
// or a chain of cascading foreign keys). `fence` is every trigger and every object on a pinned table, for the in-batch assertion of the marker opening. `former` is what the digest of the earlier form
// covered (every object on a pinned table and every writing trigger), with `harmless` on what this form leaves out. A trigger that cannot be read counts as writing a pinned table; a table definition
// that cannot be read throws.
export async function readPersonSearchSchemaPin(db) {
  const objects = await many(db, 'SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name');
  const tableOf = item => item.tbl_name.toLowerCase();
  const pinned = new Set(PERSON_SEARCH_PINNED_TABLES), names = new Set(pinned), writing = new Set();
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
      writing.add(item);
      names.add(tableOf(item));
    }
    grew = names.size !== before;
  }
  const covers = item => {
    if (writing.has(item)) return true;
    if (item.type === 'trigger') return names.has(tableOf(item)) && personSearchSqlTokens(item.sql).some(token => token.word === 'raise');
    return pinned.has(tableOf(item)) && !(item.type === 'index' && !tableOf(item).startsWith('person_search_') && plainIndex(item.sql));
  };
  const former = objects.filter(item => pinned.has(tableOf(item)) || writing.has(item)).map(item => ({key: personSearchTableKey(item.name), row: row(item), harmless: !covers(item)}));
  return {digest: await sha256(objects.filter(covers).map(row)), names, former,
    fence: objects.filter(item => item.type === 'trigger' || pinned.has(tableOf(item))).map(row)};
}

// A digest of the earlier form stands when it is that of the live schema without the harmless triggers and indexes that the migrations after `from` created: everything else is then as it was read, and
// nothing it covered has gone. Returns {holds, left}: `left` counts what was taken out, so what explains a difference.
export async function personSearchFormerDigest({digest, pin, from, to, migrations}) {
  const created = new Set();
  for (let version = from + 1; version <= to; version += 1) for (const key of migrations[version]?.creates ?? []) created.add(key);
  const kept = pin.former.filter(item => !(item.harmless && created.has(item.key)));
  return {holds: await sha256(kept.map(item => item.row)) === digest, left: pin.former.length - kept.length};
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

// PURE. True when every version after `from` up to `to` is a migration this code knows and none writes or redefines one of `names`. `strict` is for a pass that stored no digest, which the live
// definitions cannot judge: a trigger or index created on one of them, or a dropped one, which names no table, then refuses too.
export function personSearchSchemaMoveIsUnrelated({from, to, names, migrations, strict}) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || to < from) return false;
  const reachable = new Set([...names, ...PERSON_SEARCH_REQUIRED_INDEXES].map(personSearchTableKey));
  for (let version = from + 1; version <= to; version += 1) {
    const migration = migrations[version];
    if (!migration || !migration.targets || (strict && migration.drops) || [...migration.targets, ...(strict ? migration.attached ?? [] : [])].some(key => reachable.has(key))) return false;
  }
  return true;
}
