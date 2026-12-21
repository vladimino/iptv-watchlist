// AIR-758 (S7) / ADR 0236 decisions 6 and 7: the ONE pure normalized name policy of the Canonical Person, shared by the writers (card S5, AIR-756) and the dormant S7 reader.
// Pure leaf: no I/O, no clock, no storage, no imports. It owns three things and nothing else:
//   1. the ranking: owner > Wikidata ru label > TMDB ru translation > TMDB Cyrillic AKA > validated provisional AI > historical bridge > missing;
//   2. the eligibility of a candidate to be a DISPLAY name (`displayable`) and to stop further work (`sufficient`);
//   3. the concrete mapping from a PERSISTED fact (a person_dimension or person_localization_source row with its provenance) to a normalized candidate: `candidateOfFact`.
// A fact that does not meet its tier's proof is NOT a name and not an error: it maps to no candidate and stays a searchable alias (`unverified`). There is no second validator and the reader has no model validator.
//
// WHAT THE PROOF IS, and what it is not. The leaf checks the SHAPE and the VALUE BINDING of the proof the single writer port stores; it cannot know who wrote a row. Trust in the proof comes from the writer: only the
// Person Enrichment writer port stores these provenance fields, and a legacy or hand-written row has none of them. Values proven here:
//   - EXTERNAL (wikidata ru label, tmdb ru translation, tmdb aka): the stored `provenance` carries `kind` (the typed candidate kind of that source), value-bound Russian language evidence (`language` is the result of the
//     existing `declaredLanguage` predicate of the localization source module, computed by the caller: explicit language, the value itself, a Russian letter) AND the identity-verified response proof
//     `proof: {key, responseDigest}` (the verified external key that was queried and the digest of the response that carried the value). A bare `source: 'wikidata'` with a language flag is not external.
//   - AI: the stored `provenance` carries `validated: true`, `kind: 'ru_translation'`, `model`, `promptVersion`, `inputDigest` and `acceptedValue` equal to the stored value (the proof of the AI module's
//     item-by-item validation, bound to the exact value and the exact input) AND the value has a Russian letter. `model` and `promptVersion` alone are not proof. The proof's `quality` (today `shape_only`) is kept as evidence and is no claim of semantic accuracy.
//   - OWNER: `person_dimension` status `reviewed` with authority `owner`. HISTORICAL BRIDGE: a dictionary value (reviewed or provisional).
export const RANK = Object.freeze({owner: 100, wikidata_ru_label: 90, tmdb_ru_translation: 80, tmdb_aka: 70, ai: 60, bridge: 50, missing: 0});
export const EVIDENCE_KEYS = Object.freeze(['kind', 'model', 'promptVersion', 'inputDigest', 'confidence', 'quality', 'language', 'languageBasis', 'proof']);
const RUSSIAN_LETTER = /[а-яё]/i;
const CYRILLIC = /[Ѐ-ӿ]/;
export const hasCyrillic = text => CYRILLIC.test(String(text ?? ''));
export const clean = text => String(text ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
const present = value => typeof value === 'string' && value.trim().length > 0;

// A normalized candidate: {value, source: 'owner'|'wikidata'|'tmdb'|'ai'|'bridge', kind, validated?}. Unknown sources and kinds are `missing` and can never be a display name.
export function tierOf(candidate) {
  const {source, kind} = candidate || {};
  if (source === 'owner') return 'owner';
  if (source === 'wikidata' && kind === 'ru_label') return 'wikidata_ru_label';
  if (source === 'tmdb' && kind === 'ru_translation') return 'tmdb_ru_translation';
  if (source === 'tmdb' && kind === 'aka') return 'tmdb_aka';
  if (source === 'ai' && kind === 'ru_translation' && candidate.validated === true) return 'ai';
  if (source === 'bridge' && kind === 'bridge') return 'bridge';
  return 'missing';
}
export const rankOf = candidate => RANK[tierOf(candidate)];
// Owner and bridge values are kept as they are; every automatic tier needs Russian script.
export function displayable(candidate) {
  const tier = tierOf(candidate);
  if (tier === 'missing') return false;
  const value = clean(candidate.value);
  if (!value) return false;
  return tier === 'owner' || tier === 'bridge' || hasCyrillic(value);
}
// SUFFICIENT: an owner name or a credible external tier. AI and the historical bridge never stop a later external lookup or the AI fallback.
export function sufficient(candidate) {
  if (!displayable(candidate)) return false;
  const tier = tierOf(candidate);
  return tier === 'owner' || tier === 'wikidata_ru_label' || tier === 'tmdb_ru_translation' || tier === 'tmdb_aka';
}
const clock = value => { const ms = Date.parse(value); return Number.isFinite(ms) ? ms : 0; };
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// The total order of ranked candidates, independent of arrival order: higher rank, then the NEWEST observation (the most recent authenticated owner decision wins across a merge, decision 6), then record id, then value.
export const compareCandidates = (a, b) => rankOf(b) - rankOf(a) || clock(b.observedAt) - clock(a.observedAt) || byText(a.recordId || '', b.recordId || '') || byText(a.value, b.value);

const proofOf = provenance => provenance && typeof provenance.proof === 'object' && provenance.proof !== null && !Array.isArray(provenance.proof) ? provenance.proof : null;
const EXTERNAL_KINDS = Object.freeze({wikidata: ['ru_label'], tmdb: ['ru_translation', 'aka']});
export function validatedAiProof(fact) {
  const p = fact.provenance;
  return Boolean(p) && p.validated === true && p.kind === 'ru_translation' && present(p.model) && present(p.promptVersion) && present(p.inputDigest)
    && typeof p.acceptedValue === 'string' && clean(p.acceptedValue) === clean(fact.value) && RUSSIAN_LETTER.test(String(fact.value));
}
export function verifiedExternalProof(fact) {
  const kinds = EXTERNAL_KINDS[fact.source];
  const proof = proofOf(fact.provenance);
  return Boolean(kinds) && kinds.includes(fact.provenance?.kind) && fact.language === 'ru' && Boolean(proof) && present(proof.key) && present(proof.responseDigest);
}

// A persisted fact -> a normalized candidate, or null when it is not an accepted display name (it stays a searchable `unverified` alias).
// fact: {recordId, origin: 'dimension'|'source', status, source, authority, value, language, provenance, sourceVersion, observedAt}. `language` is `'ru'` only when the caller proved it with `declaredLanguage`.
export function candidateOfFact(fact) {
  if (!fact || typeof fact.value !== 'string' || !fact.value.trim()) return null;
  const base = {value: fact.value, recordId: fact.recordId, observedAt: fact.observedAt ?? null};
  if (fact.origin === 'dimension' && fact.status === 'reviewed') {
    if (fact.authority === 'owner') return {...base, source: 'owner', kind: 'owner'};
    return fact.authority === 'dictionary' || fact.source === 'dictionary' ? {...base, source: 'bridge', kind: 'bridge'} : null;
  }
  if (fact.origin === 'dimension' && fact.status !== 'provisional') return null;
  if (fact.source === 'dictionary') return fact.origin === 'dimension' ? {...base, source: 'bridge', kind: 'bridge'} : null;
  // An AI result is a Person-level fact over a SCOPE of member records (ADR 0236 decision 1). After a split a scope that spans Persons is the name of none of them: `scopeSpans` is set by the reader.
  if (fact.source === 'ai') return fact.scopeSpans !== true && validatedAiProof(fact) ? {...base, source: 'ai', kind: 'ru_translation', validated: true} : null;
  if (fact.source === 'wikidata' || fact.source === 'tmdb') return verifiedExternalProof(fact) ? {...base, source: fact.source, kind: fact.provenance.kind} : null;
  return null;
}
// The provenance the read contract keeps beside a name (never dropped).
export function evidenceOf(fact) {
  const out = {};
  for (const key of EVIDENCE_KEYS) if (fact.provenance && Object.hasOwn(fact.provenance, key)) out[key] = fact.provenance[key];
  return Object.keys(out).length ? out : null;
}
