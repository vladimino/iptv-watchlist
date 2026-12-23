// AIR-982 S4 (ADR 0270 decisions 2 and 3): the PURE Person name set a search result is checked against. No imports, no I/O.
//
// The set is a pure function of authority (the S7 policy), never read back from a projection: the preferred name, the original-alphabet name, every stored name fact
// (accepted or not: the builder indexes them all) and every stored `person_record_alias` of kind `name`, in the fixed priority order of ADR 0270 decision 3. The reader uses it for the stale-hit rule (a matched term that is not
// among the CURRENT names is `matchedStale`), and the derived-index builder (S1) is the natural second consumer of the same order and bounds, so the two can be checked against
// each other. The fold is the Film fold (`normalizeFilmSearchText`), passed in so this file stays a leaf for the Worker bundle.
//
// src_mask bits of a term row (provisional, S1 may renumber without a contract change): 1 preferred name, 2 name fact, 4 original-alphabet name, 8 stored alias.
export const PERSON_SEARCH_SOURCE = Object.freeze({preferred: 1, fact: 2, original: 4, alias: 8});
// Provisional bounds of ADR 0270 decision 3 (S1 re-measures them): at most 64 distinct normalized names indexed per Person, 120 normalized characters per indexed name.
export const PERSON_SEARCH_MAX_NAMES = 64;
export const PERSON_SEARCH_MAX_NAME_LENGTH = 120;

const points = text => Array.from(text);
export const truncateName = name => (points(name).length > PERSON_SEARCH_MAX_NAME_LENGTH ? points(name).slice(0, PERSON_SEARCH_MAX_NAME_LENGTH).join('') : name);

// Inputs are ALREADY in priority order: `preferred` (a string or null), `original`, `facts` (name fact values), `aliases` (stored alias values in
// (record_id, kind, value, source) order). Returns {names: [{text, mask}] (distinct, at most 64, name_id = index), partial, all}; `all` is the set of EVERY distinct normalized name (not capped),
// used only to tell a stale hit from a name that was cut by the cap.
export function personSearchNames({preferred = null, original = null, facts = [], aliases = []}, normalize) {
  const ordered = [];
  const add = (value, bit) => { if (typeof value === 'string' && value) ordered.push([normalize(value), bit]); };
  add(preferred, PERSON_SEARCH_SOURCE.preferred);
  add(original, PERSON_SEARCH_SOURCE.original);
  for (const value of facts) add(value, PERSON_SEARCH_SOURCE.fact);
  for (const value of aliases) add(value, PERSON_SEARCH_SOURCE.alias);
  const byName = new Map();
  for (const [name, bit] of ordered) {
    if (!name) continue;
    byName.set(name, (byName.get(name) || 0) | bit);
  }
  const all = [...byName.entries()].map(([text, mask]) => ({text, mask}));
  return {names: all.slice(0, PERSON_SEARCH_MAX_NAMES), partial: all.length > PERSON_SEARCH_MAX_NAMES, all: new Set(all.map(item => item.text))};
}
