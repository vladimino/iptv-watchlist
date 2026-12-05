# ADR 0241: One Film admission commits a Film only with verified identity, typed external-id state and evidence, and every Film-creating path goes through it

**Status:** Proposed  
**Original decision date:** not decided  
**Recorded at:** 2026-12-05, from `main` `2c5a063` (code read at that head; no production readback); revised the same day after the independent architecture review of PR head `b159d3b`  
**Approval source:** not documented (the ADR merge gate applies: this record must stay `Proposed` and unmerged until the Product Owner's ADR-specific decision is recorded by the Delivery Controller; the independent review is not that decision)  
**Related work:** [AIR-775](https://trello.com/c/JrqUlFXd) (this record); inputs [AIR-749](https://trello.com/c/CUd1OuQ0) (accepted audit, finding "identity at admission") and [AIR-771](https://trello.com/c/JfHNRgxJ) / [ADR 0237](0237-d1-native-target-architecture.md) (INV-1 to INV-4, INV-12, INV-15, decisions 3, 8 and 10). Cards whose disposition this record only proposes: [AIR-624](https://trello.com/c/g3Ka7qFa), [AIR-697](https://trello.com/c/hgcBWBXg), [AIR-711](https://trello.com/c/f4Q3DTBX), [AIR-710](https://trello.com/c/EUgZ2PX0), [AIR-743](https://trello.com/c/4WmOiVM0). Independent of: [AIR-768](https://trello.com/c/rYrPyzwa), [AIR-769](https://trello.com/c/z96Skw6c), [AIR-772](https://trello.com/c/zUDQ3UiI), Canonical Person and Events.  
**Supersedes:** None. As accepted it **amends** the clauses listed in "Amendments to Accepted records" and takes effect only through that explicit list.  
**Superseded by:** None

## Context

[ADR 0237](0237-d1-native-target-architecture.md) already fixes the target: one permanent `film.id`, typed per-scheme external-id state (INV-2), indexed reads without external calls or writes (INV-3), explicit conflict resolution (INV-12) and preserved per-Film isolation, veto and Watchlist freshness (INV-15). Its decision 3 says a Film row is created only by admission and names one documented exception. This record does not re-decide any of that, does not weaken INV-2 and does not reopen the cancelled lid-only branches. It defines **the one admission contract** that makes the invariants true in code, and the transition to it.

### What the code at `2c5a063` does (read, not run)

Every path that can create a Film or give it an external identity, with its actual proof, and whether it is reachable, dormant, offline or a test seam. "Reachable" means the code can run when the documented marker or route is open; whether it is **activated** is a live fact that this record did not read.

| Path | Writer and proof | Creates / claims | State | Target |
| --- | --- | --- | --- | --- |
| Producer `film_facts` unit (`planFilmWrite`, `src/canonical-producers.js:141`; `writeFilmFacts`, `src/canonical-film-writers.js:307-331`; EPG units, `src/canonical-epg-producer.js`) | no `requireExisting`; the id `film:tmdb:<n>` is taken from the prefixed source key with no owner lookup and no Letterboxd state. The only guard asserts that no other Film holds the TMDB row (`:323-331`) | creates the Film, no claim of any other scheme | reachable and bundled (the writer comment: "the upsert creates the Film, as the EPG Film producer relies on") | `requireExisting: true`; an unknown key goes to admission through the durable handoff of decision 9 |
| Discovery admission (`admitDiscoveryFilms`, `planAdmissionFilm`, `src/canonical-discovery-admission-producer.js`; bounds `ADMIT_PER_CALL=10`, `SWEEP_PER_CALL=5`) | verified Discovery movie key `tmdb_<n>`; `tmdb_tv*`, unverified and TV entries refused. The owner is the trusted `tmdb` claim holder, else `film:tmdb:<n>`; a Film holding a different trusted TMDB value is `identity_collision` | the Film with the TMDB claim; the Letterboxd state is neither read nor recorded | reachable at the Film/Person route `open` | the same trigger, through the unified commit |
| Watchlist, Diary bridge, rated archive (`admitVerifiedFilm`, `src/letterboxd-admission-d1.js`, to `admitRatedFilm`, `src/film-admission.js:113-115`; owner by `resolveAdmissionFilm`, `:50-62`) | page check of `boxd.it/<lid>` plus exactly one movie TMDB id and an agreeing TMDB document (`verifyPage`, `src/letterboxd-diary-identity.js`). The owner is looked up by the **TMDB** claim only | `film:tmdb:<n>` (or the TMDB owner), trusted `tmdb` claim, the lid only as the alias `letterboxd_short_code` | reachable at the admission marker `d1` | the same proof; both claims resolved and written in one batch |
| Trusted `letterboxd` claim (`src/canonical-letterboxd-claim.js`, ADR 0184) | Ratings link, canonical TMDB ownership and absence of competing claims, re-asserted in the fenced batch | claim on an **existing** Film, creates nothing | active producer (per its header) | kept as the repair and historical path |
| **Inferred baseline import** (`admitInferredFilm` `src/letterboxd-facts.js:698`; `admitInferredAtD1` `:725`; call sites `:1020`, `:1051`) | exact original title and unique year to a TMDB candidate `n` for the export's `boxd.it` code `A`; the evidence row is `restricts` ("never proof"). **Before** the canonical batch, inside the owned attempt, `linkEffects` writes the inferred mark and the Ratings link `A` to `n` (`:1026-1061`); the canonical batch (`admitVerifiedFilm` kind `inferred_import` to `admitRatedFilm`) then writes a trusted `tmdb` claim. The link stays when the batch is refused (`refused_after_link`). Before the marker `d1` the R2 receipt of ADR 0105 is written | the Ratings link and `film:tmdb:<n>` with a trusted claim | **Reachable** only through the owner Admin archive apply (`src/admin/letterboxd-archive-apply.js`: owner assertion, same-origin `X-IPTV-Admin-Action`, signed capability confirmation with pin, `commitBaselineChunk` at `:450`) and, for the D1 path, the admission marker `d1` (`admission_closed` otherwise). Whether it is **activated** was not read | an inferred pair is a candidate only (decision 4) |
| Lid-only admission and the owner recheck (`admitLidOnlyFilm` `src/film-admission.js:280`; `src/letterboxd-lid-attach.js`; `H1_RULES` empty in `src/domain/letterboxd-lid-only-proof.js`) | dormant by construction | `film:lb:<lid>` | dormant | not activated here |
| Historical import and backfill (`writeFilm` in `src/canonical-repository.js`; `scripts/d1-backfill.mjs`, `scripts/offline-import.mjs`) | the R2 lifecycle record | including `film:<lid>` (406 historical Films, each now also holding a trusted TMDB identity, [ADR 0217](0217-source-independent-film-admission.md)) | offline, not a runtime writer | historical reconciliation only |
| `mergeFilms` (`src/canonical-mutations.js`) | owner-gated | `film_redirect` | bundled; no runtime caller found by the targeted search | explicit correction path |
| Metadata, dictionary, external ids, persons, catalog enrichment, localization | `requireExisting: true` | nothing | reachable | unchanged |

The absence of a path from this table is not evidence that none exists; it covers what the targeted search of `INSERT INTO film`, `film_external_id`, `requireExisting` and the callers of `writeFilmFacts` and `mutateFilm` found.

### Established facts that shape the design

1. **Convergence is accidental today, and owner lookup is one-sided.** TMDB-first sources create the Film with the Letterboxd state unknown. Letterboxd-first sources derive the TMDB id from the page. Both look up the owner by the **TMDB claim only** (`resolveAdmissionFilm`, `planAdmissionFilm`); a Film that holds the lid but not the movie id is not found. The mint id `film:tmdb:<n>` is only the fallback when no TMDB owner exists, so "same deterministic id" holds for new Films and not for the historical ones whose owner has another spelling (`film:<lid>`, a slug, a non-literal id). The shared guards (assertion that no foreign TMDB row exists, revision CAS, the partial unique index `film_external_id_one_trusted(scheme, value)`) stop the same *value* from living on two Films; they do not stop a **second trusted value of one single-valued scheme on the same Film**, and `planAdmissionFilm` checks that only for `tmdb`. The verified lid is attached later, in a separate batch.
2. **No code asks "which Letterboxd Film belongs to this TMDB id".** The `letterboxd.com/tmdb/<n>` shortcut appears only as a navigation link that the browser builds ([catalog reference](../reference/api/catalog.md#letterboxdurl)); nothing in the repository fetches it or records how it answers.
3. **The documented shortcut is not a read-only lookup.** As cited by the independent review of this PR (these two pages were **not** fetched in this session and are quoted as cited): Letterboxd's [Film data and import shortcut](https://letterboxd.com/about/film-data/) documents that `/tmdb/<movie id>` **forces an import if the film is absent and then redirects**; its [import policy](https://support.letterboxd.com/hc/en-us/articles/15269062752783-I-see-a-film-entry-on-TMDB-why-isn-t-it-on-Letterboxd) describes entries it does not import (Video, Adult, TV), exceptions and a manual import for residual cases. The operation has an upstream side effect on a third party's catalog.
4. **The existing page parser does not see the lid on a real page.** [AIR-678](../evidence/letterboxd/air-678-h1-real-markup-2026-11-27.md) shows the lid in `<input id="url-field-film-N" value="https://boxd.it/<lid>">` and the canonical path in `og:url`; `pageEvidence` reads `link rel=shortlink/canonical` tags real pages do not carry (`tests/letterboxd-real-markup-h1.mjs` pins this). Extending it with those fields is an ordinary change with regression fixtures.
5. **Observed populations, not completeness.** The [AIR-627 census](https://trello.com/c/IOERZ9GI#comment-6b067313f616e5e51d1db9e1) found 13 393 Films, 13 389 with a trusted TMDB movie, 4 with a TMDB TV id and no pure lid-only Film; the [AIR-659 final](https://trello.com/c/GsNNdLck#comment-6b0af974d726ee4c4f68fa50) recovered 20 of 20 with verified TMDB and lid; AIR-678 inspected 25 pages, all TMDB-linked, two of them TV. The independent review reports 21 Discovery keys whose TMDB owner has a non-literal id; that figure is quoted, not re-derived here.
6. **TMDB-first input is already a verified movie id.** Discovery refuses TV and unverified entries before admission; `tmdb` and `tmdb_tv` are separate schemes. The existing eligibility policy is `policyExcludedPresentedFilm` (`src/sources.js`, the ADR 0154 documentary and concert fences) plus the TMDB movie/TV separation and `include_adult=false` in the existing searches. Letterboxd's own import exclusions are **not** assumed identical to these, and this record creates no new product exclusion.

## Decision

### 1. One logical admission owner, reusing the existing coordinator and fenced batch

Admission is the only operation that creates a Film row. Its logical owner is the existing D1 admission coordinator ([ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md), [ADR 0217](0217-source-independent-film-admission.md) decision 5): a source supplies a **source reference** and its evidence; the coordinator verifies, decides and commits. No new resolver, queue, service or scheduler is added. The commit uses the existing fenced `mutateFilm` batch (marker generation, per-Film revision CAS, applied receipt tail, [ADR 0227](0227-commit-time-compatibility-fence-for-identity-evidence-writers.md) fence).

| Kind | Owner | Contents | Is it a Film |
| --- | --- | --- | --- |
| Source work state | the source domain | Watchlist `watchlist_admission_pending`, rated candidate rows, Discovery observation and decision | No: never searchable, never in a lifecycle process |
| Canonical control state | the coordinator | keyed receipts and intents, retries, attempt windows | No |
| Canonical facts | the Film/Person domain | Film, claims, aliases, redirects, evidence rows | Yes |

### 2. What a commit contains, and the typed states

One admission commit is **one fenced batch** that writes, together: the Film row (or an update of the one existing owner); every claim verified by the proof; the evidence rows of the proof; the typed state of every scheme that is not verified; and the receipt tail. There is no later separate step that attaches a verified lid to a Film that was just admitted. The admission precondition is INV-2 as written: at least one positively verified identity and, for each scheme that is not verified, positive proof of absence.

| State | Meaning | Where it lives |
| --- | --- | --- |
| `verified` | proof rule satisfied | a trusted claim in `film_external_id` plus its evidence |
| `proven_absent` | positive proof of absence under a recorded proof rule and an **authoritative classification** of the upstream answer (decision 6) | an evidence row of the ADR 0213 ledger keyed by the deterministic proposition (scheme, source id), carrying the proof digest and the observation time; read only through a new reader amendment (ADR 0215 decision 8) |
| `unresolved` | timeout, rate limit, challenge, import not completed, unreadable or truncated answer, an unclassified refusal, unproven absence | **never persisted on a Film**; it is the receipt's retry state at the source and, if no Film exists, the pending work state |
| `conflict` | two owners, a disagreement, a ledger veto, a second trusted value | typed refusal with evidence retained (ADR 0213, 0215 decision 6, 0228, INV-12); never resolved by guess |

`unresolved` and `conflict` never create a Film and never a second one.

### 3. Owner resolution before any mint

The commit resolves **every** verified claim to its owner set and follows `film_redirect`, then applies these rules in order:

1. owners are the Films holding a trusted, non-conflicting claim of **any** verified scheme of the input (the TMDB claim and the lid claim), after redirects, excluding retired ids and ids under a ledger veto;
2. **no owner** and a valid proof: mint `film:tmdb:<n>` (ADR 0217 decision 4, a stable entity key, not a current external identity). This is the only case that creates a Film;
3. **exactly one distinct owner**: reuse it irrespective of how its id is spelled (`film:<lid>`, a slug or a non-literal id) and add only the claims the proof verified;
4. **two distinct owners** (the TMDB claim on one Film, the lid on another): `conflict`, nothing written, evidence retained, owner review;
5. an owner that already holds a **different trusted value of a single-valued scheme** (`tmdb`, `letterboxd`) than the proof's: `conflict`. The partial unique index does not enforce this, so the batch asserts it explicitly: `NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value<>? AND trusted=1 AND conflicting=0)` for each single-valued scheme being claimed;
6. a trusted hit on the **input** key (an existing Film found by the TMDB id) does not settle the other claim: the lid claim is added only by verified evidence through this commit or the ADR 0184 path, and a missing lid claim on an existing Film stays a typed `missing` for readers; it does not block the Film's lifecycle and it is not manufactured.

The owner sets, the single-valued guard, retirement and veto are **re-asserted inside the fenced batch** (not only read before it), extending the TMDB assertions of `film-admission.js:~108-109` to the lid. Correction, revocation and split stay explicit, lossless and owner-gated (INV-12); nothing here merges Films.

### 4. The three admission routes

**LID-first** (Watchlist, Diary bridge, rated archive) keeps the accepted proof: redirect, complete page, no challenge, exactly one movie TMDB id agreeing with the TMDB document. The commit now includes the verified `letterboxd` claim (the proof already established the lid) under decision 3, instead of the alias alone followed by a later ADR 0184 step. The Watchlist freshness path is otherwise unchanged and has no dependency on the TMDB-first route.

**TMDB-first** (Discovery, and the durable handoff of decision 9) receives a verified movie id and needs the Letterboxd state. The operation is the documented shortcut `/tmdb/<movie id>`, which is a **resolve-or-import**: it can make Letterboxd import the film and then redirect. It is therefore modelled as a third-party operation with a side effect, not as a read-only lookup:

- it is **per TMDB id, once**: the result (a verified relation, or a classified refusal) is reused; a replay after success returns the same relation; it is never repeated on a hunch;
- it runs only through an **authorized transport** under a scoped activation. The shortcut being documented for a browser is not permission or capacity proof for unattended bulk calls; the authorization, the rate and the owner of that upstream side effect are an explicit gate of slice S4, and no call is made by this record or before that gate;
- it honours the existing shared `letterboxd` cooldown (a 429, 403 or challenge pauses the scope), the transport/not-now/gone/definite classes (ADR 0207 decision 4b) and yields to Watchlist checks.

A relation is **verified** only when, together: the answer lands on `/film/<slug>/` with a complete body and no challenge page; the page's own `data-tmdb-id` equals the requested id and its TMDB type is `movie`; the lid is read from the page's own `url-field-film-N` value and the `og:url` path equals the landing path; and the ledger veto and the claim predicates of ADR 0184 hold. A further `boxd.it/<lid>` hop is not required for a relation verified this way and is added only if fixtures show a mismatch the page fields cannot detect.

| Observation | State | Result |
| --- | --- | --- |
| verified relation as above | `letterboxd` verified | commit under decision 3 |
| challenge, 403, 429, timeout, 5xx, network error, import not completed or still pending | `unresolved` (temporary) | no Film, no attempt spent, cooldown and backoff |
| several candidates, slug/lid/TMDB disagree, TV/movie mismatch | `conflict` (ambiguity) | no Film; evidence retained; owner review class |
| an **explicit policy refusal** that Letterboxd documents and that is classified (Video, Adult, TV, a refused import) | `unresolved` until classified authoritative; then evidence of decision 6 | never silently treated as an error and never as "not found" |
| a generic 404 or refusal, an unclassified answer | `unresolved` | **never** `proven_absent` |
| an authoritative, classified refusal (decision 6) | `proven_absent` with evidence and validity | commit with the typed absence evidence |

**Inferred pairs** (ADR 0104/0105) are not verification and are not allowed to attribute anything before verification. For an export item with its own code `A` and a title/year candidate `n`:

- the pair is a **candidate**. It settles only when the **original source reference `A` is itself verified**: the LID-first proof of `A` returns a TMDB id `n'`. If `n' = n` the candidate is confirmed and `A` is admitted under decision 3 (an existing Film for `n` is reused, and the lid claim is added by that evidence). If `n' ≠ n` it is a **conflict**: the candidate is refused, the candidate and the export facts are preserved as evidence, and `A` is never settled with a different lid's result;
- a reverse lookup of `n` that returns a lid `B` proves `n ↔ B`, **not** that the rating for `A` belongs to `n`. It may be used only as a cross-check and settles `A` only if `B` equals `A` (the same `boxd.it` code, or a proved short-code or redirect equivalence);
- an item with an **unknown or unproved original code** stays a candidate (`needs_review`); nothing is admitted or linked for it;
- an **existing candidate Film** for `n` is not attached to `A` without that verification;
- the **pre-canonical effect retires too**: the inferred mark and the Ratings link `A` to `n` written by `linkEffects` before the canonical batch are not written until the original reference is verified. Until then the export's rating facts stay observations keyed by `A` (INV-4); links and marks already written are preserved unchanged as lineage. This touches the Ratings domain's linking and is therefore coordinated with the personal-facts domain ADR; it is a prerequisite of the adoption slice, not an assumption.

### 5. Commit-time constraints

The batch asserts, inside the fenced commit: the marker generation; the per-Film revision CAS of every touched Film; no `film_redirect` source; the owner sets of decision 3 for each claimed scheme; the single-valued guard; the unique owner of every claim (`film_external_id_one_trusted` already enforces one trusted owner per scheme and value); the ledger veto and revocation predicates of ADR 0184 / [AIR-624](https://trello.com/c/g3Ka7qFa); retirement of a claimed TMDB movie id; the exact proof digest recorded for each claim; and **every owned attempt** of decision 7. A failed assertion fails the whole batch, rereads, re-plans (a Film that now exists becomes an existing-Film outcome) and never partially writes.

### 6. Typed absence, refusal, validity and revalidation

`proven_absent` is evidence, not a permanent truth, and a stable proof-rule version or a repeated generic 404 cannot prove permanence. A record carries the observed answer class, the observation time, the proof-rule version and digest. It is valid only while the **upstream coverage** it observed is unchanged: it is revalidated when the proof rule changes, when upstream coverage is reported or observed to change (for example an import-policy change, or the TMDB classification of the entry changing between movie and TV), when an owner asks, or when a later verified relation arrives (which attaches to the same Film; it is not a second Film). A withdrawal is the ledger's scoped withdrawal (ADR 0213 decision 6). Absence is per deterministic key and never "not checked" (ADR 0215 decision 8). The ADR does not choose a fixed re-check period; a period is a tuning value set at implementation from evidence.

**No hypothetical negative control is a global prerequisite.** The route and parser are verified on the normal path with fixtures. The only isolated exception is a **real eligible movie** (a TMDB movie that passes the existing eligibility policy) for which Letterboxd cannot produce a lid. If a real case occurs, only that concrete problem is raised to the owner as a material choice, with the minimal way to settle it; until then it stays `unresolved`, visible with a typed reason, the existing attempt cap and the existing owner-review class. It is not silently indefinite and it is not a product decision to leave Films pending. Current production behaviour is unchanged until the gate's cutover.

### 7. Cross-scheme concurrency: ordered reservation, no hold-and-wait

Receipts give one `operation_key` per row and uniqueness per `(origin, operation_key)` for unresolved rows; they are not global identity locking. The coordinator today picks the lid key before it reacquires the source. The protocol below is executable on those primitives and adds no table:

- **One namespace.** The admission keys `admission:lid:<lid>` and the new `admission:tmdb:<n>` live under **one origin** (the existing admission origin); the Discovery adoption slice moves its admissions onto it. Receipts of other origins stay as history. This is an amendment of ADR 0207 decisions 2 to 4, not a retain.
- **Total order.** Keys are ordered by the string order of the key (`admission:lid:` before `admission:tmdb:`). An attempt acquires keys in ascending order.
- **Start.** An attempt reserves the key of the identity it knows first: a LID-first attempt the lid key, a TMDB-first attempt the TMDB key. The unavoidable duplicate work is the initial independent discovery before the pair is known (a page check and a reverse lookup may both run); nothing here promises zero duplicate upstream calls.
- **Upgrade when the other key becomes known.** If it sorts after the held key, the attempt reserves it as a second receipt row for the same target (a non-blocking insert guarded by `operationHistoryCondition`) while keeping the first. If it sorts **before** the held key, the attempt **releases** the held key (the existing abandon of its own receipt), reserves the lower key and then the higher one in order. The proof it already obtained is kept in the attempt (`pendingEvidence`); only cheap reservations repeat. An attempt never waits on a lower key while holding a higher one, so no cycle of waits can form; the wait on a higher key ends when its holder commits, releases or expires.
- **A live reservation of either key is `in_flight` for the other source.** From that moment the second source makes no external call for that movie or lid. Expiry and crash use the receipt's attempt window and the existing `reconcile` (validate against current state, abandon or replay).
- **Commit.** The canonical batch asserts that **each** owned receipt is the current pending attempt of this request and marks both applied in the same batch (the applied tail is extended from one receipt to the owned set). A stale attempt writes nothing; a late writer's stale plan fails its owner and revision assertions and becomes the existing-Film outcome.
- **Per-Film isolation and systemic stop** ([ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md), [AIR-711](https://trello.com/c/f4Q3DTBX)): one Film's refusal, unreadable proof or conflict never blocks the others; a closed marker, a moved generation or a failed fence still stops the pass.

The focused offline cases (LID-first then TMDB known, TMDB-first then lid known, simultaneous, crash after the first reservation, expiry during an upgrade, lost reply, late writer) are **planned** as fixtures of slice S2; none has been run for this record, and no fairness guarantee is claimed beyond the bounded wait.

### 8. Readers

`getById`, `getByLID` and `getByTmdbId` stay ordinary indexed reads of one Film with no external call, no write and no cross-domain attribution; typed missing, conflict and unavailable are preserved. Historical reconciliation and merge logic is not hidden inside a runtime reader.

### 9. Producers, the `film_facts` bypass and the durable handoff

Every producer that writes facts about a Film uses `requireExisting: true`. Today a producer that never creates a Film refuses a missing one **before any receipt exists** (`src/canonical-producer-adapters.js:75`), so a plain refusal is not durable work and "picked up by admission" would not be a guarantee. The end-to-end contract is:

- **Source fact and selection.** An unknown EPG Film is a published-generation member whose TMDB movie id has no trusted owner. That is a computed, indexed selection (an anti-join of the published members against the `tmdb` claims), the same kind as the Discovery sweep of current admissions without a canonical Film. It does not depend on Discovery membership and does not need another EPG cycle to be rediscovered.
- **Retry owner.** The admission coordinator, with its keyed receipts, attempt windows and next-due times; the unit is refused per unit (`film_person_precondition`, counted and visible, per-Film isolation preserved).
- **Resumption.** After a successful commit the original EPG film-side facts are applied by the Producer's own due selection (the owner now exists), using the existing run and receipt machinery and the fast recovery tick of [ADR 0238](0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md), with no new scheduler. Availability is read by TMDB id from the published generation and is not lost while the Film is absent. If the run record cannot carry the owed unit durably, the one justified addition is a typed `awaiting_admission` state on the unit's receipt, because the alternative is recovery that depends on another EPG cycle.
- **Acceptance is no-loss and recovery, not a delay measurement.** Slice S8 is accepted only when a test shows that an unknown-Film unit is neither dropped nor stuck after a failed admission, a restart and a lost reply, and that it resumes after admission.

### 10. Retirement

| Replaced | Exit condition |
| --- | --- |
| The `film_facts` Film-creating branch | no producer path calls the writer without `requireExisting`, proven by the slice test and the code search, **after** the handoff of decision 9 is accepted |
| The alias-only `letterboxd_short_code` as the stand-in for a verified lid claim in readers | every verified admission writes the claim and no reader needs the alias for identity |
| The Ratings-specific bridge as a **permanent prerequisite** of a lid claim ([AIR-624](https://trello.com/c/g3Ka7qFa) scope) | the admission proof carries the claim; the bridge stays the repair path for historical Films only |
| The trusted-claim effect **and the pre-canonical Ratings-link effect** of the inferred import, and its R2 receipt branch (ADR 0105) | the inferred route yields candidates only; history is preserved |
| The Watchlist handoff and acknowledgement of [ADR 0232](0232-watchlist-admission-wakes-discovery.md) | **not retired by this record**: see decision 11 |

### 11. Watchlist freshness and the handoff

[AIR-697](https://trello.com/c/hgcBWBXg) and [ADR 0232](0232-watchlist-admission-wakes-discovery.md) are retained as written. The occurrence (the `watchlist_change` row), the acknowledgement that settles only when every relevant slot of the pinned generation is assigned or positively absent, the preserved SLA clock (`letterboxd_slot.closed_at`) and the absence of intentional waits are requirements on admission, not mechanisms it replaces. Unified admission does not replace the specialised handoff; a future simplification must prove an equivalent settle rule and the same clock before it can retire it. The LID-first path has no dependency on the reverse lookup. The remaining coupling is indirect, through the shared `letterboxd` scope, and is handled by priority and cooldown (decision 4), not by a cap fixed here.

### 12. What is not decided here

No schema, migration, flag, Scheduled Task, backfill or cutover; no activation of any lid-only branch; no change to any card, held SQL or open PR; no repair of data that already exists; no upstream call; no change to INV-2.

## Scenario matrix

| Scenario | Outcome and mechanism |
| --- | --- |
| TMDB-first and LID-first for one new movie, simultaneously | ordered reservation: the second source is `in_flight` or replays as the existing owner; owner resolution and assertions allow one commit with both claims |
| Both ids verified | one batch writes Film (or the one owner), claims and evidence |
| Existing owner with another id spelling | reused irrespective of spelling; missing claims added by verified evidence |
| TMDB claim on one Film, lid on another | `conflict`, nothing written |
| A second trusted value of a single-valued scheme | `conflict` by the explicit assertion |
| Lid verified, TMDB proven absent | dormant lid-only branch only; not activated here |
| TMDB verified, lid proven absent | only with an authoritative classified refusal and its evidence |
| Temporary failure, import not completed, ambiguity, unclassified refusal, generic 404 | no Film, no second Film; `unresolved` or `conflict`; retry or owner review |
| Real eligible movie Letterboxd cannot resolve | isolated; raised as a concrete owner choice only when it occurs |
| Parallel attempts, replay, lost reply, late writer, crash mid-upgrade | keyed receipts, ordered reservation, in-batch assertions of every owned attempt, expiry and reconcile |
| Existing Film gets a verified second key | verified evidence and owner assertions only; a key held elsewhere is a conflict |
| Redirect, revocation, correction | ledger withdrawal and `film_redirect`; no arbitrary merge |
| Ordinary lookup | indexed, no write, no external call |
| Producer meets an unknown key | refused per unit, durable handoff, never mints |
| One failed Film | other Films proceed; systemic stop preserved |
| Watchlist freshness | LID-first path unchanged; ADR 0232 occurrence, pin and clock preserved |
| Downstream facts | personal, prediction and availability facts are related to the returned `film.id`; admission neither manages nor waits for them |
| Inferred pair: unknown original code, false match, existing candidate Film | candidate only; settles only when the original code is verified; mismatch is a preserved conflict |

These rows are **planned fixtures**, not proof performed; no runtime conformance is claimed.

## Alternatives considered

- **Admit on a verified TMDB id with `lid=unresolved` as a typed state.** Rejected here: it weakens INV-2 and decision 3 of ADR 0237 for a hypothetical outage, and an owner-gated merge does not replace preventive convergence. It returns only as an explicit decision if a real case proves the strict gate cannot be satisfied.
- **One shared admission-work table keyed by (scheme, value).** Rejected unless the slices find a convergence gap that indexes, receipts and ordered reservation do not close.
- **A new resolver service over the historical holders.** Rejected: contradicts reuse.
- **A mandatory `boxd.it` hop after every reverse lookup.** Not adopted without a necessity argument.
- **A research capture of the shortcut before this ADR.** Declined (see Evidence); the unresolved question is isolated to the real-case exception of decision 6.
- **Unconditional "same id" convergence without owner resolution.** Rejected: the owner of a historical Film can have another spelling.

## Consequences

Advantages: one place that creates Films and writes their identity; no window between a Film and its verified lid; owner resolution that works across schemes and spellings; the `film_facts` bypass and the inferred attribution retire; INV-2 is unchanged.

Costs and risks: the TMDB-first route is a third-party side effect that needs its own authorization, transport and cooldown; a parser extension touches code shared with the live movie path and needs regression fixtures; the ordered reservation needs an extended applied tail and focused cases; the typed-absence reader needs its own ADR 0215 amendment; the inferred-import change touches the Ratings domain's linking; the durable handoff may need one typed receipt state; the rate of new TMDB-first admissions is unknown.

## Delivery graph (no card is created, no SQL number or ADR number is reserved by this record)

Design dependencies are the decisions above. **Code** slices are offline and inert; **activation** slices each have an explicit prerequisite set, a named old-writer fence (a marker or flag that makes the replaced path refuse after cutover), a rollback boundary and their own gate. LID-first adoption is not blocked by the reverse route.

| Slice | Content | Prerequisites | Kind and boundary |
| --- | --- | --- | --- |
| S1 | parser: `pageEvidence` reads `url-field-film-N` and `og:url`; regression fixtures from the AIR-678 markup; existing outputs unchanged | none | code, inert; rollback = revert |
| S2 | owner resolution and commit of decisions 3 and 5; ordered reservation and the N-receipt applied tail of decision 7; the planned fixtures | this ADR Accepted | code, dormant; no data change |
| S3 | typed evidence family and reader (ADR 0215 amendment): `verified`, `proven_absent`, validity and revalidation | S2 | code, dormant |
| S4 | reverse-route adapter: resolve-or-import model, response classification, authorized transport, cooldown, replay safety; fixtures only | S1, S2, S3 | code, dormant; its **activation** needs the explicit authorization of the upstream side effect |
| S5 | **LID-first adoption** (Watchlist, Diary, rated archive) writing both claims in one batch | S2, S3 | activation per source; old writer fence; not blocked by S4 |
| S6 | inferred route: candidates, original-code verification, retirement of the pre-canonical link effect | S2, S5, coordination with the personal-facts ADR | activation; Admin action contract preserved |
| S7 | **TMDB-first adoption** (Discovery through the commit) | S2, S3, S4 activated, S5 | activation; the real-case exception of decision 6 handled when it occurs |
| S8 | `film_facts` with `requireExisting` and the durable handoff of decision 9 | S7 (or the published-member sweep it names), the no-loss acceptance test | activation; old writer fence on the Film-creating branch |
| S9 | historical reconciliation dry run: collisions (historical `film:<lid>` Films, non-literal owners), Films with a TMDB claim and no lid claim (reverse proof for missing lids needs S4; ADR 0184 repair where a Ratings link exists), inferred-trusted claims; lossless, redirect and preserve | S2, S3, S4 | read-only first |
| S10 | data apply from the S9 dry run | S9 | owner-gated L2 or L3 plan with rollback |
| S11 | retirement of decision 10 items, with readers and writers proven absent | S5 to S8, S10 | per item exit condition |
| S12 | final acceptance on natural events, no manufactured faults | S11 | closes the admission defect, not this ADR |

Existing cards, with a concrete recommendation each (no status change is made here):

- [AIR-624](https://trello.com/c/g3Ka7qFa): keep; its ledger veto, revocation and scope are required by S2 and S3, and the Ratings bridge stops being a permanent prerequisite of admission (decision 10).
- [AIR-697](https://trello.com/c/hgcBWBXg): keep as a requirement of S5 (SLA clock, no intentional waits).
- [AIR-711](https://trello.com/c/f4Q3DTBX): keep as a requirement of S2 and S8 (per-unit refusal, systemic fail-closed).
- [AIR-743](https://trello.com/c/4WmOiVM0): ADR 0232's occurrence, acknowledgement and clock are retained and the held `0058`/`0059` files are not a live capability; keep suspended and do not use those files for admission. Revisit only if S5 proves a gap, and design any new schema then against the admission state, not against the held files.
- [AIR-710](https://trello.com/c/EUgZ2PX0): the held `0060` file rebuilds the producer outcome table for ADR 0228 decision 17 repair counters. It is not the vehicle for decision 9's owed unit; keep suspended, and design any durable owed state in S8 from the actual need.

## Amendments to Accepted records (take effect on acceptance)

| Record | Clause | Disposition |
| --- | --- | --- |
| [ADR 0237](0237-d1-native-target-architecture.md) | INV-2, decision 3, decision 8 | **Retain**; this record realizes decision 3 and the retirement of the `film_facts` exception |
| [ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md) | decisions 2, 3, 4 | **Amend**: the common operation key set gains `admission:tmdb:<n>`, both keys live under one origin, and the reservation order and upgrade rule of decision 7 replace the single per-lid guard for attempts that learn a second key. Decision 4b classes are retained |
| [ADR 0217](0217-source-independent-film-admission.md) | decision 5 (per-lid guard), decisions 5b and 9 (inferred route) | **Amend** only those clauses; H1, the dormant lid-only branch and decision 8d (the minting fence in `writeFilmFacts`, kept as defence in depth) are **retained**; no reactivation |
| [ADR 0184](0184-ratings-confirmed-letterboxd-claim-on-existing-film.md) | claim planner, ledger veto | **Retain** veto, revocation and explicit scope; **amend**: a lid verified by the admission proof may be claimed in the admission batch |
| [ADR 0166](0166-diary-rated-only-identity-bridge.md) | the alias-only decision | **Amend** (the deferred claim is written at admission) |
| [ADR 0213](0213-film-identity-evidence-ledger.md), [ADR 0215](0215-identity-evidence-full-model.md) | decisions 3 and 8 | **Retain**; **amend** with the typed-absence and refusal evidence family, its validity and its reader |
| [ADR 0104](0104-inferred-letterboxd-identity.md), [ADR 0105](0105-live-catalog-input-and-tmdb-search-admission.md) | the trusted-claim effect and the pre-canonical link effect | **Supersede those effects only**; inferred marks and evidence are preserved |
| [ADR 0232](0232-watchlist-admission-wakes-discovery.md) | all | **Retain** (not replaced; decision 11) |
| [ADR 0216](0216-canonical-film-lifecycle-and-unified-read-contract.md), [ADR 0186](0186-letterboxd-sync-and-independent-watchlist-authority.md), [ADR 0222](0222-letterboxd-import-coordination-documents-in-d1.md), [ADR 0227](0227-commit-time-compatibility-fence-for-identity-evidence-writers.md), [ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md) | all | **Retain** |

## Current and target

```mermaid
flowchart TD
    disc["Discovery admission"] -->|"owner by TMDB claim, else film tmdb n"| film[("Film")]
    ff["Producer film_facts unit for an EPG film"] -->|"no requireExisting, may create"| film
    lbf["Watchlist, Diary, rated archive"] -->|"page check, TMDB claim, lid only as alias"| film
    inf["Inferred import, owner Admin action"] -->|"Ratings link first, then trusted TMDB claim"| film
    film -->|"verified lid added later, separate batch"| lidclaim["letterboxd claim, ADR 0184"]
```

```mermaid
flowchart TD
    lid["LID-first: Watchlist, Diary, rated archive"] --> adm["Admission coordinator, ordered keys"]
    tmdb["TMDB-first: Discovery"] --> adm
    inf["Inferred pair: candidate only"] -->|"original code verified first"| adm
    unk["Producer unit for an unknown Film"] -->|"refused per unit, owed"| sel["Computed selection: members without an owner"]
    sel --> adm
    adm --> own{"owner sets of all verified claims"}
    own -->|"one owner, any id spelling"| attach["same film.id: add verified claims"]
    own -->|"no owner and valid proof"| mint["mint film tmdb n"]
    own -->|"two owners or second trusted value"| conf["conflict, nothing written"]
    own -->|"unresolved"| work["source work state, no Film"]
    attach --> batch["one fenced batch: claims, evidence, typed state, receipts"]
    mint --> batch
    batch --> film2[("Film: one film.id")]
    film2 -->|"owner now exists"| prod["Producers: requireExisting, resume owed units"]
```

## Recovery and migration boundary

This record is documentation only; reverting it is an ordinary reviewed documentation revert and changes no data. It authorizes no schema apply, migration, flag, Scheduled Task, backfill, cutover, upstream call, import request, retry or lease reset. Each activation slice has its own recovery boundary and old-writer fence; a code rollback never reverts D1 or R2 data or markers. Existing behaviour, including the Film/Person authority and every Accepted fence, stays until a gated cutover.

## Evidence

- **Original decision:** not decided. Provenance on [AIR-775](https://trello.com/c/JrqUlFXd), kept distinct: the Coordinator's Concept Review (direction level PASS); the owner's feedback, relayed by the Coordinator, that rejected a redundant research brief and pointed at existing code and audits; the Coordinator's instruction to advance to this ADR; and the independent architecture review of this PR at head `b159d3b` (HOLD, with blocking findings now addressed here). None of these is an owner decision on this ADR.
- **Implementation:** none.
- **Dated verification:** offline code reading at `main` `2c5a063`; [AIR-678 real-markup evidence](../evidence/letterboxd/air-678-h1-real-markup-2026-11-27.md); the AIR-627 and AIR-659 results quoted from their Trello comments; the two Letterboxd documentation pages as cited by the review and **not fetched** here. No production readback, no upstream call. GitHub Mermaid rendering QA and exact-HEAD CI of the revised head are not claimed by this record.
- **Uncertainty:** the activation of the inferred import and of every admission marker (live facts, not read); how Letterboxd answers a refused or pending import (no recorded evidence); whether a real eligible movie exists that Letterboxd cannot resolve; the rate of new TMDB-first admissions; whether the durable handoff needs the typed `awaiting_admission` state; the planned fixtures have not been run.

## Follow-ups

Delivery cards are registered only after acceptance, one slice at a time (S1 to S12). AIR-768, AIR-769, Canonical Person, Events and AIR-772 recovery stay independent and unblocked.
