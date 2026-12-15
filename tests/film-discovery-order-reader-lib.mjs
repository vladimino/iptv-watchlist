// AIR-942 library: the real-schema fixture and the independent ordering oracle shared by film-discovery-order-reader.mjs (core) and
// film-discovery-order-reader-scale.mjs (nightly). Executing this file runs no check.
import {sql} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

export const digest = 'a'.repeat(64);
export const code = async promise => { try { await promise; } catch (error) { return error.code || 'untyped:' + error.message; } return null; };
export const vmSteps = (file, text) => { const r = sqliteSync(['-bail', file], {input: '.stats vmstep\n' + text + ';\n', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); const m = /VM-steps:\s*(\d+)/.exec(String(r.stdout)); if (!m) throw new Error(String(r.stdout)); return Number(m[1]); };
export const planOf = (file, text) => { const r = sqliteSync(['-bail', file], {input: 'EXPLAIN QUERY PLAN ' + text + ';\n', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); return String(r.stdout); };
const q = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : "'" + String(value).replace(/'/g, "''") + "'";

// Classes by i: proven live (distinct instants), a large tie group (live and historical, one instant), a bare timestamp, a digest alone,
// nothing, and every 13th row a live tuple that is complete except the generation (unknown).
export function seedRows(size) {
  const rows = [];
  for (let i = 1; i <= size; i++) {
    const id = 'film:' + (i % 7 === 0 ? 'Z' : i % 11 === 0 ? 'a' : 'm') + String(i).padStart(6, '0');
    const kind = i % 6;
    let fact = [null, null, null, null, null];
    if (kind === 1) fact = [9_000_000_000_000 - i * 1_000, 'discovery', 4, 'run-1', digest];
    else if (kind === 2) fact = [5_000_000_000_000, 'discovery', 4, 'run-1', digest];
    else if (kind === 3) fact = [5_000_000_000_000, 'historical', null, null, digest];
    else if (kind === 4) fact = [7_000_000_000_000, null, null, null, null];
    else if (kind === 5) fact = [null, null, null, null, digest];
    if (i % 13 === 0) fact = [6_000_000_000_000, 'discovery', null, 'run-1', digest];
    rows.push({id, fact});
  }
  return rows;
}
// The oracle states every non-null requirement explicitly: in JS null >= 0 is true, in SQL it is NULL.
export const keyOf = fact => {
  const [at, source, generation, programme, proof] = fact;
  if (!(at !== null && at > 0) || proof === null) return 0;
  if (source === 'discovery') return generation !== null && generation >= 0 && programme !== null ? at : 0;
  if (source === 'historical') return generation === null && programme === null ? at : 0;
  return 0;
};
export const reference = rows => rows.map(r => ({filmId: r.id, discoveredMs: keyOf(r.fact), state: keyOf(r.fact) > 0 ? 'proven' : 'unknown'}))
  .sort((a, b) => b.discoveredMs - a.discoveredMs || (a.filmId < b.filmId ? -1 : a.filmId > b.filmId ? 1 : 0));
export function seed(file, rows) {
  for (let i = 0; i < rows.length; i += 400) {
    const values = rows.slice(i, i + 400).map(r => `(${q(r.id)},1,'t',${r.fact.map(q).join(',')})`).join(',');
    sql(file, `INSERT INTO film (id,contract_version,updated_at,discovered_at_ms,discovery_source,discovery_generation,discovery_programme_run_id,discovery_proof_digest) VALUES ${values}`);
  }
}
export const cursorOf = row => ({discoveredMs: row.discoveredMs, filmId: row.filmId});
// A D1-shaped binding over a real standin whose chosen statements answer with a fault instead of rows.
export function faulty(real, when, fault) {
  return {
    prepare(text) {
      const statement = real.prepare(text);
      return {bind: (...binds) => { const bound = statement.bind(...binds); return {...bound, all: () => when(text) ? fault() : bound.all()}; }};
    }
  };
}
