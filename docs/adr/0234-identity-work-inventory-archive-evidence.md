# ADR 0234: The identity-work inventory may confirm a rated-archive candidate from per-archive page-check evidence, without weakening the admission join

**Status:** Proposed
**Original decision date:** not yet decided
**Recorded at:** 2026-11-30
**Approval source:** not documented (awaiting an explicit Product Owner decision on choice P1)
**Related work:** [AIR-623](https://trello.com/c/ogwMreGD) (E4a). Amends the proof sentence of [ADR 0170](0170-unified-identity-work-inventory.md) section 1 and the inventory bullet of [ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md) decision 5, only after this record is Accepted. Uses [ADR 0213](0213-film-identity-evidence-ledger.md) decision 8 and [ADR 0215](0215-identity-evidence-full-model.md) section 8.
**Supersedes:** None
**Superseded by:** None

## Context

`GET /api/admin/identity-work` confirms a verified `letterboxd_rated_candidate` only when a `film_rated_admission` row matches **both** `archive_sha256` and `source_code` and carries a typed movie id (`admissionProof` in `src/domain/identity-work-inventory.js`). Anything else on a `verified` candidate is `needs_owner_review` / `admission_unconfirmed`. ADR 0207 keep-first leaves a later archive's candidate `verified` while the admission row still names the first archive, so that later candidate stays unconfirmed. ADR 0213 decision 8 names the later remedy: an `asserts same_work` `page_check` row whose `source_scope` is that candidate's archive. Accepting ADR 0213 accepted none of its reader amendments.

The routes this reader would use are the rated-archive page check, not the Discovery or claim writers. Live state read 2026-11-30 (D1 `SELECT`, `rows_written` 0, schema 56):

- `letterboxd_admission_authority` is `d1`, generation 2, `activated_at` `2026-11-28T13:30:58.952Z`. New archive verifications write evidence in the admission batch from that flip.
- `film_identity_evidence` holds **5** `letterboxd_rated_archive` / `page_check` / `asserts` rows, all `origin = reconstruction`, all with a non-null `source_scope`, and **0** live rows of that route.
- Family (a) import run is `complete` (manifest `047d8b3fd3b73ed8b560993d0c09b9d9b0903e3cb8863658be0005612ef437c4`): 735 inserted, class a3 = 5, each with a **null** `source_root`. The dry run reported conflicts 0, excluded 0, unresolved 0. Four D1-native admissions were outside that cohort. See [the import record](../evidence/identity-evidence/air-621-e3a-import-2026-11-29.md).
- `discovery_decision`, `discovery_owner` and `claim_alias_bridge` are `on`. They do not write `letterboxd_rated_archive` rows. Their activation does not by itself prove this reader's history.

Those five reconstructed rows are the same archives the admission join already proves. They do not record a second archive that keep-first refused. A historical second archive that never became its own evidence row stays **unknown**. ADR 0215 section 8 rule 7: a reconstructed row counts as proof only when this reader's own amendment says so. Rule 5: absence of a key is "no qualifying evidence recorded" only inside an unbroken coverage interval; before the interval, and in every gap, absence is unknown unless an import report lists the record as covered.

## Decision

One open choice. The rest of this section is the contract that choice plugs into. Nothing here switches the reader. The switch is a later change on AIR-623, after this record is Accepted, and it is not a production operation.

### P1 — which evidence may confirm a candidate

The exact admission join stays, unchanged, and remains sufficient on its own. Evidence is a second sufficient proof for the **same** disposition (`resolved` plus a trusted Film link), never a weaker one and never a negative one.

A row qualifies only when every one of these holds:

- `relation = same_work`, `polarity = asserts`, `route = letterboxd_rated_archive`, `method = page_check`;
- `source_scope` equals the candidate's archive digest;
- the subject is `letterboxd_short_code` equal to the candidate's short code;
- the object is `tmdb_movie` with a typed movie id, and `film_id` is present;
- the row is not withdrawn by a later scoped `refutes` of the same proposition (ADR 0215 section 8 rule 3). Unknown source order stays unresolved and does **not** qualify.

These never qualify, even when the archive digest appears somewhere on the row: route `unknown`, route `ratings_diary`, route `watchlist_admission`, any `restricts` row, any method other than `page_check`, a null `source_scope`, a subject that is only a lid, and a row whose movie id is not a typed movie. A null `source_root` is not a second root and is not independent corroboration. This reader does not count independence: one qualifying row is enough, and two rows are not extra proof of each other.

Two qualifying rows for one archive and short code that name different movie ids confirm nothing: `needs_owner_review`, reason `evidence_conflict`. The admission join is not consulted to break that tie.

- **A (recommended).** Only `origin = live` rows qualify. A reconstructed row never confirms, including the five imported a3 rows. A historical candidate with no admission match and no live row stays `admission_unconfirmed`. That state means unknown, not disproved.
- **B.** A, and also `origin = reconstruction` rows that meet the same predicate, including a null `source_root`. The family (a) import's five a3 rows would qualify. They name the archive the admission row already names, so they do not close the keep-first gap. The precedent is that a null-root reconstruction of this route is proof.
- **C.** No evidence predicate. The inventory keeps the admission join only. The ledger stays unread by this route.

### What is settled with P1, not a separate choice

- **Absence.** Inside the live writer's coverage, which starts at the A2 flip `2026-11-28T13:30:58.952Z`, no qualifying row means "no qualifying evidence recorded" for that key. The disposition stays `admission_unconfirmed` when the admission join also fails. The reader never says the candidate was checked and rejected.
- **History.** A record the family (a) report lists as covered is covered as reconstruction, and under option A that still does not prove. A verified candidate outside that covered set, and any second archive keep-first never wrote, is unknown. No further reconstruction is required for A. Option B does not require one either: it only reads rows already imported.
- **A failed read** of the page archive's evidence is not absence. That page is unreadable, reason `evidence_unreadable`, the same shape as today's `admission_unreadable`. Counts for other archives stay registry estimates. The lane is still never called globally `full`.
- **Duplicate keys** cannot occur: `evidence_key` is unique. Two archives with one short code stay two rows.
- **Scope of the switch.** Film and EPG lanes are unchanged. The route stays `GET`, with no writer. The evidence read is one indexed lookup for the single page archive, bounded with the page, and it is added to `tests/get-write-audit.mjs` as a read.

## Alternatives considered

P1 A, B and C above. Extending the admission table with a list of later archives was not chosen: ADR 0213 already rejected an identity-kind column on `film_rated_admission` and put this fact in the ledger.

## Consequences

- Under A, the first behaviour change appears when a live verification of a **later** archive writes a `page_check` row with that archive as `source_scope`. Until such a row exists, the inventory's answers match today.
- Under B, the five reconstructed rows also count. They do not confirm any candidate the admission join does not already confirm, and they treat a null root as proof.
- Under C, AIR-623's reader outcome is declined and the card closes as that decision.
- No migration, flag, import or production write follows from accepting A or B. The implementation is a read-path change on AIR-623 after acceptance, with tests for a partial page, a missing row, a conflicting pair, a reconstructed row (ignored under A, qualifying under B), an `unknown` route, a `restricts` row, and byte-level parity of the admission join.

## Recovery and migration boundary

Accepting this record authorizes no deploy behaviour until the read-path change is merged, and no data write at all. Code rollback restores the admission-only proof. It does not revert ledger rows. Rejecting the record (option C, or an explicit rejection) is documentation only.

## Evidence

- **Original decision:** not yet recorded.
- **Implementation:** none.
- **Dated verification:** the D1 read in Context, 2026-11-30, `rows_written` 0; family (a) import [record](../evidence/identity-evidence/air-621-e3a-import-2026-11-29.md).
- **Uncertainty:** how many live second-archive verifications will exist when the reader ships is not known. The five reconstructed rows were not re-joined to admissions in this session beyond the import's parity (agree 735, unresolved 0).

## Follow-ups

After an Accepted P1 of A or B: the read-path change, tests and the contract notes in `docs/reference/domain/identity-work-inventory.md` on AIR-623. No separate reconstruction card for option A.
