# ADR 0244: Catalog Enrichment is the single automatic Film metadata writer for every admitted Film, and provenance effects are measured in the receipt's applied transition

**Status:** Accepted 2026-12-05 (option A: U+T, O-1b, O-2a)
**Amended by ADR 0321:** Amended in part by [ADR 0321](0321-collections-are-derived-from-provenance-and-exclusions.md) (Accepted 2026-12-30; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2516#issuecomment-8203476980)): a release-facts part is rechecked until the work is confirmed released. It takes effect with the delivery that implements it.
**Original decision date:** 2026-12-05 (Europe/Madrid; Product Owner final disposition A, Accepted, at design HEAD `5aff5c7`)
**Recorded at:** 2026-12-05
**Approval source:** [Product Owner final disposition A — Accepted](https://github.com/vladimino/iptv-watchlist/pull/1253#pullrequestreview-6205192792); retained direction links: concept U+T ([owner comment](https://trello.com/c/z96Skw6c#comment-6b141a83da9c79cbfd5b4b07)), O-1b ([direction](https://github.com/vladimino/iptv-watchlist/pull/1253#pullrequestreview-6205035319)), O-2a ([direction](https://github.com/vladimino/iptv-watchlist/pull/1253#pullrequestreview-6205049062)); final architecture review ([PASS](https://github.com/vladimino/iptv-watchlist/pull/1253#pullrequestreview-6205139662))
**Related work:** [AIR-769](https://trello.com/c/z96Skw6c); neighbours that stay independent: AIR-697, AIR-775 ([ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md), Accepted), AIR-768, AIR-774 ([ADR 0240](0240-events-are-d1-owned-relational-facts.md)), AIR-636, AIR-723 to AIR-729 (Freeze)
**Supersedes:** None. It amends ADR 0231, ADR 0219 decisions 3, 6 and 11 and ADR 0232 decision 6 (one predicate) as listed in the clause table; ADR 0211 is retained; ADR 0236 as amended by ADR 0242 is preserved. ADR 0236 is preserved unchanged.
**Superseded by:** None
**Amended by ADR 0264:** [ADR 0264](0264-lid-first-pending-survives-leave-and-watchlist-add-keeps-personal-enrichment.md) (**Accepted** 2026-12-20, option A; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1758#issuecomment-7885976942)) amends decision 5 `personal` only: a Watchlist add observation keeps `personal=true` / live enrichment after leave until core is usable. O-1b, O-2a and the rest of this record stay. Status remains **Accepted**. AIR-974 implements the amendment.
**Amended by ADR 0269:** [ADR 0269](0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md) (**Accepted** 2026-12-21, option C + C-gap; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1827#issuecomment-7917877290)) replaces the D8b credits-parity gate with C1 lifecycle transfer and EPG `film_credits` child retirement. This record stays **Accepted**. Metadata D8c stays AIR-818. Recovery step 2 sets `EPG_FILM_CREDITS_RETIRED=true` so the EPG credits child is not emitted and is not required.
**Amendment:** Accepted 2026-12-22 (Europe/Madrid), decision 5 order only: `retry_at` decides when a Film is eligible again, not its place in the queue (see "Amendment 2026-12-22"). Status remains **Accepted**; the original 2026-12-05 approval is unchanged.
**Amendment approval source:** [Product Owner decision of 2026-12-22, recorded by the Coordinator on AIR-816](https://trello.com/c/xuJ72JqK#comment-6b2a8c335eec2868898a0f89)
**Amendment:** Accepted 2026-12-27 (Europe/Madrid): a Film also stores its production countries and the characters its actors played or voiced (see "Amendment 2026-12-27"). Status remains **Accepted**.
**Amendment approval source:** [Product Owner request of 2026-12-27](https://github.com/vladimino/iptv-watchlist/pull/2433#issuecomment-8120286268)

## Context

[ADR 0237](0237-d1-native-target-architecture.md) fixes the target: every admitted Film is in every applicable lifecycle process (INV-9), EPG is not an authority for Film metadata (INV-7), eligibility is derived (INV-8), reads are bounded (INV-14) and retirement is part of done (INV-13). This record decides the Film metadata, credits, localization and poster lifecycle and the measurement of its provenance effects. Facts below were read from code at `main` `abd7855`; nothing was run in production, so runtime activity of any path is marked **unverified** and is a precondition of the slice that retires it.

**Writers of `film_metadata` and receipts today (code reading):**

| Writer | Origin / operation | Receipt | Notes |
| --- | --- | --- | --- |
| Catalog Enrichment units (`catalog-enrichment-units.js`) | `catalog_enrichment`, keyed `facts` | keyed (`operation_key`), atomic | the only writer with TMDB, Letterboxd and Wikidata sources; a noop plan returns counts with no receipt |
| EPG Producer `applyFilmFacts` | `epg`, `film_facts` | atomic | `filmFactsOf` copies year, runtime, synopsis, poster, genres and `metadataAt` from the published document; only for Watchlist-listed Films |
| Legacy `metadata_sync` (`worker.js` `metadataSyncStep`, `canonical-metadata-sync-producer.js`) | `metadata_sync`: `film_metadata`, `film_sync_state`, `localization_source`, `localization_conflict`, `film_localization_projection` | atomic | Letterboxd page and Wikidata; 30-day `METADATA_FRESH_MS` refresh; skipped when the Watchlist marker is `d1` (`snapshotPin`) |
| Dictionary producer | `dictionary`, `film_facts` | atomic | whether it ever passes `metadata` is unverified |
| Producer-chain `CALLS` table | none | **none** | builds `film_facts`; whether live is unverified |
| Owner route (`film-metadata-route.js`) | `owner_route` | **none**; own immutable `film_metadata_owner_command` row | counts `owner_actions` |
| Merge transfer (`mergeFilms`) | none | none | moves or drops the retired Film's `film_metadata` |
| `mutateFilm` callers | many | atomic | none of them writes `film_metadata` |
| Weekly poster retry (`catalog-poster-weekly.js`) | `discovery_admission` poster | none | writes D1 `discovery_admission.poster`; R2 `catalog-poster-weekly.json` and `catalog-poster-negatives.json` are mutable operational state |

**Why a Film can be skipped today.**

- C1 selects work only from `catalog_enrichment_state` rows through partial indexes (`dueFilms`). A Film with no state row is invisible to it.
- State rows come only from `admitted` signals, which are emitted by triggers on `film_rated_admission` (scope `rated`) and `discovery_admission` (scope `discovery`), or from a merge.
- There is **no trigger on `film` INSERT** (migrations 0001 to 0057). Membership, scopes (`rated`, `c3a`, `c3b`, `discovery`; `c3b` has no emitter), cutoffs and `held` therefore decide eligibility, which is the opposite of INV-9.
- `held=1` (no enabled membership) removes a Film from the due indexes.
- The post-commit wake `wakeEnrichment` (`canonical-mutations.js`) is gated by a regex on the batch SQL (`ENRICHMENT_CAUSAL`). A bare `INSERT INTO film` and `watchlist_film` do not match. Admission batches wake only because they also touch `film_external_id` or `film_rated_admission`.
- The 15-minute reconcile cron recovers a lost wake and cannot be the proof of AIR-697's ten minutes.
- In current code a normal Sync Watchlist add wakes nothing for Discovery; the handoff objects are in on-hold migrations 0058 and 0059.

**Why the measurement design must change.** [ADR 0231](0231-durable-epg-producer-provenance-measurements.md) (Accepted, not implemented) adds permit, epoch, effect, observation, pass, run and lifetime tables and a group freeze to make provenance counts exact. The Product Owner chose a simplified accounting (T). The code gives a much smaller exact mechanism: both the writer's own batch and the receipt's applied transition are already one atomic statement list.

- `writeFilmFacts` plans first (`planFilmFacts`, counts from `planMetadataProvenance`), then builds the batch (`fenced.head`, guards, statements, `BUMP`) and appends `appliedTail` (the `APPLIED` UPDATE plus `changes()>=1`).
- The `APPLIED` UPDATE is shared by `fenced.appliedTail` and `canonical-receipts.appliedStatements`.
- Receipt-only settlement uses `transition(…'applied')` with no plan.
- No trigger on `canonical_write_receipt` forbids new nullable columns; `_immutable` names fixed columns only, and `_transition` makes `applied` terminal.

## Decision

### Context added by the review of HEAD `c52ccb4` (code read, not run)

- **Selection and consumption are scope- and TMDB-bound, not only the wake.** `runnableSignals` (`catalog-enrichment-store.js`) selects an `admitted` signal only through a trusted, non-conflicting `tmdb:` claim joined from `film_external_id`, and only when an enabled scope lists the signal source (`SOURCE_SCOPES`, `PART_SCOPES`). Every other kind is selected only when "some enabled membership of its Film exists". `consumeGuard` repeats the same scope or membership justification in every effect and in the ack, and `identityGuard` for `admitted` names the `tmdb` claim. The `admitted` effect creates the membership and the `film/*/check_anchors` state row. `dueFilms` (`catalog-enrichment-drain.js`) admits a row only through an `enabled` EXISTS over member and scope, and its partial indexes carry `held=0`; `relevanceFacts` derives `cohorts` from scope membership (`c3a` is `history`, no membership is `live`) and returns `personal=false` only for a Film held solely by the `discovery` scope with no Watchlist or rated row ("a missing Watchlist projection row is never a negative for a Film any other scope holds"). A Film with no TMDB claim (LID-only) can therefore never be admitted, and removing membership without redefining these predicates would make every row live/unknown or blocked.
- **ADR 0232 is binding and not implemented.** Decisions 1 to 3 and 6 require a durable occurrence (`watchlist_change`), a retention-only handoff row, a durable acknowledgement with due recovery, and a wake of the Discovery owner for the generation's availability. The ten-minute ceiling counts from `letterboxd_slot.closed_at`, and success is trusted identity, usable core metadata and every relevant slot assigned or positively absent on `GET /api/watchlist`. Its objects (`0058`, `0059`) are in `migrations/on-hold`. The best-effort post-commit `kick` and the 15-minute reconcile are therefore not that mechanism.
- **Migration numbers move.** Open PRs #1247 (Person apply) and #1251 (Event schema) already use 0058 and 0059 for other work; the on-hold AIR-697 and ADR 0233 objects will renumber at their own apply gates.

## Decision

### Part U. One lifecycle for every admitted Film

1. **C1 is the single automatic writer of Film metadata, credits, localization and posters.** Catalog Enrichment ([ADR 0211](0211-catalog-enrichment-producer.md)) owns the contract. EPG supplies availability and priority only. Watchlist membership belongs to its own domain and is a priority fact. The owner route, pins, source anchors, fill-only safety, Russian-first with EN fallback, full supported credits, Person fairness and ADR 0228/0238 per-Film isolation are unchanged by this decision.
2. **Eligibility is derived.** A Film that exists is eligible until C1 holds a terminal or retrying state for **each applicable part** (`film`, `core`, `credits`, `localization`). Applicability by source is typed: a TMDB part needs a trusted `tmdb` anchor (or proven absence, a typed terminal state), a Letterboxd part needs a Letterboxd id, Wikidata needs an id the planner derives. A LID-only Film is eligible for its Letterboxd and localization parts and its TMDB parts stay `unresolved` until `anchor_changed` reopens them. Readiness, freshness and priority come from indexed facts (`film`, `film_external_id`, `film_metadata_field`, `catalog_enrichment_state`, `watchlist_film`, `film_rated_admission`, the pinned `published_epg_member` generation). No new membership registry, scheduler, inbox or periodic upstream refresh.
3. **Justified control state only.** Retained: the `film/*/check_anchors` and per-part state rows with retry, cooldown and idempotency, per-part negatives (`no_poster_on_tmdb` with expiry, `tmdb_id_mismatch` without), `enrichment_signal`, the run lease `projection_run` `catalog_enrichment` (shared projection control, untouched) and `catalog_enrichment_run`.
4. **A scope-independent carrier and consumer.** A new signal `kind='present'` (subject the `film.id`, `source=''`, `part=''`) is written by one `AFTER INSERT ON film` trigger in the Film-insert transaction (the existing inbox). Its consume path is the new **universal path** with these target predicates, all fixed by the slice and proven by tests:
    - *identity guard:* the Film exists and is not redirected (the guard the non-admitted kinds already use); no `tmdb` claim is required;
    - *justification:* the control row is `active` and not `paused` (the existing `controlGuard`/lease guard) in place of scope and membership;
    - *effects:* the existing guarded `INSERT OR IGNORE` of the `film/*/check_anchors` row; no member row is written;
    - *selection:* `runnableSignals` selects `present` with no scope join; `dueFilms` replaces the `enabled` EXISTS with the control predicate; `hasRunnable`, `earliestWake`, the Monitor and the admin status read the same predicates;
    - *holds:* `held` is no longer maintained by scope triggers; rows held by an old scope are un-held by the catch-up (decision 8) and residual `held=1` must reach zero for its exit.
    The old scoped paths keep working unchanged until their retirement, so the new code is compatible with the current data before the carrier exists.
5. **Priority inputs are authoritative facts, three-valued.** The classes (`live`, `background`), the 1-in-8 background share and the `(retry_at, due_since, film_id)` order stay (*order amended 2026-12-22, see the end of this record*); no new tier and no hard resource quota. A fact is **true** (a row exists), **absent** (every table that could hold it was read successfully and holds no row) or **unknown** (a read failed, identity is still pending, or the pinned generation is unreadable). Unknown is never absent.
    - `personal`: true for a `watchlist_film` row, a `film_rated_admission` row, an unsettled ADR 0232 occurrence of the Film, *or (ADR 0264 option A, AIR-974)* a Watchlist add observation of the Film while its core is not yet usable (indexed listing evidence and/or the admission ledger's first-seen / change-row evidence; no new registry). Absent only when those tables were all readable and hold no such row, or when the only remaining add observation is for a Film whose core is already usable and the other three facts are absent; otherwise unknown. After core is usable, the add observation alone does not keep `personal` true; current membership, rated facts and availability still apply.
    - `available`: true or absent from the pinned `published_epg_member` generation exactly as today; unknown when it is not readable.
    - `cohort` is a retained historical index key only (existing `c3a` rows stay `history`); it is not an independent policy. The three-valued rule above decides the class, so an unknown fact stays `live` whatever the stored cohort says, and no consumer may read `cohort` as membership or as a priority input.
    Today `personal=false` is reached only for a Film held solely by the `discovery` scope; every other Film with no fact is `live`. Retiring scopes forces this rule to be stated without a scope; the owner selected O-1b for it (see Owner choices), and the slice publishes the census of old class versus derived class over the existing Films as an acceptance check.
6. **Addressed selection of unfinished readiness obligations (owner direction O-2a, decided).** Today `dueFilms` reads at most `window` (50) distinct Films, `MAX_PAGES` (4) pages per stream, in `due_since` order, and reads priority facts only for the Films it found. A Film with an unsettled ADR 0232 occurrence that sits behind more earlier-due Films than the window is not examined at all, whatever its class, so neither "positive fact" nor class order can give it precedence. The rule (O-2a): each pick first reads the ADR 0232 occurrence and acknowledgement summary (the indexed summary the Discovery tick already reads, bounded by the Sync add rate) and selects, **by `film_id` lookup**, only Films that have **currently due, unfinished readiness work**: a `film` or `core` part row that is `due` or `deferred_repair` with `retry_at` due, **or** the existing `film/*/check_anchors` anchor stream row (`status='active'`, `reason='check_anchors'`) that is due (the work that ADR 0232's "trusted identity and usable core metadata" needs). A newly inserted Film is eligible through its anchor row even though its `film` row is not yet `due`. It does **not** give precedence to credits, localization or refresh work, nor to an acknowledgement pending solely for availability while core is already ready, nor to recovery and typed blockers (`locked`, `identity_disagreement`, backed-off rows stay deferred durably as today). The pick is work-conserving: after the addressed Films it continues the ordinary paged work in the same pick, so other `live` work keeps progressing; the background share (about 1 in 8 units) and the existing statement and request budgets are unchanged; no new producer, queue, tier or hard quota.
    This gives some Films precedence over other `live` work, which is a product policy and was decided by the Product Owner as O-2a ([direction](https://github.com/vladimino/iptv-watchlist/pull/1253#pullrequestreview-6205049062): «по O-2 согласен с рекомендацией»). Respect typed blockers, retry due times, cancellation and the unchanged end-to-end ceiling; do not elevate unrelated credits, localization or refresh work, nor an acknowledgement pending solely for availability when the required core is already usable.
    *What it does and does not prove.* The delay of such a Film is bounded by the wake latency plus one drain pick plus the time to run its own units (a unit estimates 60 statements against a 6000-statement run). That is an argument from the budgets and not a measured time bound; the acceptance test D7 runs offline on synthetic fixtures: a large `live` backlog, repeated Watchlist adds, deferred obligations, an obligation whose core is already ready with availability still pending (must get no precedence), a seeded no-fact backlog, and K obligations per Sync with K at most the five-film unit of ADR 0232. Without the rule (existing live FIFO) the delay is unbounded in the backlog size. No production census is needed to choose the policy.
7. **Wake and AIR-697 (ADR 0232 stays the binding mechanism).**
    - *Current binding contract:* ADR 0232 decisions 1 to 3 and 6 as written. This ADR adds no handoff row, wake table or acknowledgement of its own and does not replace them.
    - *Amendment (one predicate):* ADR 0232 decision 6 "usable core metadata" is evaluated per Film from canonical state by an indexed read keyed by `film.id`: the `core` part is `complete` or `complete_with_gaps` **and** the Film's required fields are usable according to the existing readiness derivation (`film-readiness.js` over `film_metadata`), or the missing field has a typed truthful source absence. A terminal part alone is not usable metadata; a typed absence is not the same as usable fields and is reported as such; an unreadable or pending state stays unsettled and visible, never success. The slice maps the exact field set from the existing readiness derivation and does not widen it.
    - *Recovery without a second handoff:* a Film whose acknowledgement is unsettled keeps it due; the due re-arm that already exists for Discovery also wakes C1 (the C1 wake reads the same summary). Identity that becomes ready later reopens work through the existing `anchor_changed` trigger on `film_external_id`; a Film created by admission has its `present` signal in the same transaction. Neither depends on Sync completion order.
    - *Post-commit kick:* the classifier gains tokens for the Film insert and the membership write as an **additional** best-effort accelerator, never the bound. Whether the `watchlist_film` write reaches `commit()` is **unverified** and the slice proves it.
    - *Retirement dependency:* the EPG metadata input and `metadata_sync` cannot retire until the AIR-697 end-to-end evidence on a normal Sync (identity, usable core metadata via C1, availability and positive absence, with the normal completion clock) has passed, including the three Film cases: existing enriched, existing un-enriched, new.
    - *Out of scope:* no forced production run, no activation of any on-hold migration here.
8. **Bounded catch-up with proof and exit.** A control row (cursor, last residual, closed_at) drives a keyset pass over `film` joined to `catalog_enrichment_state` in pages of the existing window. It seeds, for each existing Film, the `film` row where absent, **and** reopens a missing applicable part: a Film whose `film` row has a `plan_epoch` below the current planner version is re-planned by the existing guarded `plan_epoch` effect (whether the planner already re-plans on a version change is **unverified**; the slice proves it or adds the version check). It also un-holds `held=1` rows. Exit proof: a full pass reaches the end, residual zero for (no `film` row, missing applicable part row, `held=1`), and the `present` trigger had been active before the pass began so no Film created during the pass escaped. While it runs, an indexed anti-join of `watchlist_film` (and the unsettled ADR 0232 occurrence summary) against state covers an existing un-enriched Watchlist Film ahead of the pass.
9. **Cutover order, rollback and reactivation.**
    - *Order:* (1) deploy consumer code that understands `present` and the universal predicates while a control column `universal_enabled` is off; (2) prove no older Worker version serves; (3) apply the `film` INSERT trigger; (4) set `universal_enabled`; (5) run catch-up; (6) retire scopes, members, cutoffs and flags.
    - *Old code and `present`:* the old `runnableSignals` selects a non-`admitted` signal only when an enabled membership of its Film exists (`catalog_enrichment_member` joined to an enabled scope). A `present` signal for a Film with no membership therefore stays pending under old code (no acknowledgement, no lost work); for a member-held Film the old drain may acknowledge it without effect, which is harmless because such a Film already has its state row. Step 2 remains required for the consumer's own consistency, not because of a lost acknowledgement.
    - *Rollback before retirement:* clear `universal_enabled` first (the new code stops consuming `present` and leaves it pending), then roll back code; the scoped paths keep working. *Reactivation:* set the flag again and re-open the catch-up control row (`closed_at` cleared); the anti-join finds every Film with a missing `film` row, a missing applicable part or `held=1` and re-covers it durably, so work missed while the flag was off or while old code ran is found by derivation, not by a signal.
    - *After retirement (step 6) a code rollback is not supported:* old code needs memberships and scopes. Retirement therefore requires the old-version exclusion proof of step 2 and is one-way for code.
    - *Redirects and merges:* the guard refuses a redirected subject and the merge writer already creates the survivor's `check_anchors` row; a stale `present` for a redirected Film is closed by an explicit moot rule the slice tests. *Pause:* `controlGuard` already stops consumption and effects. *Offline importer and standin paths* insert Films without `commit()`; the trigger still writes the signal and the reconcile cron is their only wake.
10. **Policy exclusions.** C1 has no documentary or concert fence and gets none (INV-9). `admissionPolicy` and the lid-only exclusion (ADR 0217 decision 9) affect admission and prediction only, and may lower priority, never permanent eligibility.
11. **Neighbours.** AIR-775 (ADR 0241): addressed by `film.id` and typed external-id states, no blocking prerequisite either way. AIR-768 and AIR-774 (ADR 0240) are independent except the weekly poster outbox disposition below. ADR 0236 as amended by ADR 0242: unchanged.

### Owner choices

**O-1: what a Film with no known fact is. Decided: O-1b** (2026-12-05, Europe/Madrid; Product Owner direction recorded by the Controller, [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1253#pullrequestreview-6205035319): «Моё решение по ADR 0244: O-1b»). This is the classification decision only, not the ADR disposition. One policy applies to every admitted Film independent of admission origin, derived from current authoritative facts and re-evaluated whenever they change:

- a positive personal or availability fact: `live`;
- personal and availability both authoritatively absent (every table that could hold the fact was read and holds no row): `background`;
- any fact unknown (read failure, identity still pending, unreadable generation): `live`.

There is no permanent origin-specific exception (no `discovery_admission` special case) and no membership registry; background progress and universal eligibility are preserved (the background share stays about 1 in 8 and a Film never leaves eligibility). The not-selected option O-1a (`background` only for `discovery_admission` Films) is recorded as rejected. Actual mapping against today: existing history-only (`c3a`) rows stay `background` and rows with a positive fact stay `live`; every non-discovery Film with no Watchlist, rated or EPG fact and a readable absence moves from `live` to `background`; a Film that gains a fact (a Watchlist add) leaves `background` because facts are read per pick. The census over the existing Films (old class, derived class, per admission route) is retained as a **delivery acceptance check** (slice evidence), not a second approval of O-1b.

**O-2: precedence of unfinished readiness obligations over other `live` work. Decided: O-2a** (2026-12-05, Europe/Madrid; Product Owner direction recorded by the Controller, [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1253#pullrequestreview-6205049062), agreeing with the Coordinator's recommendation). Addressed precedence **within the existing live service** (decision 6) for currently due, unfinished normal-Sync readiness obligations under AIR-697 and ADR 0232, selecting the necessary `film`/`core` work by `film_id` before the ordinary paged candidate window; background progress and work-conserving execution preserved; no new queue, producer, tier or hard quota. Verification: representative synthetic backlog, repeated adds and deferred obligations (D7), then natural acceptance; no forced production run.

**Rejected alternatives (concise).** O-1a (`background` only for `discovery_admission` Films): rejected by the owner, it keeps an origin-specific exception and leaves historical non-discovery Films competing in `live`. Existing `live` FIFO without addressed selection for obligations: rejected, the paged window of 50 distinct Films may never reach an obligation, so the ADR 0232 ceiling cannot be argued.

Both priority directions are decided; this does not accept the ADR, approve the merge, unfreeze AIR-723 to AIR-729 or authorize any production operation.

### Writer and mirror dispositions

| Path | Disposition | Evidence before retiring |
| --- | --- | --- |
| EPG `film_facts` metadata input (`filmFactsOf` `metadata`, `sync`) | Retire the input; EPG keeps availability and title/alias facts | C1 coverage by applicable part (including source absence and identity correction) at least equal; AIR-697 evidence (decision 7); ADR 0228/0238 interaction below |
| EPG credits and person units from `peopleOf` | Film credits retire after C1 `credits` parity with full supported credits and Person fairness; Person units remain under ADR 0236/0242 | parity census |
| Legacy `metadata_sync` (stage, producer, 30-day refresh) | Retire (the 30-day refresh contradicts ADR 0219 "no unsolicited time-based upstream refresh") | the stage and `/api/sync/metadata` are **still reachable** (`beginSync` skips it only under a `d1` Watchlist pin); a recent-receipts count is not enough: every reader and caller (`worker.js`, `mcp.js`, `epg-orchestration.js`) is removed and its tests replaced in the same slice |
| R2 `metadata.json`, `titles.json`, `people.json` | Retire | zero ordinary readers proven per object; the `d1` reader-gate fallback branches and `mirror-read.js` degraded view are removed with their tests |
| `discovery_admission.poster` hydration (`catalogPosterRun`, `applyPosters`) | Retire as a poster authority | cutover of every poster consumer (list below) to canonical `film_metadata.poster` |
| R2 `catalog-poster-weekly.json`, `catalog-poster-negatives.json` | Retire; negatives move to D1 per-part state; the outbox (up to 8 events) is disposed under ADR 0240 (its D1 Event path carries the event or an explicit owner disposition drops it) | `monitor.js`, `enrichment.js`, `admin/posters.js` read D1; no outbox reader |
| Producer-chain `CALLS` `film_facts`, dictionary `film_facts` metadata | Slice-0 findings: retire if unreachable or metadata-free | reachability proof |
| Owner route, pins, source anchors, blank-only safe refresh, Russian-first | **Retained unchanged** | n/a |

Poster consumers to cut over: `catalogPosters`/`posterFor` (Finds), the film page, `catalogMetadataFromD1`, `/api/programme` and `/api/watchlist` composition, `/api/admin/posters`, and `public/app.js` through the API. No EPG or R2 document dependency enters D1: C1 never reads `programme.json` or `watchlist.json`; availability is read only from the pinned `published_epg_member` generation for priority.

**ADR 0228/0238 interaction (must be checked before the EPG input retires).** The EPG chain settles a `film_identity` unit only after every required child (`film_facts`, credits, persons) has a receipt or verified no-op, and `liveCoverageObligations` counts `film_facts` and `film_identity` results. Retiring the metadata and credits children changes those predicates; the slice amends them so identity isolation, repair epochs and coverage stay as accepted, with availability as the remaining required child.

### Part T. Provenance effects measured in the receipt's applied transition

12. **The boundary is the receipt's applied transition.** `canonical_write_receipt` gains nullable measurement columns written by the same `APPLIED` UPDATE that is already inside the writer's fenced batch. No permit, epoch, effect, pass, run or lifetime table and no accumulator table.
13. **Columns (names fixed by the schema slice).** `measure_state` (`measured` | `settled` | `unmeasured`), `measure_reason`, `measure_mode`, `measure_control_revision`, `measure_run_key` (text attribution), `measure_gen` (integer lease generation, for C1), and the seventeen `emptyCounts()` fields as `INTEGER`: `fills`, `adoptions`, `replacements`, `agreed`, the seven refusals, `source_absent`, `same_rank_conflict`, `agreement_stale`, `provenance_mismatch`, `history`, `owner_actions`. Numeric columns so a `SUM` is exact and a `CHECK` can enforce shape.
14. **Counts come from the final guarded plan.** The writer takes the counts from the plan that built the committed batch (guarded by its revision CAS), not from `prePlanFilmFacts`. Today `writeFilmFacts` builds the receipt tail before planning; the slice builds `appliedTail` after the plan so it carries the counts. `RECEIPT_TAIL_STATEMENTS=2` is unchanged.
15. **Completeness is exact; the only exemptions are real mode-off and a real settle.** In active mode every scoped atomic plan has a known provenance count. A plan without a metadata input is the **measured zero vector** (optionally tagged `measure_reason='no_metadata'` for diagnostics, never an exemption). The database does not reimplement the comparator and does not verify each counter.
    - *Fence of live mode and revision, for every active-mode classification including zero:* `measured` is accepted only if `measure_mode` equals the live `film_metadata_provenance_control` mode and `measure_control_revision` equals its live revision (the column is added if absent) in the same transaction, and the mode is not `off`. `unmeasured/mode_off` is accepted only if `measure_mode='off'` and the same live fence holds. A false `mode_off` or a stale mode is rejected.
    - *Witness of "this request's batch committed the effect":* `canonical_revision` gains a nullable `last_request_id` written by a witness `BUMP` variant that binds the request id. The variant is **mandatory in every scoped atomic path** through one function that returns the `BUMP` for a given `receiptMark`, and a test enumerates every scoped writer and asserts none uses the plain `BUMP`. The existing tail invariant `planned_revision + 1 = current revision` stays.
    - *Separation by the existing receipt state machine:* a **mutation** classification (`measured`, `unmeasured/mode_off`) is accepted only when the receipt moves from `pending` (the writer's atomic tail), `applied_revision = planned_revision + 1`, and `last_request_id = request_id` for its target. `settled` (exact-proof historical readback, no own effect, all counters zero) is accepted only when the receipt moves from `failed` or `unknown` (the readback states `_transition` already permits). If the existing reconcile ever settles a stale `pending` receipt, the slice first moves it to `unknown` through the existing `atomic_mark_missing` path (to be proven in D0; the slice may not widen the transition table).
    - *Why a stale marker cannot authorize anything:* the marker equals a request id only until another bump overwrites it, and the mutation classification also requires the same-transaction `applied_revision = planned_revision + 1 = current revision`, so a later revision never pairs with an earlier marker; a request id applies once.
    - *Enforcement boundary, stated exactly.* The database rejects (a) a mutation classification without the witness or with a wrong revision, (b) `settled` from `pending`, (c) a mutation classification from `failed` or `unknown`, (d) a false or stale mode. It does **not** make a writer unable to omit the witness and then leave the receipt unclassified: that is `measure_state NULL`, which the reversible gate (decision 17) rejects while `require`. The residual trade-off: while the gate is `off`, a path that omits the witness records NULL (unknown coverage), never a false classification.
    - *Negative tests the slice must carry:* omitted or wrong witness with `measured`; a plain `BUMP` followed by a false `settled` from `pending`; an unrelated later bump followed by a stale classification; a historical exact-proof settle from `failed`/`unknown`; a false `mode_off`; a zero vector with a stale revision.
    *Valid cases to demonstrate:* EPG blank fill (undeclared, no row) `measured`, fills=1; agreed-only update; clear (`metadata:null`); non-metadata facts as measured zero; historical settle; retry of one request id.
16. **Shapes.** `measured`: all seventeen counters NOT NULL and `>= 0` (a zero vector is valid), `measure_mode`, `measure_control_revision` set; `measure_run_key` and `measure_gen` may be NULL (unattributed). `settled`: counters zero, attribution NULL. `unmeasured`: counters NULL, reason `mode_off` only. Measurement columns are non-NULL only when `state='applied'` (table `CHECK`). A `BEFORE UPDATE` trigger makes them immutable once `applied`. The receipt-only `transition('applied')` writes `settled` only for the scoped operations and only from `failed` or `unknown`; no existing reconciliation is bypassed.
17. **Reversible audited gate.** `measure_gate` (`off` | `require`) and its own revision are columns on the existing provenance control row; setting them is an owner operation recorded in the runbook evidence and is reversible in both directions. While `require`, a move to `applied` of a scoped receipt with `measure_state IS NULL` is rejected; an old Worker's applied UPDATE therefore fails as one atomic batch (no partial effect, the receipt stays pending for the new code), including an old-code batch in flight at the flip. While `off`, rows applied by old code or in a gate-off interval have `measure_state NULL` and are read as **unknown legacy coverage (gate off or old code)**, never as proven pre-gate legacy; reactivation does not rewrite them. Rollback order: clear the gate, then code.
18. **Scoped inventory.** Measured: receipted `film_facts` and `film_metadata` writers (`epg`, `catalog_enrichment`, `metadata_sync` until retirement, `dictionary`). Owner commands keep `film_metadata_owner_command` and are counted from it, never in C1 or EPG totals. Merge transfer, the producer-chain path without a receipt, credits units (`mutateFilm`) and every other receipt kind are out of scope, and the gate never blocks them or any unrelated write. A noop plan writes no receipt (decision 21).
19. **Compatibility, readback, replay.** Readers use explicit column lists (`COLUMNS` in `canonical-receipts.js` and `receipt-operation-key.js`); a new column is invisible until added. Replay and readback never rewrite a measurement. The 0039/0040 contract checks read `sqlite_master` and are extended by the migration.
20. **Attribution, late effects and frozen reports: effect measurement is separate from report attribution.**
    - *Effect measurement never depends on attribution.* The exact guarded final-plan counters are persisted on every scoped receipt whether or not an owner can be named. Attribution is two extra columns bound in the applied statement: C1 `measure_gen = (SELECT attempt_gen FROM projection_run WHERE <catalog_enrichment row> AND lease_id = ?)` under the lease guard the batch already carries, and EPG `measure_run_key` (the run lineage `programmeRunId:generation` plus `owner_epoch` of the fencing run row, ADR 0238) likewise. If no live owner row can be named, the attribution columns stay NULL: the receipt is **measured and unattributed**, counted in every origin and lifetime total, and shown as an unattributed bucket in reports. D0 enumerates every committing path (write, retry, reconcile, repair) and proves which are fenced.
    - *A freeze has an explicitly disjoint scope.* **EPG:** one freeze per outcome of one run lineage; its scope is the receipts of that lineage only, and it never reads another run. The delta is `aggregate(receipts of the lineage) − SUM(prior freeze deltas of the same lineage)` computed in the outcome's own batch; the freeze row's primary key `(lineage, outcome_id)` and the existing outcome CAS (ADR 0208, ADR 0228) make it exactly-once. **C1:** the episode's closed interval `[lower, boundary_through]` of `attempt_gen` only (ADR 0233's close witness), as a direct disjoint `SUM`, with no prior-delta subtraction and no origin-wide total; a new lease past the witness has `attempt_gen > boundary_through` and belongs to the next episode. The ADR 0233 immutable final event is preserved.
    - *Late effects are legitimate and visible.* A retry, reconcile or repair that commits after a freeze (ADR 0231 decision 11, ADR 0228 silent completion) keeps its attribution and is exposed as the **attributed residual** of its lineage or generation, `live − frozen`, even if that run never gets another outcome and no event is created. The residual is read for the bounded set of lineages and episodes in a report window; it is not an anomaly and it is never silently added to a frozen row.
    - *Lifetime is independent of freezes.* It is one indexed aggregate by origin over every scoped receipt exactly once: measured and attributed, measured and unattributed, `settled`, `unmeasured/mode_off`. Receipts are never deleted, so this is the retention-bounded read, paged by origin and run on an admin read, with its measured cost recorded in slice evidence; a periodic roll-up is a separate decision only if that cost proves too high. There is no global lifetime accumulator.
    - *Unknown coverage is separate from totals.* The attribution index covers every row of the scoped operations, including `measure_state IS NULL` (old code, gate off), so reports show NULL counts as unknown legacy coverage beside, not inside, the totals.
    - *Tests:* two interleaved EPG runs (no mixing of deltas), a new C1 lease past the close witness, a late repair with no subsequent event, a freeze racing a commit, crash and replay of the outcome batch.
21. **Receipt-less observations.** A noop plan returns counts and writes no receipt; refusals, agreed and conflicts mostly occur there. There is no exact ledger. They are report counters labelled **attempts** or **samples** with coverage (visited versus measured) and an `unknown` bucket, and a number is a lower bound only where dedup is proven. A positive witness is a coherent decision record, for example a refusal with the planner's inputs (stored origin and rank, the locked field, the observed-value digest), kept as a bounded sample; the existence of a `film_metadata_field` or history row proves a write, not a refusal, and is cited only for writes. History keeps the ADR 0231 rule: the writer's own `history` counter is never added to the independent `film_metadata_history` count.
22. **AIR-636 stays pending and is independently accepted.** This ADR does not close it. Natural acceptance (refusals, conflicts, pins, language, EPG unknown) uses the measurements as soon as the gate is active (D4), and its partial natural evidence is preserved; it does not wait for the retirement of unrelated writers. A `CHECK` or absence of opportunity is not a pass. EPG-specific criteria, when the EPG input retires, are re-pointed to the C1 origin for refusals, conflicts, pins and language; the "EPG unknown" criterion needs an explicit owner decision recorded on AIR-636.

### Clause dispositions

| Record and clause | Disposition |
| --- | --- |
| ADR 0231 decision 1 (boundary = applied transition) | **Retained** |
| 0231 decisions 2, 3 (permit, effect row) | **Superseded** by decisions 12 to 16 |
| 0231 decisions 4, 5 (settle, precedence) | **Amended**: `settled` state and DB classification (decision 15) |
| 0231 decisions 6, 7 (epoch, close-before-revert) | **Superseded** by the reversible gate and gate-then-code order (decision 17) |
| 0231 decisions 8, 9 (observation, pass tables) | **Superseded** by decision 21 |
| 0231 decision 10 (exact totals, no dropping cap) | **Retained in intent**: numeric columns, SQL `SUM` |
| 0231 decisions 11, 12, 14 (frozen outcome, history rule, admin read) | **Retained**, adapted to decision 20; late retry, reconcile and repair effects stay legitimate and are shown as later actual effects without an event |
| 0231 decisions 13, 15, 16 (stages, retention, guarantee) | **Superseded** by the delivery graph and decisions 15, 17 (no keys to prune) |
| 0231 option A, DB-enforced completeness | **Retained**, with the precise limit stated in decision 15 |
| ADR 0219 decision 3 (scopes) | **Amended**: scopes, members, cutoffs and flags retire after the catch-up exit |
| ADR 0219 decision 6 (execution) | **Amended**: universal path predicates (decision 4); lease, budgets, fairness unchanged |
| ADR 0219 decision 11 | **Amended**; "no unsolicited time-based upstream refresh" is enforced by retiring `metadata_sync` |
| ADR 0211 (C1 producer) | **Retained**; its dependence on scope signals is replaced by decision 4 |
| ADR 0232 decisions 1 to 5, 7 | **Preserved as the binding mechanism**; implementation stays AIR-697's, a retirement prerequisite here |
| ADR 0232 decision 6 | **Amended** (one predicate): usable core metadata is read from C1 `core` state |
| ADR 0224, ADR 0214 (D13 count shape becomes the receipt columns), ADR 0207, ADR 0233 | **Preserved** (0233 migration 0061 stays on hold under AIR-770) |
| ADR 0228, ADR 0238 | **Preserved**; settlement and coverage predicates amended at EPG input retirement (above) |
| ADR 0236 as amended by ADR 0242 | **Preserved unchanged** |
| ADR 0240 (Events D1-owned) | **Coordinated**: poster outbox disposition only |

## Alternatives considered

- **ADR 0231 as Accepted (R)**: permit, epoch, effect, observation, pass, run and lifetime tables and a group freeze. Exact, but a large mechanism for a gap the receipt's own applied transition already closes. Not selected after the owner chose T.
- **T+ (a durable observation ledger of receipt-less decisions).** Not designed here; the owner direction excludes it. T states its limit (decision 21) instead.
- **A permanent membership registry for every Film.** Violates compute-first; absence of a state row and of per-part rows is derivable.
- **A scope-based carrier for Films without a TMDB claim.** Rejected: LID-only Films could never be admitted.
- **A new scheduler or inbox for creation, or a second AIR-697 handoff.** Rejected; one trigger writes the existing inbox and ADR 0232's acknowledgement is the only handoff.
- **Rely on the 15-minute reconcile or the best-effort kick for AIR-697.** Rejected: neither establishes the approved bound.
- **Keep `metadata_sync` as a second metadata writer.** Rejected by INV-7 and by its time-based refresh.

## Consequences

- One automatic writer contract for Film facts; EPG, `metadata_sync`, admission poster hydration and R2 mirrors retire one at a time with proof.
- The receipt table grows 23 nullable columns, one nullable column on `canonical_revision`, up to three triggers (shape, immutability and witness) and indexes over every attributed row. The write cost per scoped receipt grows by the column bytes; rows written (including index writes) is measured in slice evidence and is not a threshold on Workers Paid.
- A noop plan keeps no exact ledger; reports are honest about attempts and coverage. The DB cannot prove the row-less decision counters (decision 15).
- A migration follows the 0039/0040 pattern (nullable typed columns on a STRICT table, `sqlite_master` contract checks, new triggers).
- Risk: a `present` signal for every Film adds one inbox row per admission, bounded by admission rate and consumed by the existing drain (50 per loop). Risk: an older Worker acknowledges `present` without effect until it is gone (decision 9, mitigated by the catch-up anti-join).
- Unverified runtime facts block specific retirements, not the ADR.

## Recovery and migration boundary

This ADR authorizes nothing in production. Every schema apply, gate flip, trigger apply, catch-up run, cutover and retirement is a separate owner-gated step, and ordinary permitted read-only (L0) verification and offline implementation need no extra gate. Code rollback does not revert D1 columns, triggers, the gate, the control row or retired R2 objects.

**Delivery graph (no migration numbers reserved; each node is its own card):**

| Node | Content | Depends on | Gate |
| --- | --- | --- | --- |
| D0 | Offline inventory proof: every `writeFilmFacts`, `metadata_sync`, dictionary, chain and poster caller; reachability of the unverified paths; ADR 0228/0238 predicate map | none | none |
| D1 | Offline migration and tests: receipt columns, `canonical_revision.last_request_id`, control revision and `measure_gate`, CHECKs, shape, immutability and witness triggers, indexes, contract-check update, older-code and in-flight tests | D0 | none |
| D2 | Schema apply (L2) | D1 | owner |
| D3 | Writer: final-plan counts into `appliedTail`, settle writes `settled`, reports and admin read. Deployed only after D2, or with a proven schema-compatible inert path before D2 (older schema and gate `off`) | D1, and D2 or the inert-path proof | none (inert while the gate is `off`; a code deploy never enables it) |
| D4 | Gate `require` (reversible), after proof no older Worker serves | D2, D3 | owner |
| D5a | Offline: universal consumer predicates, `present` kind, moot rule, derived priority facts, catch-up control and tests (compatible with current data, carrier inert) | D0 | none |
| D5b | Deploy D5a; prove no older Worker serves | D5a | delivery |
| D5c | Apply the `film` INSERT trigger and its schema and control activation (`present` kind, `universal_enabled`, catch-up control row) as an explicit operation, not a side effect of a code deploy | D5b | owner operation gate |
| D6 | Set `universal_enabled`, run the catch-up and prove its exit (including per-part and un-hold); the flag change and the run are explicit owner operations | D5c, ADR Accepted | owner operation gate |
| D7 | AIR-697 acceptance on a normal Sync, three Film cases, including under an offline synthetic backlog | D6 and the AIR-697 handoff mechanism | natural evidence |
| D8a | Poster consumers cut over to canonical `film_metadata.poster`; negatives to D1; outbox disposition under ADR 0240 | D6 | per slice |
| D8b | Full credits parity (census) and EPG credits retirement | D6 | per slice |
| D8c | EPG metadata input retirement with the ADR 0228/0238 predicate amendment | D7, D8a, D8b | owner |
| D8d1 | Reader replacement: `catalogMetadataRead` and `localizedTitleStore` fallbacks, `ratingsFilmLabels`, the footer, backup/export, the offline importer and the `mirror-read.js` degraded view read D1 or are explicitly removed, each with tests | D7 | per slice |
| D8d2 | Stop the writers: `metadata_sync` stage, routes, callers and R2 mirror writes | D8d1 | owner |
| D8d3 | Delete the R2 objects and the fallback branches | D8d2, zero-reader proof | owner per object |
| D9 | Retire scopes, members, cutoffs, flags and the `held` maintenance (one-way for code, decision 9) | D6, D8c, old-version exclusion | owner |
| D10 | AIR-636 natural acceptance and EPG-criteria decision | D4 only | owner decision for EPG-specific criteria |

The D0 and D1 negative tests are genuine blocking proof before any activation (D4, D5c, D6): exact-proof settlement of a stale `pending`, the mandatory witness bump, a refused false `settled`, and the mode and revision fences. If an invariant cannot be proved, the affected implementation stops and returns a concrete issue to the owner; it is never weakened silently.

AIR-723 to AIR-729 stay in Freeze; no automatic unfreeze and no scratch gate. Proposals: AIR-723 **redesign** as D0 plus the D1 offline proof (no epoch); AIR-724 (scratch feasibility) **supersede**, the trigger and ALTER compatibility is proven offline in D1 against the real migration chain; AIR-725 **redesign** as D1; AIR-726 **retain** as D2; AIR-727 **redesign** as the D3 admin read; AIR-728 **supersede** (no driver, no group freeze) by D3; AIR-729 **redesign** as D4 and D10. The owner decides each.

## Acceptance matrix

| Scenario | Expected |
| --- | --- |
| Film inserted by admission, no rated or discovery admission, **no TMDB claim** (LID-only) | `present` signal, state row, Letterboxd and localization parts enriched, TMDB parts typed `unresolved`; no membership needed |
| Missing per-part work on an existing Film with a `film` row | catch-up reopens exactly the missing applicable part |
| Redirected or merged Film | stale `present` closed by the moot rule; survivor has its row |
| Control paused | nothing consumed or written |
| Existing un-enriched Film added to the Watchlist | `live` by a positive fact, within the AIR-697 ceiling under a synthetic backlog (D7) |
| Existing enriched Film added to the Watchlist | no new upstream work |
| Film admitted from a Watchlist add, then left the current snapshot, core not yet usable | `live` by the add observation (ADR 0264 Accepted, option A); no new registry |
| Same Film after core is usable, no current membership, rated fact or EPG availability | `background` (O-1b); clause (4) no longer keeps `personal` |
| EPG-only Film with no Watchlist | enriched (INV-9), `live` by availability |
| Film with personal and availability authoritatively absent, large seeded backlog | `background` (O-1b), progresses in the background share |
| Film with an unknown fact (read failure, pending identity) | `live` |
| Film that gains a Watchlist fact | leaves `background` on the next pick |
| Old Worker serving when the trigger is applied | blocked by the D5b proof; any skipped Film found by the catch-up |
| TMDB id absent versus lookup failed | typed states; failure never creates another Film |
| Documentary or concert Film | enriched, never excluded |
| Real mutation recorded as `settled` | trigger rejects (`last_request_id` equals the request id) |
| False `mode_off` on an active-mode write | trigger rejects (live mode and control revision must match at commit) |
| EPG blank fill with no field or history row | valid `measured`, fills=1, witnessed by the revision tail |
| Agreed-only update, clear, retry of one request id | each one measurement, valid shapes |
| Historical readback of a request whose rows exist | `settled`; row presence is never a mutation proof |
| `film_facts` without a metadata input, active mode | measured zero vector, live mode and revision fenced |
| Obligation behind more earlier-due Films than the `dueFilms` window | selected by the addressed lookup before the paged work |
| Late retry or reconcile commit after a `passed` outcome | exposed as the attributed residual of its run lineage and counted once in the lifetime aggregate, no user event |
| Two interleaved EPG runs | each freeze reads its own lineage only |
| New C1 lease past the close witness | belongs to the next episode interval |
| Effect with no nameable live owner | measured and unattributed, in origin and lifetime totals |
| Obligation with core already ready, availability pending | no precedence (O-2 scope) |
| Old code or gate-off receipts (`measure_state` NULL) | counted as explicit unknown coverage in every report |
| `present` signal while an older Worker serves, Film without membership | stays pending, no lost work |
| Rollback before retirement, then reactivation | flag cleared first; catch-up re-opened and re-covers missing parts |
| Pending or failed receipt carrying measurement columns | `CHECK` rejects |
| Update of a measurement after `applied` | trigger rejects |
| Provenance mode `off` | `unmeasured/mode_off`, distinct from measured zero |
| Unrelated receipt kinds and merge with the gate `require` | unaffected |
| Old-code batch in flight when the gate flips | whole batch rejected, receipt pending, new code retries |
| Gate cleared and reactivated | old rows stay `unmeasured (gate off or old code)` |
| Repeated freeze, crash and replay, late repair, episode across lease generations | each receipt in exactly one interval; a late effect is a legitimate attributed residual (`live − frozen`), the frozen report stays immutable, the lifetime counts each receipt exactly once, NULL legacy rows count as unknown coverage; a stale `pending` is settled only through D15's pending-state separator (exact proof), never by `write_key` or a marker alone |
| Noop plan with refusals | attempt counter with coverage and a bounded decision sample; no receipt |
| Owner correction after fill | `owner_route` value kept; counted from the owner command row |
| Two runs commit the same plan concurrently | revision CAS admits one; one measurement |

Cost, latency and fairness evidence required before D8c: rows read and written per drain step and per catch-up page, drain latency percentiles for the three AIR-697 cases under the synthetic backlog, the background share (about 1 in 8) unchanged, and the old-versus-derived class census.

## Evidence

- **Original decision:** [AIR-769](https://trello.com/c/z96Skw6c), owner direction T recorded in the card comment linked above.
- **Implementation:** none.
- **Dated verification:** not recorded; static code reading of `main` `abd7855` on 2026-12-05 and the review of HEAD `c52ccb4`. No production read was made.
- **Uncertainty:** production activity of `metadata_sync`, scope and flag states, the dictionary and chain `film_facts` metadata inputs, readers of `discovery_admission.poster` beyond those listed, whether `watchlist_film` writes reach `commit()`, whether the planner re-plans on a version change, whether every committing write, retry, reconcile and repair path is fenced by a live owner row (attribution), the exact field set of the existing readiness derivation behind ADR 0232's usable metadata, the size of the un-enriched backlog, and the ADR 0228/0238 predicates beyond those named.

## Follow-ups

- None for O-1b and O-2a: both priority directions are decided and recorded above; the final ADR disposition stays with the Controller's recorded owner decision.
- Individual retain, redesign or supersede decisions for AIR-723 to AIR-729 as proposed above.
- D0 to D10 as separate cards; migration numbers are assigned at their own apply gates.
- AIR-636 decision on EPG-specific criteria.

## Current and target diagrams

Current (solid arrows are code paths that exist today):

```mermaid
flowchart LR
  EPG[EPG Producer film_facts] --> W[writeFilmFacts]
  MS[metadata_sync] --> W
  C1[Catalog Enrichment facts unit] --> W
  W --> FM[(film_metadata_field and history)]
  W --> R[(canonical_write_receipt applied)]
  CR[C1 credits and EPG credits via mutateFilm] --> CRD[(film_credit)]
  OWN[owner_route] --> OC[(film_metadata_owner_command)]
  OWN --> FM
  SIG[film_rated_admission and discovery_admission triggers] -->|admitted signal, tmdb claim and scope| C1
  PW[weekly poster retry] --> DA[(discovery_admission.poster)]
```

Target (accepted; dashed arrows are priority facts, not writers):

```mermaid
flowchart LR
  FI[film INSERT trigger] -->|present signal| C1[Catalog Enrichment, universal path]
  ACK[ADR 0232 handoff and acknowledgement] -.positive fact and due re-arm.-> C1
  EPGA[EPG: availability only] -.priority.-> C1
  C1 --> W[writeFilmFacts]
  W --> FM[(film_metadata_field and history)]
  W -->|final plan counts in the APPLIED UPDATE| R[(receipt measured, settled or unmeasured)]
  C1 --> CRD[(film_credit via mutateFilm, outside the measured gate)]
  OWN[owner_route] --> OC[(film_metadata_owner_command, counted from its row)]
  OWN --> FM
  R --> REP[reports: SUM over a disjoint interval or key, frozen in the close batch]
```

## Amendment 2026-12-22: a retry time is eligibility, not a place in the queue

**Accepted** 2026-12-22 (Europe/Madrid). Approval source: [Product Owner decision recorded by the Coordinator on AIR-816](https://trello.com/c/xuJ72JqK#comment-6b2a8c335eec2868898a0f89).

Decision 5 kept the `(retry_at, due_since, film_id)` order. In that order every Film that was never deferred stands before every Film that was deferred once, even when the retry time passed long ago, so with a steady arrival of new work a deferred Film is never reached ([evidence](../evidence/catalog-enrichment/air-816-deferred-film-due-order-2026-12-22.md)).

- `retry_at` decides **when** a Film becomes eligible again. It is not its place in the queue.
- Once the retry time has passed, the Film joins the common order by how long it has waited (`due_since`, then `film_id`).
- Unchanged: the `live` and `background` classes, the 1-in-8 background share and the O-2a addressed selection. No migration, tier or quota.
- No legacy poster is shown as a temporary replacement for a Film that waits for its core.

This amendment authorizes no manual run, production write, flag, migration or R2 deletion.

## Amendment 2026-12-25: the «Постеры» admin section is removed

**Accepted** 2026-12-25 (owner decision: remove the admin page only; poster coverage, sweep and monitoring stay; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2307#issuecomment-8075100346)). The page `/admin/posters` and the HTTP route `GET /api/admin/posters` are deleted, together with the unbundled page runner `src/admin/posters-run.js`. Node D8a's coverage derivation is unchanged: Admin health, the Monitor stream `catalog_posters` and the `posters` view of the MCP tool `admin_inventory` still read it. `POST /api/enrichment/catalog/posters` (ADR 0048) is not affected. Mentions of the page or its GET route in this and earlier ADRs are history.


## Amendment 2026-12-27: production countries and characters of a Film

**Decision.** Catalog Enrichment also owns two facts of a Film, both as TMDB states them: its production countries and the characters its actors played or voiced. Newly enriched Films get them with their enrichment; Films enriched earlier get them gradually in the background at low priority, with no operator run.

- **Relations, one row per value** (migration 0116): `film_production_country(film_id, country_code)`, ISO 3166-1 alpha-2, indexed by country; `film_character(film_id, record_id, position, character_name, voice)`, keyed by the TMDB actor record `person:tmdb_actor/<id>`. A Person merge or split therefore moves nothing: readers reach the canonical Person through `person_record`. Country and character names are not translated; TMDB states character names in one language whatever the request language.
- **Splitting.** TMDB's ` / ` separates characters. `(voice)` becomes the `voice` mark (a closing one speaks for the whole list) and `(uncredited)` is dropped.
- **Not the credit record.** `film_person_credit_record.character` holds one string for a credit of one source and stays unused: it cannot hold several characters, and the facts of TMDB must not depend on which source gave the credits of a Film.
- **Queue.** `film_tmdb_detail` is the observation state: one row per Film with a trusted TMDB movie id, `observed_at` NULL while owed. The migration seeds it; triggers on `film_external_id` queue a new or changed id and drop the facts of the previous record. It is persisted rather than computed because "asked and there is nothing" and the retry time cannot be derived from the facts.
- **Writers.** The enrichment step writes from the TMDB detail answer it already has; no extra request. The background fill takes a few queued Films per firing of the existing two-minute cron, under the owner's pause of enrichment, only while neither the Film nor the Person run holds its lease, outside an EPG publication window, through the shared upstream cooldown. Both write one guarded batch pinned to the queued TMDB id; an unchanged observation writes nothing. These are source observations: no `canonical_revision` bump and no operation receipt.
- **Failures** back off (one day, doubling, at most 30 days) and never affect the enrichment parts or their counters.
- **Boundary.** A Film with no TMDB movie id (TMDB TV admission, Letterboxd only) has neither fact. No periodic refresh of an observed Film is added. A film merge removes the retired rows with the retired Film (cascade).

Delivery follows the global D1 schema gate: the code is inert until migration 0116 is applied, and the apply, which also starts the background fill, needs its own owner approval. This amendment authorizes no production write.

## Amendment 2026-12-27: the old poster writer is retired

**Accepted** 2026-12-27 (owner decision, option «Убрать целиком»: retire the old poster writer completely; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2437#issuecomment-8121196381)). This replaces the part of the amendment of 2026-12-25 that kept the sweep and said `POST /api/enrichment/catalog/posters` was not affected.

- Removed: the daily cron `24 3 * * *` UTC and its weekly sweep, the owner's run-now of the process `posters`, the footer source `posters`, the dashboard tile and background page row, the MCP status component `posters`, `POST /api/enrichment/catalog/posters`, the negative seed at admission and `DiscoveryAuthority.applyPosters`.
- Accepted loss: the 90-day recheck of a TMDB "no poster" answer. A poster then arrives only when a source change makes Catalog Enrichment refetch the Film.
- Kept: the canonical poster coverage and the Monitor stream `catalog_posters`; readers of the stored admission poster for slots without a proved canonical Film and for the Finds fallback; stored `catalog_posters` Events (kept in the list with their titles, without a type filter on the Events screen or in the admin journal); the checkpoint reader of the Events owed census.
- The value `posters` stays allowed by the `background_pause` table; no code writes it. No migration.
- R2 `epg/catalog-poster-weekly.json` and `epg/catalog-poster-negatives.json` are not deleted. That needs a separate owner GO.

This amendment authorizes no production write, flag, migration or R2 deletion.
