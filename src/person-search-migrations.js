// AIR-982: what each numbered migration of this checkout writes or redefines, so a parity pass of the Person search operator ends only for a migration that can affect its verdicts. Read from the
// files, never maintained by hand. Node only: scripts/bundle-scope.mjs puts the result into the Worker bundle as a literal, so a deployed Worker knows exactly the migrations of its own commit.
import fs from 'node:fs';
import {personSearchSqlTargets, personSearchTableKey} from './person-search-schema-pin.js';

// `targets` null: the file could not be read, so no pass survives it.
export function personSearchMigrationTargets(sql) {
  const read = personSearchSqlTargets(sql);
  return read ? {targets: keys(read.targets), attached: keys(read.attached), creates: keys(read.creates), drops: read.drops} : {targets: null, attached: [], creates: [], drops: true};
}
const keys = names => [...new Set(names.map(personSearchTableKey))].sort();

// Files that share a number are judged together.
export function readPersonSearchMigrations(directory = new URL('../migrations/', import.meta.url)) {
  const out = {};
  for (const name of fs.readdirSync(directory).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()) {
    const version = Number(name.slice(0, 4)), next = personSearchMigrationTargets(fs.readFileSync(new URL(name, directory), 'utf8')), prior = out[version];
    const both = field => [...new Set([...prior[field], ...next[field]])].sort();
    out[version] = !prior ? next : {targets: prior.targets && next.targets ? both('targets') : null, attached: both('attached'), creates: both('creates'), drops: prior.drops || next.drops};
  }
  return out;
}

export const PERSON_SEARCH_MIGRATIONS = readPersonSearchMigrations();
