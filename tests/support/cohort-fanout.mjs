// AIR-764 attribution slice. A deterministic credit fan-out for the 1,100 cohort Films of tests/watchlist-routes.mjs (the `watchlist-cast-cohort` nightly case), with the exact cast the
// canonical reader must serve for each Film. Offline; synthetic. Not a sample of production and not a distribution fitted to it: the sizes come from two existing offline contracts.
//   e6      credit-list sizes 11 to 26 per Film (docs/evidence/d1-migration/air-465-m2b-synthetic-scale-2026-11-14.md: 391 watchlist Films, 8,600 credit rows, 6,452 distinct Persons, so about
//           75% of credit slots are a new Person); one director, two on every third Film; the rest are actors.
//   dense50 forward-looking bound, not today's data: every Film at the 50-credit unit cap of the same model (30 Films sit at it there), two directors and 48 actors, the same 75% new Persons.
// The schema allows only the roles director and actor, so every credit row is selectable by the reader; CAST_CAP (200 per role) is never reached by either variant.
export const KINDS = ['control', 'e6', 'dense50'];

export function plan(kind, films = 1100) {
  if (!KINDS.includes(kind)) throw new Error('AIR764_FANOUT must be one of ' + KINDS.join(', '));
  if (kind === 'control') return null;
  const pools = {director: 0, actor: 0}, slots = {director: 0, actor: 0};
  const perFilm = [], persons = new Map();
  const pick = (role, used) => {
    const slot = slots[role]++;
    let index;
    if (slot % 4 === 3 && pools[role] > 0) {
      index = Number((BigInt(slot) * 2654435761n) % BigInt(pools[role]));
      for (let step = 0; used.has(index) && step < pools[role]; step++) index = (index + 1) % pools[role];
    }
    if (index === undefined || used.has(index)) index = pools[role]++;
    used.add(index);
    const id = 'person:g' + (role === 'director' ? 'd' : 'a') + index, name = (role === 'director' ? 'Режиссёр ' : 'Актёр ') + (index + 10);
    if (!persons.has(id)) persons.set(id, {id, roleId: 'g' + (role === 'director' ? 'd' : 'a') + index, name});
    return persons.get(id);
  };
  for (let i = 0; i < films; i++) {
    const total = kind === 'dense50' ? 50 : 11 + ((i * 7) % 16);
    const directors = kind === 'dense50' ? 2 : (i % 3 === 0 ? 2 : 1);
    const usedD = new Set(), usedA = new Set();
    const list = [];
    for (let n = 0; n < total; n++) list.push({role: n < directors ? 'director' : 'actor', person: pick(n < directors ? 'director' : 'actor', n < directors ? usedD : usedA), ordinal: n});
    perFilm.push(list);
  }
  return {kind, films, perFilm, persons: [...persons.values()]};
}

const q = value => "'" + String(value).replaceAll("'", "''") + "'";
export function fanoutSql(p, at) {
  const out = [];
  const rows = (table, columns, list) => {for (let i = 0; i < list.length; i += 400) out.push('INSERT INTO ' + table + ' (' + columns + ') VALUES ' + list.slice(i, i + 400).join(',') + ';');};
  rows('person', 'id,role_id,contract_version,updated_at', p.persons.map(x => '(' + [q(x.id), q(x.roleId), 1, q(at)].join(',') + ')'));
  rows('person_record', 'record_id,person_id,source,created_at,updated_at', p.persons.map(x => '(' + [q(x.id), q(x.id), q('tmdb'), q(at), q(at)].join(',') + ')'));
  rows('person_record_alias', 'record_id,person_id,kind,value,source,type,observed_at', p.persons.map(x => '(' + [q(x.id), q(x.id), q('name'), q(x.name), q('tmdb'), q('original'), q(at)].join(',') + ')'));
  const credits = [];
  p.perFilm.forEach((list, i) => {for (const c of list) credits.push('(' + [q('film:tmdb:' + (1000 + i)), q(c.person.id), q(c.person.id), q(c.role), q('legacy'), c.ordinal, q(at)].join(',') + ')');});
  rows('film_person_credit_record', 'film_id,record_id,person_id,role,source,source_ordinal,observed_at', credits);
  return out.join('\n');
}

// The exact canonical cast of every cohort Film, keyed by the Watchlist id `c<i>`: directors then actors in credit order, as {id, name, holder, original}.
export function oracle(p) {
  const view = c => ({id: c.person.roleId, name: c.person.name, holder: c.person.id, original: c.person.name});
  const cast = {};
  p.perFilm.forEach((list, i) => {cast['c' + i] = {directors: list.filter(c => c.role === 'director').map(view), actors: list.filter(c => c.role === 'actor').map(view)};});
  return cast;
}

export function stats(p) {
  const sizes = p.perFilm.map(list => list.length), credits = sizes.reduce((a, b) => a + b, 0);
  const holders = new Set(p.perFilm.flat().map(c => c.person.id));
  const directors = p.perFilm.flat().filter(c => c.role === 'director').length;
  const sorted = [...sizes].sort((a, b) => a - b);
  return {kind: p.kind, films: p.films, creditRows: credits, directorCredits: directors, actorCredits: credits - directors, uniqueHolders: holders.size, personRecords: p.persons.length, nameFacts: p.persons.length,
    creditsPerFilm: {min: sorted[0], median: sorted[Math.floor(sorted.length / 2)], mean: +(credits / p.films).toFixed(2), max: sorted[sorted.length - 1]}, castCapPerRole: 200, readBatchFilms: 8};
}
