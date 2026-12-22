// AIR-982 S6a (ADR 0270 decision 6 and the S6a row of decision 8): the DISPOSITION of the legacy snapshot-bound name review for a CANONICAL Person, per old overlay entry and per field. READ ONLY: SELECTs over `owner_review_entry`
// and the S7 read model, no write, no repair, no network.
//
// What the old path is. A snapshot-bound owner name review wrote one entry per programme role (`owner_review_entry`, kind `person`, keyed by the roleId form, mirrored to the R2 object `admin/owner-reviews.json`) with the fields
// `localization` (the owner's reviewed name), `aliases`, `nameReviews` (the audit trail), `localizationConflicts` and `roleLinks`, and the owner commands (`decisions`) of ADR 0242. In canonical mode the review subject is the
// canonical Person (S7): the owner name is a `person_dimension` fact of a member record, a name variant is a `person_record_alias` of one, and the snapshot form no longer writes (the Admin route answers
// `name_review_snapshot_retired`). Nothing here migrates anything by itself: an entry whose name the canonical Person does not already show is reported `owner_must_redecide`, and the owner decides again on the canonical
// card (`prefer`, `add_alias`); the overlay is never applied silently and never deleted.
//
// Disposition per field (the table the evidence file and docs/reference/domain/person-name-review.md repeat):
//   localization          equal to the canonical owner name            -> `canonical_equal`      (already the Person's name; the snapshot copy is retired)
//                         differs, or the canonical name is not owner  -> `owner_must_redecide`  (the owner confirms on the canonical card; the snapshot value is NOT applied)
//                         absent                                        -> `none`
//   aliases[]             a value the canonical Person already lists   -> `canonical_present`
//                         not listed                                    -> `owner_may_add_alias` (the owner adds it on the canonical card)
//   nameReviews           the audit trail                              -> `history_retained`    (read only, never rewritten)
//   localizationConflicts the held conflicts                           -> `history_retained`
//   roleLinks             owner `same` evidence                        -> `evidence_kept`       (ADR 0236 merge evidence; read by S6b, not retired here)
//   decisions             owner commands (reject, reverse, detach)     -> `command_authorization_kept`
import {database, many} from './film-person-authority.js';
import {readCanonicalPerson} from './canonical-person-reader.js';
import {foldName} from './domain/canonical-person-read-model.js';

export const OVERLAY_DISPOSITIONS = Object.freeze({
  localization: Object.freeze(['canonical_equal', 'owner_must_redecide', 'none']),
  aliases: Object.freeze(['canonical_present', 'owner_may_add_alias']),
  nameReviews: Object.freeze(['history_retained']),
  localizationConflicts: Object.freeze(['history_retained']),
  roleLinks: Object.freeze(['evidence_kept']),
  decisions: Object.freeze(['command_authorization_kept']),
});
export const OVERLAY_ENTRY_CAP = 50;

const list = value => (Array.isArray(value) ? value : []);
const valueOf = item => (typeof item === 'string' ? item : item && typeof item.value === 'string' ? item.value : null);

// PURE. `entry` is the stored payload of one owner-review person entry; `canonical` is {name: {value, tier} | null, aliases: [value...]} of the canonical Person it is linked to.
export function overlayDisposition(entry, canonical) {
  const payload = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
  const folded = new Set(list(canonical?.aliases).map(foldName));
  const owner = canonical?.name && canonical.name.tier === 'owner' ? canonical.name.value : null;
  const oldName = payload.localization && typeof payload.localization === 'object' ? valueOf(payload.localization) : null;
  const localization = !oldName ? {disposition: 'none', value: null}
    : owner !== null && foldName(owner) === foldName(oldName) ? {disposition: 'canonical_equal', value: oldName}
      : {disposition: 'owner_must_redecide', value: oldName, canonical: canonical?.name?.value ?? null};
  const aliases = [];
  for (const item of list(payload.aliases)) {
    const value = valueOf(item);
    if (!value) continue;
    aliases.push({value, disposition: folded.has(foldName(value)) || (oldName !== null && foldName(oldName) === foldName(value) && localization.disposition === 'canonical_equal') ? 'canonical_present' : 'owner_may_add_alias'});
  }
  return {
    localization,
    aliases,
    nameReviews: {count: list(payload.nameReviews).length, disposition: 'history_retained'},
    localizationConflicts: {count: list(payload.localizationConflicts).length, disposition: 'history_retained'},
    roleLinks: {count: list(payload.roleLinks).length, disposition: 'evidence_kept'},
    decisions: {count: list(payload.decisions).length, disposition: 'command_authorization_kept'},
  };
}

// READ ONLY. Every owner-review person entry that belongs to this canonical Person (its own id, or the id of one of its member records, as a source key or as the verified identity link) with its disposition. An absent table or
// an unreadable entry is `{state: 'unavailable'}`, never an empty list that reads as "nothing to migrate".
export async function readOverlayDispositions(env, personId) {
  const person = await readCanonicalPerson(env, personId);
  if (!person.found) return {state: 'absent', entries: []};
  const db = database(env);
  const ids = JSON.stringify([person.id, ...person.records.map(item => item.recordId)]);
  let rows;
  try {
    rows = await many(db, "SELECT source_key,identity_state,payload_json FROM owner_review_entry WHERE kind='person' AND (source_key IN (SELECT value FROM json_each(?)) OR identity_link IN (SELECT value FROM json_each(?))) ORDER BY source_key LIMIT ?", [ids, ids, OVERLAY_ENTRY_CAP + 1]);
  } catch (error) {
    if (/no such table/i.test(String(error?.cause?.message || error?.message || error))) return {state: 'absent', entries: []};
    return {state: 'unavailable', entries: []};
  }
  const canonical = {name: person.name && person.name.value ? {value: person.name.value, tier: person.name.tier} : null, aliases: person.aliases.map(item => item.value)};
  const entries = [];
  for (const row of rows.slice(0, OVERLAY_ENTRY_CAP)) {
    let payload;
    try { payload = JSON.parse(row.payload_json); } catch { return {state: 'unavailable', entries: []}; }
    entries.push({sourceKey: row.source_key, identity: row.identity_state, fields: overlayDisposition(payload, canonical)});
  }
  return {state: 'read', entries, truncated: rows.length > OVERLAY_ENTRY_CAP};
}
