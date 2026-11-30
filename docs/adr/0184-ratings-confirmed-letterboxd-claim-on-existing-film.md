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

The planner asks one question, typed exactly: normalized `same_work(letterboxd_lid:<lid>, tmdb_movie:<n>)`. A row whose subject kind is `letterboxd_short_code` is a different proposition, even when the character string equals the lid. It does not restrict, refute or prove the lid pair. The same holds for Discovery `candidate_for`, retirement `same_work(tmdb_movie, tmdb_tv)`, `film_has_id` and every other relation. The proposition has no Film subject, so `film_redirect` does not retarget it. A Film that decision 2 already refuses as a redirect source stays refused for that existing reason. The read is a bounded indexed select. It writes nothing ([ADR 0107](0107-get-head-read-side-effect-boundary.md)).

**Verdict contract.** The existing verdict enum, the existing reasons, caller routing and infrastructure behaviour stay.

- A held marker, an unreadable store or any other infrastructure failure still throws. It is never turned into a verdict.
- Decision 2 `conflict` stays `conflict` with its existing reason. Decision 2 `not_proved` stays `not_proved` with its existing reason. The ledger does not replace, rank or append over those outcomes.
- The `already` short-circuit (the Film already holds this lid as its one trusted claim) stays a no-op: no receipt, no revision, and no deletion. A later ledger row does not remove a stored claim and does not turn `already` into a refused write. Readback of an applied receipt stays decision 2b.
- Only a candidate that decision 2 would newly pass is classified below. The new reasons (`identity_evidence_restricted`, `identity_evidence_refuted`, `identity_evidence_unresolved`) appear only on that path.

**Effective rows.** Reduction follows [ADR 0215](0215-identity-evidence-full-model.md) decision 6. `seq` never decides precedence.

- A row with `scope_evidence_key` is a withdrawal of exactly the named row. Its `refutes` polarity says nothing about the proposition. It withdraws an assign and a reject the same way. A forward reference withdraws the named key whenever that key is present. A withdrawn row is not in force. Withdrawing an assign promotes nothing: it does not turn a weaker row into proof, and it does not lift a `restricts` block.
- A proposition-level `refutes` (no `scope_evidence_key`) is a ledger `refutes` of this pair only. Owner rows come first ([ADR 0215](0215-identity-evidence-full-model.md) section 8). An in-force owner `asserts` of this proposition outranks a non-owner proposition-level `refutes`: that non-owner row does not make the verdict `conflict`. The owner `asserts` can lift a `restricts` block. The non-owner `refutes` never lifts one. An in-force owner proposition-level `refutes` is a `conflict` and is not cancelled by a non-owner assert.
- No accepted writer stores an `owner_statement` on this proposition. `discovery_owner` stores `candidate_for`, which this reader does not use. This amendment defines no causal scope for a future owner row of this proposition. Until the writer that introduces those rows defines that scope, owner rows here are not ordered against each other: a non-null `source_order` is not comparable with another, and any disagreement among them is unresolved. That includes a reconstructed owner row. `supersedes_key` remains the ADR 0213 re-check chain for the same proposition, route and scope; a superseded row is not in force. Owner rows do not use `supersedes_key`.
- Where a future writer has defined one causal scope and this amendment has been updated to name it, `source_order` compares only inside that scope, even when both values are non-null. Within that scope the latest unwithdrawn owner row stands.
- A reconstructed owner row (`origin = reconstruction`) counts for this negative reduction: it can withdraw the named key, and a reconstructed proposition-level `refutes` can refuse the pair. A reconstructed `asserts` is not positive proof and does not lift a `restricts` block. A live `asserts` does not become proof by standing next to a reconstructed one.

**Classification of a decision 2 pass.**

1. **Unresolved owner conflict.** The verdict is `not_proved`, reason `identity_evidence_unresolved`. It is never `pass` and never `conflict`.
2. **Owner tier, then other refutes.** An in-force owner proposition-level `refutes` of this proposition is `conflict`, reason `identity_evidence_refuted`. An in-force owner `asserts` of this proposition outranks a non-owner proposition-level `refutes`: the verdict is not `conflict` for that row. With no in-force owner row, a non-owner proposition-level `refutes` of this same proposition is `conflict`, reason `identity_evidence_refuted`. A `refutes` of any other proposition is neither.
3. **`restricts`.** An in-force `restricts` row of this proposition blocks the pass unless an in-force live verified `page_check` **asserts** this same proposition. An owner `asserts` also lifts it, when one is in force. `tmdb_detail_check` and `alias_bridge` are not stored on this proposition by any accepted writer, and a row of another proposition does not lift or block. While the block stands, the verdict is `not_proved`, reason `identity_evidence_restricted`. A `restricts` row is not a `conflict`.
4. **What never lifts the block.** A reconstructed `asserts`, a null `source_root`, `known_alias` (either `source_scope`; an unknown scope ranks with `title_only` and is never the stronger variant), `title_year`, `title_year_search` and `title_only`. Two rows that share a `source_root` are one source. No current writer stores `known_alias` on this proposition; a row that did would still not lift.
5. **Absence.** No row for this proposition adds no refusal and is not proof, whether or not a coverage interval of a writer contains the pair. It does not mean the pair was checked, and it does not replace a Ratings refusal. A gap is not a block and not a clear.

**Write-time fence.** The classification is an atomic guard inside the fenced claim batch (decision 2a), evaluated on the rows visible to that batch. A JavaScript read performed before the batch and then trusted is not this guard. No new table, column, receipt kind or writer.

