// AIR-1013 / ADR 0276. Pure matcher of one Film's credits: which Letterboxd person and which TMDB person the two sources name identically, on the same Film, in the same role. No I/O, no clock, no writes.
// The Letterboxd credit name is compared with the TMDB `original_name` (never a localized `name`), folded by `personFold`. AIR-1311: an `original_name` without a single Latin letter can never equal a Letterboxd name, so
// that credit is ALSO compared by `englishName`, the `en-US` name of the same id in the same Film's credits (when the caller gives it). A name proves a pair only when exactly one person of each side carries it in that
// role, counted over the whole response (a Letterboxd credit without a slug counts too: it could be the same name). One Letterboxd slug and one TMDB id must correspond one to one across both roles.
import {personFold} from './canonical-person.js';
import {namesContain} from './canonical-person-membership.js';

const ROLES = ['actor', 'director'];
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const TMDB_ID = /^[1-9][0-9]{0,11}$/;
const text = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const sorted = values => [...values].sort(text);
const add = (map, key, value) => { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(value); return map.get(key); };

// letterboxd: [{role, key: slug|null, name, nameOnly?}], tmdb: [{role, key: id, name, originalName, englishName?}].
// Returns {pairs: [{slug, tmdbId, roles, names: {letterboxd, tmdb, tmdbEnglish?}}], ambiguous: [{role, name, slugs, tmdbIds}], conflicts: [{slug, tmdbId, roles, reason}]}, each sorted, so the answer never depends on input order.
const LATIN = /\p{Script=Latin}/u;
const latinless = value => typeof value === 'string' && !LATIN.test(value);
const slugOf = credit => (!credit?.nameOnly && typeof credit?.key === 'string' && SLUG.test(credit.key) ? credit.key : null);

// AIR-1311: is an `en-US` request worth making for this Film: some Letterboxd person has no equal `original_name` in the role, and the role holds an `original_name` without Latin letters that could be that person.
export function needsEnglishNames({letterboxd = [], tmdb = []} = {}) {
  return ROLES.some(role => {
    const list = tmdb.filter(credit => credit?.role === role);
    if (!list.some(credit => personFold(credit.originalName) && latinless(credit.originalName))) return false;
    const originals = new Set(list.map(credit => personFold(credit.originalName)));
    return letterboxd.some(credit => credit?.role === role && slugOf(credit) && personFold(credit.name) && !originals.has(personFold(credit.name)));
  });
}
// The `en-US` list of the SAME Film gives `englishName` to the credits of `tmdb`, by TMDB person id.
export function withEnglishNames(tmdb, english) {
  const names = new Map(english.filter(credit => credit?.name).map(credit => [String(credit.key), credit.name]));
  return tmdb.map(credit => (names.has(String(credit.key)) ? {...credit, englishName: names.get(String(credit.key))} : credit));
}

// `contained` (AIR-1311, the owner's rule): a Letterboxd name with no equal TMDB name also matches the one TMDB person of the role whose name holds it or is held by it (`namesContain`), when that person has no other
// Letterboxd candidate in the role either.
export function matchCreditNames({letterboxd = [], tmdb = [], contained = false} = {}) {
  const found = new Map(); // slug\n id -> {slug, tmdbId, roles: Set, letterboxd: Set, tmdb: Set}
  const ambiguous = [];
  for (const role of ROLES) {
    const left = new Map(), right = new Map(), spoken = new Map(), originals = new Map(), englishes = new Map();
    let nameless = 0;
    for (const credit of letterboxd) {
      if (credit?.role !== role) continue;
      const fold = personFold(credit.name);
      if (!fold) continue;
      const slug = slugOf(credit);
      // A credit without a usable slug is still a person of this name: it makes the name ambiguous beside a slug.
      add(left, fold, slug ?? '#' + (nameless++));
      if (slug) add(spoken, fold + '\n' + slug, credit.name);
    }
    for (const credit of tmdb) {
      if (credit?.role !== role) continue;
      const fold = personFold(credit.originalName);
      const id = String(credit.key ?? '');
      if (!fold || !TMDB_ID.test(id)) continue;
      add(right, fold, id);
      add(originals, fold + '\n' + id, credit.originalName);
      const english = latinless(credit.originalName) ? personFold(credit.englishName) : '';
      if (!english || english === fold) continue;
      add(right, english, id);
      add(originals, english + '\n' + id, credit.originalName);
      add(englishes, english + '\n' + id, credit.englishName);
    }
    const alike = (a, b) => a === b || namesContain(a, b);
    const holders = (map, fold) => new Set([...map].filter(([other]) => alike(other, fold)).flatMap(([, values]) => [...values]));
    for (const [fold, candidates] of left) {
      let ids = right.get(fold), matched = fold;
      const slugs = sorted([...candidates].filter(value => !value.startsWith('#')));
      if (!slugs.length) continue;
      if (!ids && contained) {
        ids = holders(right, fold);
        if (!ids.size) continue;
        if (ids.size === 1) {
          const [id] = ids;
          const names = [...right].filter(([, values]) => values.has(id)).map(([name]) => name);
          // every Letterboxd person of the role who could be this TMDB person, by any of its names
          const rivals = new Set(names.flatMap(name => [...holders(left, name)]));
          if (rivals.size !== 1 || candidates.size !== 1) { ambiguous.push({role, name: fold, slugs, tmdbIds: [id]}); continue; }
          matched = names.find(name => alike(name, fold));
        }
      }
      if (!ids) continue;
      if (candidates.size !== 1 || ids.size !== 1) { ambiguous.push({role, name: fold, slugs, tmdbIds: sorted(ids)}); continue; }
      const [slug] = slugs, [tmdbId] = ids;
      const key = slug + '\n' + tmdbId;
      if (!found.has(key)) found.set(key, {slug, tmdbId, roles: new Set(), letterboxd: new Set(), tmdb: new Set(), english: new Set()});
      const pair = found.get(key);
      pair.roles.add(role);
      for (const name of spoken.get(fold + '\n' + slug)) pair.letterboxd.add(name);
      for (const name of originals.get(matched + '\n' + tmdbId)) pair.tmdb.add(name);
      for (const name of englishes.get(matched + '\n' + tmdbId) ?? []) pair.english.add(name);
    }
  }
  const idsOfSlug = new Map(), slugsOfId = new Map();
  for (const pair of found.values()) { add(idsOfSlug, pair.slug, pair.tmdbId); add(slugsOfId, pair.tmdbId, pair.slug); }
  const pairs = [], conflicts = [];
  for (const key of sorted(found.keys())) {
    const pair = found.get(key);
    const roles = ROLES.filter(role => pair.roles.has(role));
    const reason = idsOfSlug.get(pair.slug).size > 1 ? 'slug_matches_two_ids' : slugsOfId.get(pair.tmdbId).size > 1 ? 'id_matches_two_slugs' : null;
    if (reason) conflicts.push({slug: pair.slug, tmdbId: pair.tmdbId, roles, reason});
    else pairs.push({slug: pair.slug, tmdbId: pair.tmdbId, roles, names: {letterboxd: sorted(pair.letterboxd)[0], tmdb: sorted(pair.tmdb)[0], ...(pair.english.size ? {tmdbEnglish: sorted(pair.english)[0]} : {})}});
  }
  ambiguous.sort((a, b) => text(a.role + '\n' + a.name, b.role + '\n' + b.name));
  return {pairs, ambiguous, conflicts};
}
