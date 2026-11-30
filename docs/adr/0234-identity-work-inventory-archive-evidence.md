# ADR 0234: The identity-work inventory may confirm a rated-archive candidate from per-archive page-check evidence

**Status:** Proposed
**Original decision date:** not yet decided
**Recorded at:** 2026-11-30
**Approval source:** not documented (awaiting an explicit Product Owner decision on choices P1 and P2)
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

Two open choices. The matrix below is the contract both plug into. This record does not switch the reader. `GET /api/admin/identity-work` still confirms a candidate only through `admissionProof`. `archiveEvidenceVerdict` in `src/domain/identity-work-inventory.js` is the dormant matrix, covered by `tests/identity-work-archive-evidence.mjs`, and the route does not call it.

### What a row must be before it enters the matrix

A row is eligible only when all of these hold:

- `relation = same_work`, `polarity = asserts`, `route = letterboxd_rated_archive`, `method = page_check`;
- `source_scope` equals this candidate's archive;
- the two endpoints are this short code (`letterboxd_short_code`) and a typed movie id (`tmdb_movie`), **in either stored order**. ADR 0213 stores `same_work` in canonical `kind:value` order, so the reader matches the pair and does not require the short code to sit in `subject`;
- it is not withdrawn. A later scoped `refutes` with a known source order (ADR 0215 section 8 rule 3) sets the row withdrawn. Unknown source order is unresolved: the row does not qualify and does not contradict;
- `resolveFilm` of its `film_id` returns the current survivor through `film_redirect` (ADR 0215 section 8 rule 4), and that survivor's current trusted movie id equals the movie the row states. A historical `film_id` is never the link. A row that fails this check is `film_unresolved`: it does not confirm and it does not count as a different movie.

These never enter the matrix: route `unknown`, `ratings_diary`, `watchlist_admission`, any `restricts` row, any other method, a null `source_scope`, a lid-only subject, a movie id that is not a typed movie. A null `source_root` is not a second root. This reader does not count independence.

The admission side is held to the same Film rule. The exact archive-and-code join still has to name a typed movie, and `resolveFilm` of that `film_id` must return a survivor whose current movie id is that movie. A stale admission `film_id` confirms the survivor, not the retired id.

### P1 — which origins may enter the matrix

- **A (recommended).** Only `origin = live`. A reconstructed row is excluded. Exclusion is not absence of a commit: the coverage flag `reconstructedExcluded` says a reconstructed row of this predicate was present. The five imported a3 rows are that case. They do not prove under A.
- **B.** Live and `origin = reconstruction` rows that meet the predicate, including a null `source_root`. The five a3 rows would then qualify. They name the archive the admission already names, so they do not close the keep-first gap. The precedent is that a null-root reconstruction of this route is proof.
- **C.** No evidence predicate. The ledger stays unread by this route. P2 does not arise.

### P2 — a qualifying movie that disagrees with the admission

This is a real change to the ADR 0170 proof, not a note under it. Today the admission join is sufficient by itself. If a qualifying evidence row names another current Film or another movie, one of these has to give:

- **Regress (recommended).** The candidate leaves `resolved` and becomes `needs_owner_review` / `evidence_conflict`. The admission join is sufficient only when no qualifying row disagrees with it. A previously resolved row can regress. Two qualifying movies, or two current Film ids, are the same conflict even when one of them matches the admission.
- **Admission wins.** The admission link stays `resolved`. The disagreement is recorded (`coverage.disagrees`) and does not change the disposition. A row the owner already treats as done stays done. The conflict is then invisible on the default unresolved list.

### The matrix (given P1 and P2)

| Admission, after `resolveFilm` | Evidence read | Result |
| --- | --- | --- |
| Confirmed | Unreadable | Stays `resolved` by the admission. Coverage says the evidence read failed. An unread ledger does not cancel a confirmed admission. |
| None | Unreadable | `waiting` / `evidence_unreadable`. Not absence. |
| Unreadable | Unreadable | `waiting` / `admission_unreadable`. |
| Unreadable or none | One qualifying movie | `resolved` by `identity_evidence`, linked to the current Film. |
| Same current Film and movie | One qualifying movie | `resolved` by `film_rated_admission`. |
| Different movie or different current Film | One or more qualifying rows | P2. Regress: `evidence_conflict`, and `regression` is true when the admission had confirmed. Admission wins: stay `resolved` by the admission. |
| Any | Two qualifying movies, or two current Film ids | `evidence_conflict`. Under regress, a confirmed admission regresses. |
| Confirmed | No qualifying row | Stays `resolved` by the admission. A withdrawn row, an unresolved withdrawal, a `film_unresolved` row and a reconstructed row excluded by P1 A do not cancel it. |
| None | No qualifying row, and at least one `film_unresolved` | `needs_owner_review` / `evidence_film_unresolved`. |
| None | No qualifying row | `admission_unconfirmed`. |
| Unreadable | No qualifying row | `waiting` / `admission_unreadable`. |