- A ledger change that leaves the classification a pass is not a moved source. The claim commits.
- A ledger change that makes the classification `not_proved` or `conflict` fails the batch. No claim is written. The receipt ends as a moved source with that verdict and reason. The receipt is never reported as `pass`.
- A re-read that cannot be completed fails the batch the same way a marker failure does today. It is not a `pass`.

**Routes, history and the check before activation.** This reader uses only `same_work(letterboxd_lid, tmdb_movie)`.

- The live rows of that proposition are the initial slice, not the `identity_evidence_writer` controls. `WRITERS` lists `discovery_decision`, `discovery_owner`, `claim_alias_bridge`, `tmdb_retirement_decision`, `tmdb_retirement_application` and `lid_tmdb_attach` ([ADR 0215](0215-identity-evidence-full-model.md) decision 4). None of those is the inferred-admission `restricts` route or the Diary and Watchlist `page_check` routes. Those routes have no per-route `on` row. Their live coverage starts at the [ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md) A2 flip: after that flip, an eligible admission commit of this proposition has its row. The negative "no eligible commit for this key" is that A2 interval, not a control-table `on` interval.
- A controlled writer being `off` is a different fact. It applies only to a writer in `WRITERS`. `claim_alias_bridge` being `off` or `on` says nothing about this proposition. The dated E2a, E2b and E2c activation records are not proof for these `same_work` routes.
- The rated-archive `page_check` is stored as `letterboxd_short_code`. It is not a row of this proposition, live or in family (a).
- History of `letterboxd_lid` `restricts` and of the Diary or Watchlist `page_check` rows is family (a), where the import report lists that record as covered. A record the report does not list is inherited state, unknown, not a block and not a clear. Family (b) and family (c) do not write this proposition.
- An initial-slice coverage gap is not a writer `off`. It is a commit from before the A2 flip, a broken A2 interval, or a family (a) record left out of the import report. Absence in a gap stays rule 5. The Ratings marks still decide. Absence inside an unbroken A2 interval still adds no refusal: it means no eligible commit of this key in that interval, which is not proof that the pair was checked before the interval.
- The implementation GO, which is not this amendment, re-reads two things at that time and no `identity_evidence_writer` row for these routes: the accepted A2 authority and drain proof that admissions no longer commit on a pre-ledger version, and the family (a) import readback for the `letterboxd_lid` rows this reader will use. A failed re-read stops the activation. It does not turn a gap into a block.

**Not decided.** Any claim write, reader activation, or natural production readback. Those stay behind a separate implementation GO after this amendment is Accepted. No change to `started_mark`, to the Started route, or to a stored claim.

**Tests the implementation card must show, offline, on the real `planLetterboxdClaim` path and on the real fenced batch.**

- A `restricts` row of `same_work(letterboxd_lid, tmdb_movie)` with no qualifying live `page_check` of that same proposition refuses a candidate decision 2 would newly pass. One such live assert lifts that block, and the Ratings marks still have to pass. A `letterboxd_short_code` assert does not lift it. A `letterboxd_short_code` `restricts` or `refutes` does not change the lid verdict. A reconstructed assert, a null root, a `known_alias` row of either scope, and an unknown scope do not lift it. Two rows of one root count once.
- A non-owner proposition-level `refutes` of this proposition is `conflict`. The same polarity on `letterboxd_short_code` is not. An in-force owner `asserts` of this proposition outranks that non-owner `refutes`, so the verdict is not `conflict` for it, and the owner `asserts` can lift a `restricts` block. An in-force owner proposition-level `refutes` stays `conflict` despite a non-owner assert. A scoped `refutes` withdraws only the named row, including a forward reference once that key exists. It does not refute the proposition. After an assign is withdrawn, a weaker row does not become proof and does not lift the block.
- No causal scope is defined for owner rows of this proposition. Two owner rows that disagree are `identity_evidence_unresolved` even when both `source_order` values are non-null. A `candidate_for` owner row does not enter the reduction. A reconstructed owner `refutes` or scoped withdrawal of this proposition still refuses or withdraws. A reconstructed owner `asserts` does not lift.
- Decision 2 `conflict` and `not_proved` keep their existing reasons. An infrastructure failure still throws. `already` writes nothing and deletes nothing, with and without a new ledger row.
- Absence of a row, inside a covered interval and in a gap, leaves the decision 2 verdict unchanged. A `film_redirect` does not retarget this proposition.
- In the fenced batch, the guard is the batch itself: a `restricts` or proposition-`refutes` of this proposition that becomes visible only inside the batch writes no claim, and the receipt is the moved-source verdict, not `pass`. A row that leaves the classification a pass still commits. A separate read before the batch is not the proof of that race.

The [ADR 0215](0215-identity-evidence-full-model.md) section 10 reader rows that are not restated above are inapplicable because this reader never sees those rows: `known_alias` is not written on this proposition except to prove it would not lift, and a same-root `known_alias` plus `tmdb_detail_check` pair is a Discovery observation, not this `same_work`.

**Consequences.** A pair that the Ratings marks would accept can become `not_proved` or `conflict` because of a ledger row. The opposite does not happen: the ledger cannot create a `pass`. Rollback of the later reader change is a code rollback; claims already written stay.

**Selected option and decision date:** pending the Product Owner. **Approval source:** not yet recorded.

**Evidence used to draft, not a live readback.** The family (a) import record of 29 Nov 2026 ([AIR-621](../evidence/identity-evidence/air-621-e3a-import-2026-11-29.md)) is the history this reader may use for `letterboxd_lid` rows, and only as that dated record. The E2a, E2b and E2c activation records of the same day are not evidence that these `same_work` routes are covered. None of these records is a current A2 or import readback.
