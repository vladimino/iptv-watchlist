# ADR 0234: The identity-work inventory may confirm a rated-archive candidate from per-archive page-check evidence

**Status:** Accepted
**Original decision date:** 2026-11-30
**Recorded at:** 2026-11-30
**Approval source:** [Product Owner decision on PR #1185](https://github.com/vladimino/iptv-watchlist/pull/1185#issuecomment-7272097878). Selected P1-A (live evidence only) and P2-A (regress). Technical PASS on `c079d32f`: [review](https://github.com/vladimino/iptv-watchlist/pull/1185#pullrequestreview-6108428463). This acceptance authorizes delivery of the ADR only. It is not an implementation GO and not a reader activation.
**Related work:** [AIR-623](https://trello.com/c/ogwMreGD) (E4a). Amends the proof sentence of [ADR 0170](0170-unified-identity-work-inventory.md) section 1 and the inventory bullet of [ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md) decision 5, as a later reader rule. The current route is unchanged until a separate implementation GO and a separate activation. Uses [ADR 0213](0213-film-identity-evidence-ledger.md) decision 8 and [ADR 0215](0215-identity-evidence-full-model.md) section 8.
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

**Selected: P1-A and P2-A (regress), 2026-11-30.** P1-B, P1-C and admission-wins were not selected. The matrix below is the accepted contract. It is not implemented. This record is the disposition only. It adds no reader, no helper and no test. `GET /api/admin/identity-work` keeps confirming a candidate only through `admissionProof`, the exact archive-and-code join with a typed movie id and the stored `film_id`. That function is not given a redirect pass.

### What a row must be before it enters the matrix

A row is eligible only when all of these hold:

- `relation = same_work`, `polarity = asserts`, `route = letterboxd_rated_archive`, `method = page_check`;
- `source_scope` equals this candidate's archive;
- the two endpoints are this short code (`letterboxd_short_code`) and a typed movie id (`tmdb_movie`), **in either stored order**. ADR 0213 stores `same_work` in canonical `kind:value` order, so the reader matches the pair and does not require the short code to sit in `subject`;
- it is not withdrawn. A later scoped `refutes` with a known source order (ADR 0215 section 8 rule 3) sets the row withdrawn. Unknown source order is unresolved: the row does not qualify and does not contradict;
- `resolveFilm` of its `film_id` returns the current survivor through `film_redirect` (ADR 0215 section 8 rule 4), and that survivor's current trusted movie id equals the movie the row states. A historical `film_id` is never the link. A row that fails this check is `film_unresolved`: it does not confirm and it does not count as a different movie.

These never enter the matrix: route `unknown`, `ratings_diary`, `watchlist_admission`, any `restricts` row, any other method, a null `source_scope`, a lid-only subject, a movie id that is not a typed movie. A null `source_root` is not a second root. This reader does not count independence.

The admission proof is not put through `resolveFilm`. Doing that would change candidates that evidence never touches, including while no live archive row exists, and it would make a failed redirect read fail a proof that today succeeds. The stored admission `film_id` stays the link, as ADR 0170 states it. Only an evidence row is resolved. A redirect read that fails is not a mismatch: that row neither confirms nor contradicts, and the admission result is unchanged. A redirect read that succeeds and does not yield a survivor whose current movie id equals the movie the row states is `film_unresolved`: the row neither confirms nor counts as another movie.

### P1 — which origins may enter the matrix

- **A. Selected.** Only `origin = live`. A reconstructed row is excluded. The coverage flag `reconstructedExcluded` means a reconstruction record of this predicate was inserted. It does not mean the original page check committed, and it is not "no qualifying evidence recorded". The five imported a3 rows are that case. They do not prove under A.
- **B. Rejected.** Live and `origin = reconstruction` rows that meet the predicate, including a null `source_root`. The five a3 rows would then qualify. They name the archive the admission already names, so they do not close the keep-first gap. The precedent would have been that a null-root reconstruction of this route is proof.
- **C. Rejected.** No evidence predicate. The ledger stays unread by this route. P2 would not arise.

### P2 — a qualifying movie that disagrees with the admission

This is a real change to the ADR 0170 proof, not a note under it. Today the admission join is sufficient by itself. If a qualifying evidence row names another current Film or another movie, one of these has to give:

- **Regress. Selected (P2-A).** Any qualifying set that is not exactly one canonical Film and the same movie, agreeing with the admission when the admission confirms, is `needs_owner_review` / `evidence_conflict`. That includes one disagreeing link and two or more distinct canonical links, even when one of those links matches the admission. A confirmed admission regresses. The admission join is sufficient only when no qualifying row disagrees and the qualifying set is not itself a conflict.
- **Admission wins. Rejected.** Whenever the admission proof confirms, the disposition would have stayed `resolved` by that stored link. One disagreeing link and two or more conflicting links would have been the same case: `coverage.disagrees` set, disposition unchanged. The column stays in the matrix so the rejected branch is defined, including admission plus two conflicting links. It is not the rule.

### Equivalence before the matrix

Conflict compares canonical Film identity, not the raw `film_id` string. Two ids that resolve through `film_redirect` to the same survivor are one Film. The same survivor and the same typed movie are agreement, including when the admission stores the survivor and the evidence row still names the retired id, or the reverse. A redirect by itself is not a contradiction. The admission answer keeps the stored `film_id` whenever it stays `resolved`; equivalence does not replace that id.

An unreadable redirect read does not prove a disagreement. The evidence row neither confirms nor contradicts. A confirmed admission stays `resolved`.

### The matrix (P1-A selected, P2-A regress selected)

The admission column is the current `admissionProof` result. It is not re-resolved. "Same Film" means the same canonical survivor. "Another Film" means a different survivor, or a movie id that differs. Distinct raw ids that collapse to one survivor are one link, so the two-link rows do not apply to them.

| Admission proof | Qualifying evidence, after `resolveFilm` | Regress | Admission wins |
| --- | --- | --- | --- |
| Confirmed | Unreadable read | Stays `resolved`. Coverage `unreadable`. | Same. |
| None | Unreadable read | `waiting` / `evidence_unreadable`. | Same. |
| Unreadable | Unreadable read | `waiting` / `admission_unreadable`. | Same. |
| Confirmed | Redirect read failed | Stays `resolved`. That failure is not a disagreement. | Same. |
| None | Redirect read failed, no other qualifying row | `admission_unconfirmed`. Not a film mismatch. | Same. |
| Confirmed | Exactly one link, same canonical Film and same movie, raw ids may differ | `resolved` by `film_rated_admission`, stored `film_id`. | Same. |
| None or unreadable | Exactly one link | `resolved` by `identity_evidence`, the survivor. | Same. |
| Confirmed | Exactly one link naming another movie or another canonical Film | `evidence_conflict`, regression. | Stays `resolved`, `disagrees`. Rejected. |
| Confirmed | Two or more distinct movies or canonical Films, whether or not one matches the admission | `evidence_conflict`, regression. | Stays `resolved`, `disagrees`. Rejected. |
| None or unreadable | Two or more distinct movies or current Film ids | `evidence_conflict`. No regression, because nothing was confirmed. | Same. Admission-wins does not apply. |
| Confirmed | No qualifying row | Stays `resolved`. A withdrawal, an unresolved withdrawal, a `film_unresolved` row, a failed redirect read and a reconstructed row excluded by P1 A do not cancel it. | Same. |
| None | No qualifying row, and at least one `film_unresolved` | `needs_owner_review` / `evidence_film_unresolved`. | Same. |
| None | No qualifying row | `admission_unconfirmed`. | Same. |
| Unreadable | No qualifying row | `waiting` / `admission_unreadable`. | Same. |

`coverage.negative` is always false.

### Coverage, keys and what a missing row is not

ADR 0215 section 8 rule 5 allows one negative: if no row with deterministic key K exists, no eligible commit of K happened in an unbroken `on` interval of that writer. This reader does not draw it.

- The rated-archive page check is the initial-slice admission writer. It has no `identity_evidence_writer` row, no `coverage_from` and no break record. The A2 flip `2026-11-28T13:30:58.952Z` is the admission marker's activation time. It is not an unbroken evidence-coverage interval, and this record does not treat it as one.
- The evidence key is the ADR 0213 key: normalized proposition (symmetric `same_work`), polarity, route, method, root or, when the root is null, the reconstruction source record, and `source_scope`. Filtering to live rows does not change that key. A reconstructed row stored under that key proves that a reconstruction record was inserted. It does not prove that the original page check committed. Under P1 A the filter excludes it (`reconstructedExcluded`). That is not "no qualifying evidence recorded" and not a negative about an eligible commit.
- A missing live row outside a recorded unbroken interval is unknown. `admission_unconfirmed` means this read did not confirm the candidate. It does not mean the candidate was checked and rejected, and it does not mean no commit happened.
- A failed evidence read is `unreadable`, which is a third state beside present and absent.
- Duplicate keys cannot occur. Two archives stay two scopes and two rows. Film and EPG lanes are unchanged.

### Four separate gates

1. **ADR disposition. Completed 2026-11-30.** P1-A and P2-A regress, recorded in the approval source below. Acceptance authorizes no code.
2. **Implementation GO.** A later, explicit authorization to write the reader, its tests and the reference note. It is not implied by accepting the ADR, and this revision does not contain that code. A rejection of the ADR stays documentation only.
3. **Reader activation.** The owner gate of 25 Nov 2026 applies here, before the route starts using the matrix. The matching writer is the admission path at marker `d1`, which is active. The needed evidence under the selected P1-A is a live qualifying row. The read of 30 Nov 2026 found none, so activation is not available. Accepting the ADR does not move this gate to a check after the switch.
4. **Natural acceptance.** After activation, a readback of the switched reader on a real candidate. It is not a substitute for gate 3.

No migration, flag, import or production write follows from any of these except an operation named in its own GO.

## Alternatives considered

P1 A, B and C, and P2 regress and admission-wins, above. Extending `film_rated_admission` with a list of later archives was not chosen: ADR 0213 already rejected an identity-kind column there and put this fact in the ledger. Treating the A2 timestamp as an unbroken coverage interval was rejected: the initial-slice writer has no interval ledger, so the negative of rule 5 would be invented.

## Consequences

- While no qualifying evidence is read, the inventory answer stays the current admission proof, including its stored `film_id`. That is true for both P2 choices. The first visible change under A and regress is a live qualifying row that either confirms a candidate the admission does not, or regresses a confirmed admission. Under admission-wins a confirmed admission never regresses, including when two evidence links conflict.
- Under P1 B the five reconstructed rows also qualify. Where the admission already confirms, they do not add a link. Where it does not, they can, and a null root is then proof. They prove an inserted reconstruction record, not the original page check.
- Under P1 C the card's reader outcome is declined.
- There is no code and no test in this record. The matrix, including admission plus two conflicting links under both P2 choices, is the table above. Tests belong to the implementation GO.

## Recovery and migration boundary

Accepting this record authorizes no code, no deploy behaviour and no data write. Rejecting it is documentation only. Reader activation is gate 3, not a consequence of acceptance. Code rollback of a later implementation restores `admissionProof` and does not revert ledger rows.

## Evidence

- **Original decision:** [Product Owner decision, 2026-11-30](https://github.com/vladimino/iptv-watchlist/pull/1185#issuecomment-7272097878), P1-A and P2-A regress. Holds that shaped the record: [first](https://github.com/vladimino/iptv-watchlist/pull/1185#pullrequestreview-6106064545), [second](https://github.com/vladimino/iptv-watchlist/pull/1185#pullrequestreview-6108391703). Finalization readback: [comment](https://github.com/vladimino/iptv-watchlist/pull/1185#issuecomment-7272129569).
- **Implementation:** none.
- **Dated verification:** the D1 read in Context, 2026-11-30, `rows_written` 0; family (a) import [record](../evidence/identity-evidence/air-621-e3a-import-2026-11-29.md).
- **Uncertainty:** no live `letterboxd_rated_archive` row exists. The five reconstructed rows were not re-joined to current Film ids in this session beyond the import's parity (agree 735, unresolved 0).

## Follow-ups

Implementation waits for a separate implementation GO. Reader activation waits for gate 3, which under the selected P1-A is blocked until a live qualifying row exists. Natural acceptance is gate 4. No reconstruction card follows from P1-A.

The equivalence rule above is part of this decision, not a later invention. Writing it into the route still waits for the implementation GO. Until then the live answer is the admission proof alone.