`coverage.negative` is always false.

### Coverage, keys and what a missing row is not

ADR 0215 section 8 rule 5 allows one negative: if no row with deterministic key K exists, no eligible commit of K happened in an unbroken `on` interval of that writer. This reader does not draw it.

- The rated-archive page check is the initial-slice admission writer. It has no `identity_evidence_writer` row, no `coverage_from` and no break record. The A2 flip `2026-11-28T13:30:58.952Z` is the admission marker's activation time. It is not an unbroken evidence-coverage interval, and this record does not treat it as one.
- The evidence key is the ADR 0213 key: normalized proposition (symmetric `same_work`), polarity, route, method, root or, when the root is null, the reconstruction source record, and `source_scope`. Filtering to live rows does not change that key. A reconstructed row of K means K was committed. Under P1 A the filter excludes it. That is `reconstructedExcluded`, not "no commit of K" and not "no qualifying evidence recorded".
- A missing live row outside a recorded unbroken interval is unknown. `admission_unconfirmed` means this read did not confirm the candidate. It does not mean the candidate was checked and rejected, and it does not mean no commit happened.
- A failed evidence read is `unreadable`, which is a third state beside present and absent.
- Duplicate keys cannot occur. Two archives stay two scopes and two rows. Film and EPG lanes are unchanged.

### Gates this record does not cross

Design feasibility is this Proposed record plus the dormant matrix and its tests. Accepting P1 (A or B) and P2 authorizes the reader switch as a later change on AIR-623: the route calls the matrix, the reference `docs/reference/domain/identity-work-inventory.md` is updated, and the evidence read is one indexed lookup for the page archive, added to `tests/get-write-audit.mjs` as a read. That change is not in this revision.

The owner gate of 25 Nov 2026 stays. The matching writer for this route is the admission path at marker `d1`, which is active. The evidence a positive natural read needs is a live qualifying row, and the read of 30 Nov 2026 found zero. Natural acceptance of a confirmed evidence link is therefore still unproven. It waits for a real live row after the reader switch, on `Верификация`, and is not substituted by this design or by a green deploy. Option C closes the reader outcome without that wait.

No migration, flag, import or production write follows from acceptance.

## Alternatives considered

P1 A, B and C, and P2 regress and admission-wins, above. Extending `film_rated_admission` with a list of later archives was not chosen: ADR 0213 already rejected an identity-kind column there and put this fact in the ledger. Treating the A2 timestamp as an unbroken coverage interval was rejected: the initial-slice writer has no interval ledger, so the negative of rule 5 would be invented.

## Consequences

- Under P1 A and P2 regress, the inventory's answers match today until a live qualifying row exists. The first visible change is then either a later archive becoming `resolved` by evidence, or a confirmed admission regressing when that row disagrees.
- Under P1 B the five reconstructed rows also qualify. They do not confirm a candidate the admission join, after `resolveFilm`, does not already confirm, and they treat a null root as proof.
- Under P2 admission-wins a disagreement never returns a resolved candidate to the unresolved list.
- Under P1 C the card's reader outcome is declined.
- The dormant function and `tests/identity-work-archive-evidence.mjs` lock the matrix, both P2 branches, either endpoint order, redirect resolution, a withdrawn row, an unreadable read, and a reconstructed row under both P1 settings. They do not change the route.

## Recovery and migration boundary

Accepting this record authorizes no deploy behaviour and no data write. The route stays on `admissionProof` until the later reader change. Code rollback of that later change restores the admission-only proof and does not revert ledger rows. Rejecting the record is documentation only. The dormant function should be removed or left unwired if P1 C is chosen; it must not be called while this record is Proposed.

## Evidence

- **Original decision:** not yet recorded. Review hold: [PR #1185](https://github.com/vladimino/iptv-watchlist/pull/1185#pullrequestreview-6106064545).
- **Implementation:** dormant `archiveEvidenceVerdict` only. The route is unchanged.
- **Dated verification:** the D1 read in Context, 2026-11-30, `rows_written` 0; family (a) import [record](../evidence/identity-evidence/air-621-e3a-import-2026-11-29.md).
- **Uncertainty:** no live `letterboxd_rated_archive` row exists to show a positive evidence confirmation. The five reconstructed rows were not re-joined to current Film ids in this session beyond the import's parity (agree 735, unresolved 0).

## Follow-ups

After Accepted P1 (A or B) and P2: wire the matrix into the route and update `docs/reference/domain/identity-work-inventory.md` on AIR-623. Natural acceptance stays open until a live qualifying row is read back. No reconstruction card is required for P1 A. ADR 0170 and ADR 0207 gain their amendment clauses only in that finalization, when the selected options and the approval source exist. Until then their Accepted text is unchanged.
