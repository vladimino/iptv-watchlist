# ADR 0184: A trusted `letterboxd` claim is materialized on an existing Film only when the Ratings alias, canonical TMDB ownership and the absence of any competing claim agree

**Status:** Accepted
**Original decision date:** 2026-11-20
**Recorded at:** 2026-11-20
**Approval source:** explicit Product Owner approval on 2026-11-20 ([AIR-559 decision](https://trello.com/c/733sRAxu#comment-6b00b5d4f49dd64bcc597d54)), after [independent technical PASS](https://github.com/vladimino/iptv-watchlist/pull/829#pullrequestreview-5999341697). This accepts the identity-trust semantics and regular code delivery only; it authorizes no production run, backfill, flag, Task, migration or data write.
**Related work:** [AIR-559](https://trello.com/c/733sRAxu), [AIR-549](https://trello.com/c/BgwRv3uw), [ADR 0166](0166-diary-rated-only-identity-bridge.md) (option B, deferred there), [ADR 0087](0087-rated-archive-film-admission.md), [ADR 0099](0099-canonical-film-person-d1-authority.md), [ADR 0133](0133-film-external-ids-producer-unit.md)
**Supersedes:** None
**Superseded by:** None

## Context

`POST /api/started` resolves its film id (a Letterboxd lid or `tmdb_<n>`) through `catalogStartedFilm`, which answers only from D1 identity claims: the typed claim must be the one owner's trusted, non-conflicting row. The only live writers of a rated Film, `admitRatedFilm` and the admission producer, write the trusted `tmdb` claim and keep the verified Letterboxd short code as the **historical alias** `letterboxd_short_code`; they never write a trusted `letterboxd` claim (ADR 0166, "Confirmed code facts", item 3, and its deferred option B).

Confirmed on 20 Nov 2026 by a read-only root-cause analysis recorded on the AIR-549 card (aggregated here, no id lists): 395 lids are published, 386 have a trusted canonical Letterboxd claim and **9 have none**, so marking one of those nine started returns `404 Unknown film` although the Film exists. For all nine the Ratings projection `ratings_view` holds the lid with `fact_key = tmdb-<n>` and the movie alias `tmdb_<n>` with the same key, and the canonical `tmdb` claim of that movie is trusted, non-conflicting and not a redirect source. The same gap will recur for any future Film whose lid reached the Ratings alias protocol but never a canonical claim.

## Decision

1. **One narrow claim.** For an **existing** canonical Film only, the system may materialize **one** trusted, non-conflicting `letterboxd` external-id claim for a lid. It never creates a Film, alias, title, rating, membership or Started mark, and it never matches by title, year, slug or the watchlist flag.
2. **Proof, all of it, read at write time by the writer's own planner and never supplied by the caller.** (a) The Film/Person marker is `d1`/`open` and the ratings domain is `d1`/`open`, and neither generation moves during the read. (b) The **current, authoritative** Ratings link: the facts link index maps `letterboxd:<lid>` and `tmdb:<n>` to the **same fact key**, whatever its form (a Diary-first link keeps its `lb-<lid>` key and later gains the movie alias on it, so the key is never derived from the movie id), no other alias carries that key, and the fact record under that key states the same lid and movie and is neither a redirect nor mid-migration. The `ratings_view` projection is **not** evidence (it keeps an alias after an unlink); it may only corroborate: a row of either alias that carries another key is a conflict, and a missing row is neither a conflict nor proof. (c) Exactly one trusted, non-conflicting canonical `tmdb` claim for `<n>` exists; its Film exists, is not a redirect source, `<n>` is not retired by the owner's retirement ledger, and the Film's `canonical_identity` is null or exactly `tmdb:<n>`. (d) No other Film claims the lid in any form, no untrusted or conflicting claim of the lid or the movie exists, and the Film has no other `letterboxd` claim, no second `tmdb` claim and no untrusted or conflicting claim of either scheme.
2a. **Write-time fence.** The proof that lives in D1 (ratings generation, retirement, competing claims of the lid and the movie, that the Film still owns exactly one trusted `tmdb` claim for the movie, its other claims and its identity) is asserted again **inside** the fenced batch, together with the marker generation and the Film revision. The link documents are covered by the ratings generation, which every ratings write bumps. A receipt retry re-plans from the current stores and never replays a stale proof; a source that no longer proves the claim ends the receipt as a moved source.
2b. **Readback.** An applied receipt is not claim evidence. A write is reported only when a fresh read finds the trusted claim stored; an applied receipt without the claim is `unknown`, never a success.
3. **Verdicts, not repairs.** Every candidate is classified `pass`, `conflict` or `not_proved` with a typed reason; only `pass` writes. A conflict or missing provenance stops that item alone: nothing is overwritten, merged or silently repaired, and a conflict goes to the existing owner review.
4. **Writer.** The existing fenced, receipted unit `film_external_ids` ([ADR 0133](0133-film-external-ids-producer-unit.md)) in a new `addOnly` mode that never prunes, so the write is one `mutateFilm` batch carrying the marker generation, the Film revision (CAS) and the applied receipt. No new table, migration, receipt kind or SQL writer. Provenance is fixed: `{source: ratings_alias_bridge, tmdb, adr: 0184}`. A Film that already holds the lid as its one trusted claim is a no-op with no receipt and no revision; a replay with the same request id and content opens no second batch.
5. **Producer rule for the future.** The claim is requested from the existing admission paths after the Ratings alias protocol has linked the lid to the movie (the Diary bridge, the inferred-admission import and the rated-candidate step), through the same module, bounded to 12 per call. Wiring those call sites is the **activation** step and is separate from this decision's code delivery.
6. **Backfill of the current cohort** is the same module over a cohort frozen by a fresh read-only preflight (nine on 20 Nov 2026 is a baseline, not a constant). It is a production data write and needs its own owner-approved L3 plan; this ADR and the merge of its code authorize none.

Not decided: any runtime fallback from the Started route to the Ratings alias (rejected here as a second competing authority; if ever needed it is a separate owner decision before implementation), any change to `started_mark`, `GET|POST /api/started`, Events or the 404/409/410/503 semantics, and any claim for a Film created by assumption.

## Alternatives considered

- **Reader fallback through the Ratings alias.** Rejected for now: it would keep two identity authorities forever and weaken the canonical security rule of `catalogStartedFilm`; it also leaves every other canonical-claim reader (`catalogFilmIdentityBridge`, history, recovery) blind to the Film.
- **Extend `admitRatedFilm` to write the claim (ADR 0166 option B).** Changes the semantics of an accepted writer, would not repair the 708 already admitted Films, and carries the larger blast radius ADR 0166 already named.
- **Direct SQL insert for the nine.** Rejected: unfenced, no receipt, no revision CAS, no idempotency.

## Consequences

After separate producer activation and an owner-approved backfill, the affected Films become markable without any reader change, and the rule closes the same gap for later Films. A trusted `letterboxd` claim now also exists for a Film whose lid equals its `letterboxd_short_code` alias; the claim's provenance names its basis, so a wrong claim is corrected by the existing owner-review and unlink routes, not by deleting rows. The Ratings projection becomes an input to a canonical write; the proof therefore re-reads it inside the same generation window and refuses on any ambiguity. Cost: one planner pass (about eight small reads) per candidate and at most one fenced batch.

## Recovery and migration boundary

Code rollback leaves written claims in place. A claim written by mistake is corrected through the owner-review path, with its receipt and provenance as the audit trail. This ADR authorizes no flag, Task, migration, import, write or cutover; the production backfill needs a separate owner-approved L3 plan (frozen cohort, read-only preflight, writer identity, fences, stop rules, expected row changes, rollback limits, event boundaries).

## Evidence

- **Original decision:** 2026-11-20, explicit Product Owner approval ([AIR-559 decision](https://trello.com/c/733sRAxu#comment-6b00b5d4f49dd64bcc597d54)).
- **Implementation:** dormant module `src/canonical-letterboxd-claim.js` and its offline tests (synthetic ids only), delivered by the implementation PR of AIR-559.
- **Dated verification:** the read-only cohort analysis of 20 Nov 2026 on the AIR-549 card (aggregates only); no production write recorded.
- **Uncertainty:** whether the Ratings alias of a lid is as authoritative as a verified admission receipt for every historical lid; the nine are expected to `pass`, which only a fresh private preflight can show.

## Follow-ups

Owner decision recorded above; the L3 plan and the backfill under [AIR-559](https://trello.com/c/733sRAxu); activation of the producer call sites; the owner's repeat acceptance of Started marks under [AIR-549](https://trello.com/c/BgwRv3uw).

## Amendment (Proposed, AIR-624): the claim planner also reads ledger `restricts` rows

**Status of this amendment:** Proposed. It is not in force. Decisions 1–6 above stay as accepted. Accepting this amendment does not authorize the reader switch, a claim write, a migration, a flag or a production run.

**Problem.** [ADR 0213](0213-film-identity-evidence-ledger.md) decision 8 names this planner as a later reader: it may also read `restricts` rows. [ADR 0215](0215-identity-evidence-full-model.md) section 8 states the rules every such amendment follows. Today `planLetterboxdClaim` decides only from Ratings marks, canonical claims and the retirement ledger. A `restricts` or `refutes` row cannot stop a `pass`, and nothing in this record says how a row may or may not lift that block.

**Decision (proposed).** `planLetterboxdClaim` keeps every proof in decision 2, including the authoritative Ratings marks (`identity`, `inferredPairs`) and the rule that an inferred or unverified Ratings link is `not_proved`. The ledger is an additional refusal of a candidate that decision 2 would newly pass. It is never a substitute for those marks and never a positive proof. Removing the Ratings marks is a later owner decision (the approved switch), not this amendment.

The planner asks one question: the normalized `same_work` of `letterboxd:<lid>` and `tmdb:<n>`. Rows of any other proposition, including Discovery `candidate_for` and retirement `same_work(tmdb_movie, tmdb_tv)`, are not evidence for or against this pair. The proposition has no Film subject, so `film_redirect` does not retarget it. A Film that decision 2 already refuses as a redirect source stays refused for that existing reason. The read is a bounded indexed select. It writes nothing ([ADR 0107](0107-get-head-read-side-effect-boundary.md)).

**Verdict contract.** The existing verdict enum, the existing reasons, caller routing and infrastructure behaviour stay.

- A held marker, an unreadable store or any other infrastructure failure still throws. It is never turned into a verdict.
- Decision 2 `conflict` stays `conflict` with its existing reason. Decision 2 `not_proved` stays `not_proved` with its existing reason. The ledger does not replace, rank or append over those outcomes.
- The `already` short-circuit (the Film already holds this lid as its one trusted claim) stays a no-op: no receipt, no revision, and no deletion. A later ledger row does not remove a stored claim and does not turn `already` into a refused write. Readback of an applied receipt stays decision 2b.
- Only a candidate that decision 2 would newly pass is classified below. The new reasons (`identity_evidence_restricted`, `identity_evidence_refuted`, `identity_evidence_unresolved`) appear only on that path.

**Effective rows.** Reduction follows [ADR 0215](0215-identity-evidence-full-model.md) decision 6. `seq` never decides precedence.

- A row with `scope_evidence_key` is a withdrawal of exactly the named row. Its `refutes` polarity says nothing about the proposition. It withdraws an assign and a reject the same way. A forward reference withdraws the named key whenever that key is present. A withdrawn row is not in force. Withdrawing an assign promotes nothing: it does not turn a weaker row into proof, and it does not lift a `restricts` block.
- A proposition-level `refutes` (no `scope_evidence_key`), from an owner or from a verified contradiction, is the only ledger `refutes` of the pair.
- Owner rows of this proposition are ordered by `source_order` only inside one causal scope. Numbers from different scopes are not compared, even when both are non-null. Within one scope the latest unwithdrawn owner row stands, so a later owner `asserts` supersedes an earlier owner proposition-`refutes` in that scope, and the reverse. `supersedes_key` remains the ADR 0213 re-check chain for the same proposition, route and scope; a superseded row is not in force. Owner rows do not use `supersedes_key`.
- Disagreeing owner rows with no `source_order`, or with `source_order` values that are not in the same causal scope, are an unresolved owner conflict.
- A reconstructed owner row (`origin = reconstruction`) counts for this negative reduction: it can withdraw the named key, and a reconstructed proposition-level `refutes` can refuse the pair. A reconstructed `asserts` is not positive proof and does not lift a `restricts` block. A live `asserts` does not become proof by standing next to a reconstructed one.

**Classification of a decision 2 pass.**

1. **Unresolved owner conflict.** The verdict is `not_proved`, reason `identity_evidence_unresolved`. It is never `pass` and never `conflict`.
2. **In-force proposition-level `refutes`.** The verdict is `conflict`, reason `identity_evidence_refuted`.
3. **`restricts`.** An in-force `restricts` row blocks the pass unless an in-force live `owner_statement` or an in-force live verified assert of this same proposition lifts it. The verified methods are `page_check` and `tmdb_detail_check` only. `alias_bridge` is a `film_has_id` row, not this proposition, so it neither lifts nor blocks. While the block stands, the verdict is `not_proved`, reason `identity_evidence_restricted`. A `restricts` row is not a `conflict`.
4. **What never lifts the block.** A reconstructed `asserts`, a null `source_root`, `known_alias` (either `source_scope`; an unknown scope ranks with `title_only` and is never the stronger variant), `title_year`, `title_year_search` and `title_only`. Two rows that share a `source_root` are one source. No current writer stores `known_alias` on this proposition; a row that did would still not lift.
5. **Absence.** No row for this proposition adds no refusal and is not proof, whether or not a coverage interval of a writer contains the pair. It does not mean the pair was checked, and it does not replace a Ratings refusal. A gap is not a block and not a clear.

**Write-time fence.** The fenced claim batch (decision 2a) re-reads this classification in the same batch as the claim. No new table, column, receipt kind or writer.

- A ledger change that leaves the classification a pass is not a moved source. The claim commits.
- A ledger change that makes the classification `not_proved` or `conflict` fails the batch. No claim is written. The receipt ends as a moved source with that verdict and reason. The receipt is never reported as `pass`.
- A re-read that cannot be completed fails the batch the same way a marker failure does today. It is not a `pass`.

**Routes, history and the check before activation.** This reader uses only `same_work(letterboxd:<lid>, tmdb:<n>)`.

- Live `restricts` on that proposition come from the inferred-admission route `letterboxd_export_import`. Live `page_check` asserts come from `ratings_diary`, `watchlist_admission` and `letterboxd_rated_archive`.
- History of the same shapes is family (a), imported under [ADR 0215](0215-identity-evidence-full-model.md) decision 7. Family (b) is Discovery propositions and is not this question. Family (c) writes no bridge row for these claims (choice 0215-8b = C); that gap is not a refutation and not coverage of a page check.
- `claim_alias_bridge` does not write this proposition, so its mode is not a precondition of this reader.
- The implementation GO re-reads, at that time, that the live routes above are `on` for the rows the deploy will read and that the family (a) import this reader relies on is the one already accepted for that history. A writer that is `off`, or a history family not imported, is a gap: absence stays rule 5, and the Ratings marks still decide. That GO is not this amendment.

**Not decided.** Any claim write, reader activation, or natural production readback. Those stay behind a separate implementation GO after this amendment is Accepted. No change to `started_mark`, to the Started route, or to a stored claim.

**Tests the implementation card must show, offline, on the real `planLetterboxdClaim` path and on the real fenced batch.**

- A `restricts` row with no qualifying live assert refuses a candidate decision 2 would newly pass. One qualifying live `page_check` or `tmdb_detail_check` assert lifts that block, and the Ratings marks still have to pass. A reconstructed assert, a null root, a `known_alias` row of either scope, and an unknown scope do not lift it. Two rows of one root count once.
- A proposition-level `refutes` is `conflict`. A scoped `refutes` withdraws only the named row, including a forward reference once that key exists, and withdraws an assign and a reject the same way. It does not refute the proposition. After the assign is withdrawn, a weaker row does not become proof and does not lift the block.
- Owner precedence: a later `asserts` in the same causal scope supersedes an earlier proposition-`refutes`, and the reverse. Disagreeing owner rows with a null `source_order`, and disagreeing owner rows whose non-null `source_order` values are not in the same scope, are `identity_evidence_unresolved`. A reconstructed owner `refutes` or scoped withdrawal still refuses or withdraws. A reconstructed owner `asserts` does not lift.
- Decision 2 `conflict` and `not_proved` keep their existing reasons. An infrastructure failure still throws. `already` writes nothing and deletes nothing, with and without a new ledger row.
- Absence of a row, inside a covered interval and in a gap, leaves the decision 2 verdict unchanged. A `film_redirect` does not retarget this proposition.
- In the fenced batch: a `restricts` or proposition-`refutes` inserted after the plan and before the commit writes no claim and the receipt is the moved-source verdict, not `pass`; a ledger insert that leaves the classification a pass still commits.

The [ADR 0215](0215-identity-evidence-full-model.md) section 10 reader rows that are not restated above are inapplicable because this reader never sees those rows: `known_alias` is not written on this proposition except to prove it would not lift, and a same-root `known_alias` plus `tmdb_detail_check` pair is a Discovery observation, not this `same_work`.

**Consequences.** A pair that the Ratings marks would accept can become `not_proved` or `conflict` because of a ledger row. The opposite does not happen: the ledger cannot create a `pass`. Rollback of the later reader change is a code rollback; claims already written stay.

**Selected option and decision date:** pending the Product Owner. **Approval source:** not yet recorded.

**Evidence used to draft, not a live readback.** Dated records of 29 Nov 2026: [E2a/E2c activation](../evidence/identity-evidence/air-704-e2a-e2c-activation-2026-11-29.md), [E2b activation](../evidence/identity-evidence/air-705-e2b-activation-2026-11-29.md), [family (a) import](../evidence/identity-evidence/air-621-e3a-import-2026-11-29.md). Those records are not a current writer-state claim.
