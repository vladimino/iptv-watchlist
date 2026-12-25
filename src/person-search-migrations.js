// AIR-982: what each numbered migration of this checkout writes or redefines, so a parity pass of the Person search operator ends only for a migration that can affect its verdicts. Read from the
// files, never maintained by hand. Node only: scripts/bundle-scope.mjs puts the result into the Worker bundle as a literal, so a deployed Worker knows exactly the migrations of its own commit.
import fs from 'node:fs';
import {personSearchTableKey} from './person-search-schema-pin.js';

// Comments out, quoted text kept (a quoted name can be a table name; keeping a literal only ends a pass too often).
const withoutComments = sql => sql.replace(/('(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\])|--[^\n]*|\/\*[\s\S]*?\*\//g, (all, quoted) => quoted ?? ' ');
const NAME = '\\s+(?:["\'`\\[]?main["\'`\\]]?\\.)?["\'`\\[]?(\\w+)';
// Data writes, table definitions and the table of an index or trigger (`ON name`).
const TARGET = new RegExp('\\b(?:insert(?:\\s+or\\s+\\w+)?\\s+into|replace\\s+into|update(?:\\s+or\\s+\\w+)?|delete\\s+from|table(?:\\s+if(?:\\s+not)?\\s+exists)?|rename\\s+to|on)' + NAME, 'gi');

export function personSearchMigrationTargets(sql) {
  const text = withoutComments(sql);
  return {
    targets: [...new Set([...text.matchAll(TARGET)].map(match => personSearchTableKey(match[1])))].sort(),
    // A dropped index, trigger or view names no table.
    drops: /\bdrop\s+(?:trigger|index|view)\b/i.test(text),
  };
}

export function readPersonSearchMigrations(directory = new URL('../migrations/', import.meta.url)) {
  return Object.fromEntries(fs.readdirSync(directory).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()
    .map(name => [Number(name.slice(0, 4)), personSearchMigrationTargets(fs.readFileSync(new URL(name, directory), 'utf8'))]));
}

export const PERSON_SEARCH_MIGRATIONS = readPersonSearchMigrations();
