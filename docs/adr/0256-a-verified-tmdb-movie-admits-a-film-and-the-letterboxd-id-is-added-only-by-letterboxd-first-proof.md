# ADR 0256: A verified, eligible TMDB movie is sufficient to admit a Film; the Letterboxd id is added only when a Letterboxd-first proof or stored verified evidence supplies it, and the automatic reverse lookup is retired

**Status:** Proposed  
**Original decision date:** not decided (the Product Owner approved the direction and the start of this design on 2026-12-13; the final ADR-specific disposition is pending)  
**Recorded at:** 2026-12-13, from `main` `1f2d6d30` plus the merged [#1495](https://github.com/vladimino/iptv-watchlist/pull/1495) (code and documents read at that head; no production readback, no upstream call)  
**Approval source:** not documented. Direction and start of design: [Product Owner direction, 13 December 2026](https://trello.com/c/K4S88IeS#comment-6b1ec630dc6d5a4e051f7f6c). That comment is **not** the final disposition required by the ADR merge gate and authorizes no production operation  
**Related work:** [AIR-825](https://trello.com/c/K4S88IeS) (this record; the former S4b scope is cancelled); [AIR-775](https://trello.com/c/JrqUlFXd) and [AIR-771](https://trello.com/c/JfHNRgxJ) (the amended records); AIR-824 (delivered dormant, never activated); PRs [#1480](https://github.com/vladimino/iptv-watchlist/pull/1480), [#1481](https://github.com/vladimino/iptv-watchlist/pull/1481), [#1488](https://github.com/vladimino/iptv-watchlist/pull/1488), [#1492](https://github.com/vladimino/iptv-watchlist/pull/1492), [#1495](https://github.com/vladimino/iptv-watchlist/pull/1495) (delivery evidence, preserved)  
**Supersedes:** None. It **amends** INV-2 of [ADR 0237](0237-d1-native-target-architecture.md) and decisions 2, 3, 4, 6, 7 and 10, the acceptance rows and the delivery graph (S4, S7, S8, S9, S11) of [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md), through the list in decision 9 only, and only when Accepted  
**Superseded by:** None

## Context

Confirmed facts (code and documents read; nothing run in production):

1. **ADR 0241 made the Letterboxd id a precondition of a TMDB-first Film.** INV-2 (ADR 0237) requires one positively verified identity and, for each scheme not verified, positive proof of absence. ADR 0241 decision 4 therefore says a TMDB-first input "whose lid is not verified creates no Film and stays pending as visible work state", and routes the missing id through the documented `https://letterboxd.com/tmdb/<id>` shortcut, which is a **resolve-or-import** with a side effect at a third party.
2. **That route cannot be activated without an upstream permission we do not have.** The offline work of AIR-825 delivered the dormant adapter, transport and owner Admin composition ([#1495](https://github.com/vladimino/iptv-watchlist/pull/1495) and predecessors) and one read-only diagnostic of one search page (an unreadable, client-rendered shell: no candidates, no recognised marker, no proof either way). The Controller's review of the Letterboxd pages found that the documented shortcut is a **browser** URL and that automated extraction is restricted by the terms of use; an owner GO is not permission from the upstream. No request to Letterboxd was sent.
3. **The product already has the bridge.** The film page shows a link to Letterboxd built from the TMDB id (`letterboxdTarget`, `public/app.js`; contract in [catalog API](../reference/api/catalog.md), AIR-384): for a catalog-only film whose `canonicalIdentity` is exactly `tmdb:<n>` and agrees with `tmdbId`, the icon opens `https://letterboxd.com/tmdb/<n>`. It is computed in the browser, never stored, never sent to the API and never fetched by us; a stored canonical `letterboxdUrl` wins. On Letterboxd the owner can add the film to the Watchlist or rate it, and those facts return through the **existing Letterboxd-first flows** (Watchlist, Diary, rated archive), which are adopted on the unified admission (ADR 0241 slice S5, delivered per the accepted amendments of that record).
4. **S2 already converges the two orders.** `planUnifiedAdmission` (`src/film-admission-unified.js`) accepts `lid: null` and plans a TMDB-only target; for a full pair it resolves the owner of **either** claim, follows redirects and either attaches the verified claims to the one owner (decision 3 rules 3 and 6) or reports `conflict`; ordered reservation (`admission:lid:` before `admission:tmdb:`) serialises the two sources. What is **missing** is only the TMDB-only commit: `verifiedPair` requires a lid and the proof kind, `unifiedStatements` requires both owned marks and the `same_work(letterboxd_lid, tmdb_movie)` evidence row, and the TMDB-first entry (`admitHeldFirst`) always runs a caller `acquire` for the other identity.
5. **The pending state is the cost.** A verified eligible movie would stay outside every lifecycle process (metadata, credits, poster, availability matching, prediction, search by its canonical title) until an upstream permission exists. [AGENTS.md](../../AGENTS.md) requires every known Film to enter all applicable lifecycle processes and forbids using a missing upstream fact as a permanent exclusion or fabricating one.

## Decision

### 1. A verified, eligible TMDB movie is sufficient to admit a Film

Amends INV-2 (ADR 0237) and ADR 0241 decisions 2, 3 and 4. The admission precondition becomes: **at least one positively verified Film identity**. Two verified schemes are written together when one proof establishes both (the LID-first path, unchanged). A TMDB-first input needs **only** its verified, eligible TMDB movie; the Letterboxd id of such an input is **unknown**.

- *Verified and eligible* means what the source already guarantees and nothing more: the TMDB movie document identifies a `movie` (not a TV id, not `adult`, not `video`), the existing presented-film eligibility policy (`policyExcludedPresentedFilm`) holds, and the TMDB id is not retired. This ADR adds no eligibility rule.
- The commit writes one fenced batch: the Film (mint `film:tmdb:<n>` or reuse the one existing owner), the trusted `tmdb` claim with the digest of the TMDB movie document it was verified from, the receipt tail of the single owned reservation `admission:tmdb:<n>`, and nothing about Letterboxd. **No claim is invented, no `unresolved` or `proven_absent` marker is persisted for the Letterboxd scheme, no work item, queue, retry state, backlog or debt is created for the missing id, and an unknown id is not proof that Letterboxd has no film.**
- INV-2 as amended: *An external id has a typed state per scheme: `verified`, `proven_absent`, `unresolved` or `conflict`; for a scheme that has not been looked up the reader sees `missing` (unknown), which is not persisted and is never absence. Admission needs at least one positively verified Film identity; `inferred` or untrusted evidence is never verification. A scheme with no verified value needs no proof of absence. `unresolved` and `conflict` never create another Film. A pending admission is work state and never a Film.* The `proven_absent` state remains modelled and fail-closed, with no rule enabled (ADR 0241 decision 6, unchanged); it is relevant to the **dormant TMDB-absent (lid-only) branch** of ADR 0217, which stays dormant and is not activated by this ADR.

### 2. The Letterboxd id arrives only from existing Letterboxd-first flows or stored verified evidence

- **LID-first sources keep their accepted proof** (redirect, complete page, no challenge, exactly one movie TMDB id agreeing with the TMDB document) and commit both claims, the page-check evidence and both receipts in one batch (ADR 0241 decision 4, LID-first; S5). They converge on the **TMDB owner**: if a Film already owns the verified TMDB claim (for example one admitted TMDB-only by Discovery), the commit **attaches** the verified lid claim to that same `film.id` (decision 3 rule 3); if the lid is held by another Film, or the owner holds a different trusted value, the result is the existing `conflict` with nothing written (rules 4 and 5, unchanged).
- **A verified lid already stored elsewhere** (ADR 0184 claim planner over a Ratings link, ADR 0255's accepted historical rule for the historical cohort) continues to attach through those accepted paths, with the ledger veto, revocation and scope unchanged.
- **There is no automatic reverse lookup.** No resolve-or-import request, no search probe and no background enrichment of missing Letterboxd ids is made, planned or required. A missing lid is not a gap of S9, not a prerequisite of S7 or S8 and not a Watchlist, Producer or readiness condition. The existing user link `https://letterboxd.com/tmdb/<n>` remains the user-initiated way to reach Letterboxd; it stays a navigation aid that is never stored and never proof, and the Watchlist/Diary/rated facts it may later produce are handled by the Letterboxd-first flows above. (To be confirmed in the S7 delivery, offline: that the page's link condition still holds once admitted TMDB-only Films carry `canonicalIdentity` `tmdb:<n>`; the code and the contract above already say so.)

### 3. Retained without change

Ordered reservation and the no-hold-and-wait protocol (decision 7), owner resolution before any mint and the in-batch re-assertion of owner sets, single-valued guards, retirement, ledger veto, redirects, CAS and receipts (decisions 3 and 5), the per-Film isolation and systemic stop of ADR 0228, the dormant lid-only branch, the Watchlist handoff of ADR 0232 (decision 11), ADR 0255 and S6 (inferred pairs stay candidates until the original code is verified), the Person and Film lifecycle contracts, and the shared `letterboxd` cooldown and Watchlist priority as mechanisms of the Letterboxd-first flows. No duplicate Film can result: the TMDB claim and the lid claim each have one trusted owner (`film_external_id_one_trusted`), and either arrival order converges on the one owner.

### 4. The actual S2 contract and the minimal implementation delta

Read at `main`; no test was run for this record. S2 already provides: the TMDB-only plan (`lid` null), owner resolution of one or both claims, `mint`/`attach`/`present`/`conflict`/`refused`/`redirect` outcomes, ordered reservation with both keys under one origin, the per-attempt receipt window, replay and the read-only `admitHeldFirst` hold. The delta, all in the existing coordinator and not a new resolver:

1. a pure **TMDB-movie proof** (`verifiedTmdbMovie`: id, kind, digest of the verified TMDB movie document) beside `verifiedPair`; no lid, no `same_work` evidence row, no short code;
2. a **TMDB-only statement set** beside `unifiedStatements` that reuses the same assertions (marker generation, target absent or present, redirect chains, owner sets, single-valued guard, retirement, `film_external_id_one_trusted`) for the `tmdb` scheme only, one owned mark `admission:tmdb:<n>` and the proof digest on the claim;
3. a **direct TMDB-first entry**: `admitUnified({tmdb, proof})` commits under the single TMDB reservation without the hold-release-reacquire step of `admitHeldFirst` (which exists only to run an `acquire` for the other id and whose gap of protection is documented in the code);
4. the **already planned S2 fixtures**, now including: TMDB-only then LID-first attach (one `film.id`, lid claim and evidence added atomically); LID-first then TMDB-first (`present`, nothing written); both simultaneously in both orders (one commit, the other `in_flight` then `present`/attach); replay and lost reply; crash after the reservation; conflict (second owner of either claim, a different trusted value, retired TMDB id); a TMDB-only Film is never attached to a different lid without the Letterboxd-first proof;
5. Discovery's adoption (S7) calls this entry from its verified-movie sweep through the existing unified commit; the legacy TMDB-first writer retires under decision 10 of ADR 0241 when its readers and writers are proven absent.

The TMDB-only proof's digest source and the exact legacy writes to preserve are confirmed in the S7 design against `src/film-admission.js` (the verified TMDB movie document is the current TMDB claim's evidence); this ADR does not decide them beyond "the TMDB document verified at admission".

### 5. Delivery graph (replaces the affected rows of ADR 0241; no card, SQL number or flag is created by this record)

| Slice | Change |
| --- | --- |
| S4 | **Cancelled.** The reverse-route adapter, authorized transport and its activation are not delivered or activated. The dormant code is retired (decision 6). |
| S7 | TMDB-first adoption: prerequisites **S2, S3, S5** (S4 removed); Discovery commits through the existing unified commit with the TMDB proof of decision 4; no negative-proof rule, no reverse lookup. |
| S8 | Unchanged except that its prerequisite no longer includes an activated S4; selection (a) and (b) of ADR 0241 decision 9 stand, and a verified movie without an owner is no longer owed a Letterboxd id. S13 and the ADR 0238 prerequisites stand. |
| S9 | Read-only historical reconciliation uses **stored facts only**: collisions, historical `film:<lid>` Films, inferred-trusted claims and ADR 0184 repair candidates, plus ADR 0255. A Film with a TMDB claim and no lid claim is **not** a gap by itself; its reverse-proof clause is removed. |
| S11 | Gains the retirement of decision 6 below. |
| S6, S10, S12, S13 | Unchanged. S6 residual scope stays as verified. |

The acceptance rows of ADR 0237 and ADR 0241 are adjusted accordingly: "Two absent external ids never admit a Film; one verified identity is required" stays; "a TMDB-first input whose lid is not verified creates no Film" and the TMDB-verified/lid-unverified scenario row become "admits with the Letterboxd id unknown"; the real-case-exception paragraph of decision 6 is withdrawn (no concrete Letterboxd-unresolvable case can block a Film).

### 6. Retirement of the dormant reverse-only code (after Accepted)

Identify by actual usage and remove, in S7 when the change is atomic and safe, otherwise in one minimal separate delivery only if needed: the dormant adapter, transport and verification modules (`src/letterboxd-reverse-resolve.js`, `src/letterboxd-reverse-transport.js`, `src/letterboxd-reverse-verification.js`), the owner Admin composition and its route (`src/admin/letterboxd-reverse-verification.js` and its registration in `src/worker.js`), the two null grants and their constants, their bundle entries and tests (`tests/letterboxd-reverse-*.mjs`, `tests/admin-reverse-verification-*.mjs`), and the runbook and reference sections that describe them. **Not removed:** the shared page parser (`pageEvidence`, S1), the claim, reservation and receipt mechanisms, the cooldown coordinator and Watchlist priority, the typed evidence family of S3 (retained as modelled; whether its refusal writer keeps any caller is decided by usage at S7), and the **historical evidence** (dated records stay; they are marked superseded, never rewritten). Until then the dormant code has no caller and no grant; nothing changes at runtime.

### 7. What is not decided here

No schema, migration, flag, Scheduled Task, backfill, import, cutover or activation; no upstream call (the request drafted for Letterboxd is **withdrawn** and was never sent); no change to ADR 0255, to the dormant lid-only branch or to any other card's approvals or pins (AIR-930 H3 and AIR-743 continue independently); no new research or census; no change to the user link. The implementation of S7 after Acceptance needs no further implementation GO (AGENTS.md, accepted ADR is implementation authorization); production activation keeps its own gates.

## Alternatives considered

- **A. Keep the automatic resolve-or-import (ADR 0241 as written).** Rejected here: it needs an upstream permission we do not have, makes every TMDB-first Film wait for it, and turns a documented browser shortcut into unattended automation.
- **B. Keep the strict gate and leave TMDB-first inputs pending until a verified lid arrives.** This was the previous standing choice. Rejected: it keeps eligible films outside the lifecycle indefinitely for a fact the owner does not require, and invites a standing backlog or an absence proof.
- **C. Admit on TMDB with the Letterboxd id unknown; attach it from Letterboxd-first proof (chosen).** Smallest change: reuses S2, S5 and the user's own Letterboxd actions; removes a dependency, a transport and a store of debt.
- **D. Persist a typed `letterboxd: unresolved` on the Film.** Rejected: it creates a durable debt and a fake state; "unknown" is read-side only.
- **E. Build a periodic LID enrichment.** Rejected: it recreates the reverse lookup under another name.

## Consequences

Advantages: every verified eligible movie enters all lifecycle processes at once; no upstream permission, transport, grant or absence proof is needed; the amount of dormant code and of cross-card prerequisites drops; the two admission orders keep converging on one `film.id`.

Costs and risks: a Film admitted TMDB-only has no lid until a Letterboxd-first source supplies one (readers see `missing`; no feature may require it); the TMDB-only commit is new code in the most guarded part of the system and must carry the fixtures of decision 4; the amendment edits accepted records, so it takes effect only through the owner's disposition; the retirement removes tested but never-activated code, which is irreversible except by revert.

## Recovery and migration boundary

This record is documentation only; reverting it is an ordinary documentation revert and changes no data. It authorizes no operation. After Accepted, S7 and the retirement are ordinary reviewed deliveries; a code rollback never reverts D1 or R2 data or markers, and a committed TMDB-only Film is not undone by a revert (a later verified lid attaches to it as in decision 2).

## Evidence

- **Direction:** [Product Owner direction](https://trello.com/c/K4S88IeS#comment-6b1ec630dc6d5a4e051f7f6c), 13 December 2026, quoting the owner's reasoning about the existing TMDB redirect link and approving simplification; previous Controller reviews on the same card (the shortcut is a browser URL, automated extraction is restricted, the owner GO is not permission from the upstream).
- **Implementation:** none. Dormant AIR-825 delivery evidence is preserved: [#1480](https://github.com/vladimino/iptv-watchlist/pull/1480) (RCA), [#1481](https://github.com/vladimino/iptv-watchlist/pull/1481) (inert diagnostic), [#1488](https://github.com/vladimino/iptv-watchlist/pull/1488) and [#1492](https://github.com/vladimino/iptv-watchlist/pull/1492) (one diagnostic run and cleanup), [#1495](https://github.com/vladimino/iptv-watchlist/pull/1495) (direct first import, no recognizer).
- **Dated verification:** offline code reading at `main` `1f2d6d30` + #1495 (`src/film-admission-unified.js`, `src/film-admission.js`, `public/app.js`, `docs/reference/api/catalog.md`, the reverse modules and their callers: the only caller of the reverse modules is the Phase 1 Admin route in `src/worker.js`). No production readback, no upstream call, no test run for this record.
- **Uncertainty:** the TMDB-only proof's exact digest source and legacy parity (S7 design); the page link's condition on every film surface (S7); that Letterboxd-first flows will reach every TMDB-only Film (they will not, and the design does not require it); the planned fixtures have not been run.

## Follow-ups

S7 (TMDB-first adoption without a Letterboxd id) and the retirement of decision 6, as ordinary deliveries after Acceptance; AIR-771/AIR-775 prerequisites replace the cancelled S4b prerequisites on AIR-825 (the Coordinator owns the roadmap and checklists).
