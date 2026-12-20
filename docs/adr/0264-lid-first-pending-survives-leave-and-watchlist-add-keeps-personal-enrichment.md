# ADR 0264: LID-first Watchlist pending is not cancelled by leave; a Watchlist add observation keeps personal enrichment live until core is usable

**Status:** Accepted  
**Original decision date:** 2026-12-20 (Product Owner: keep pending after leave; ADR 0244 option A — live personal from a Watchlist add observation until core is usable)  
**Recorded at:** 2026-12-20, from `main` `5b801ab0` (contracts and code read at that head; no production write, no Watchlist edit, no S8c).  
**Approval source:** [Product Owner Accept recorded on PR #1758](https://github.com/vladimino/iptv-watchlist/pull/1758#issuecomment-7885976942). Owner decision of 20 December 2026, 12:36 Europe/Madrid, in the Film Admission Project chat. Authorizes the agreed implementation; no production operation.  
**Related work:** [AIR-974](https://trello.com/c/XAatOgZp) (parent [AIR-775](https://trello.com/c/JrqUlFXd)); [ADR 0186](0186-letterboxd-sync-and-independent-watchlist-authority.md) decision 5; [ADR 0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) `personal` predicate; [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) decision 9 wording  
**Supersedes:** None. It **amends** only the clauses listed in decision 5. The original texts of those Accepted records stay as history; the amendment takes effect through the later implementation delivery.  
**Superseded by:** None

## Context

LID-first Watchlist admission is work on `watchlist_admission_pending`, not a second Film and not current membership. [ADR 0186](0186-letterboxd-sync-and-independent-watchlist-authority.md) decision 5 currently treats leave as cancellation of that work:

> An id that leaves the Watchlist before it was resolved is marked `superseded` by the `removal_enqueue` effect of the removing version and is not retried; if it returns, a new `pending` row is the continuation of the same primary key.

Confirmed at `main` `5b801ab0`:

1. **Promotion inserts pending.** `publishSnapshot` writes `watchlist_admission_pending` for added lids. A later add reopens only `state IN ('superseded')` as `pending`.
2. **Due work is pending only.** `dueAdmissions` selects `state='pending'`. Leave does not hide a still-pending row; **supersede does**.
3. **`removal_enqueue` supersedes.** `src/letterboxd-sync-effects.js` enqueues the Ratings lookup (O3, membership-only) **and** calls `supersedeAdmissions` for every removed lid. That UPDATE sets `state='superseded'` and clears `next_retry_at` for pending rows.
4. **Re-open is a later add.** The only ordinary reopen of `superseded` is a later Watchlist add. That is “wait for the next Watchlist appearance to bind TMDB”.
5. **Owner requeue inherits the same premise.** `requeue` of a `terminal` / `age_exceeded` row skips `not_on_watchlist`.
6. **Enrichment after admit uses current membership.** [ADR 0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) `personal` is true for a `watchlist_film` row, a `film_rated_admission` row, or an unsettled ADR 0232 occurrence. A just-admitted lid that has already left the current snapshot has none of those, so it is `background` while an on-air EPG guest is `live` (`available`).
7. **Producer targets stay listed ids.** [ADR 0241](0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) decision 9: the Producer's `film_facts` targets are listed Watchlist ids; a raw unresolved Watchlist key stays the Watchlist's own LID-first work. Whole-snapshot fail-closed stays.

The control observation on AIR-974 (lid `3mQy`) left the list while still unresolved: pending became `superseded`, no Film, Events `film_id` null. LID-first proof is unchanged and sufficient. Discovery TMDB-first guests still become Films without ever sitting on Watchlist. That inverts the owner's priority: a lid that **was** on Watchlist should outrank a random EPG guest, including after leave, and including when a Diary last-night watch is not ingested. The Watchlist is not edited.

AGENTS.md already says every **admitted** Film enters lifecycle and membership is a filter, not the catalog boundary. The drop happens **before** admission, so those sentences never applied. This record amends the drop rule and the enrichment class after admit.

## Decision

Leaving the current Watchlist snapshot does not cancel LID-first admission work. A Watchlist **add observation** is a personal-radar fact: after the Film exists, Catalog Enrichment treats it as `personal=true` / `live` at least until core is usable. Current membership remains a filter, not the catalog boundary and not the admission-work boundary.

Acceptance of this record authorizes implementation of the agreed scope. It authorizes no production write, forced Sync, Watchlist edit, S8c activation, flag, Task, Access change or other named operation. Live runtime stays as today until that implementation is delivered.

### 1. Keep `watchlist_admission_pending` after leave (ADR 0186 decision 5)

- Do not mark a LID-first ledger row `superseded` because the lid left the current snapshot.
- `removal_enqueue` still enqueues the Ratings lookup (O3). It does **not** call `supersedeAdmissions`.
- The row stays `pending` (same primary key, existing backoff and attempt visibility, owner dismiss / `terminal`). `dueAdmissions` already selects `state='pending'`. No new queue, state or scheduler. Do not invent a `departed` state.
- A later re-add is not required and is not identity proof. Do not edit the Watchlist.
- Diary ingest remains independent. Do not wait for it.
- After admit: the existing unified commit (movie or, under ADR 0262, TV). Events fill `film_id` once ([ADR 0240](0240-events-are-d1-owned-relational-facts.md)); no Events redesign.
- The `superseded` enum value remains for history. It is not the leave-before-resolve outcome. ADR 0232 add/remove/re-add of a **listed** occurrence is a different table and is unchanged.
- Implementation reopens existing leave-superseded rows as `pending` (same primary key) so they are due without a Watchlist edit. `resolved` and `terminal` rows are untouched. Exact SQL, whether `supersedeAdmissions` is deleted or simply not called from `removal_enqueue`, and the reopen batch shape are engineering.
- The owner `requeue` skip `not_on_watchlist` for `terminal` / `age_exceeded` is the same cancelled-work premise and is retired with it. `dismiss` is unchanged.

### 2. Watchlist add observation keeps `personal` / live until core is usable (ADR 0244 option A)

`personal` is true when any of:

1. a `watchlist_film` row of the Film,
2. a `film_rated_admission` row of the Film,
3. an unsettled ADR 0232 occurrence of the Film,
4. a Watchlist **add observation** of the Film (indexed listing evidence and/or the admission ledger's first-seen / change-row evidence) **and** core is not yet usable.

It is **absent** only when every table that could hold (1)–(4) was read successfully and none holds, or when (1)–(3) are absent and the only remaining add observation is for a Film whose core is already usable. It is **unknown** on read failure, pending identity, or an unreadable source. Unknown is never absent.

O-1b class mapping is unchanged: a positive personal or availability fact is `live`; both authoritatively absent is `background`; any unknown fact is `live`. After core is usable, clause (4) no longer keeps `personal` true; current membership, rated facts and EPG availability still apply. Reuse indexed facts; no new membership registry, queue or materialised radar table. Exact join, listing-evidence pin and `usableCoreReadiness` wiring are engineering.

Rejected option B (admission-only: mint the Film, leave enrichment on current membership / EPG / rated facts) is recorded so it is not re-opened without a material reason.

### 3. ADR 0241 decision 9 wording

LID-first **work** is the pending ledger, not current Watchlist membership. Decision 9 whole-snapshot fail-closed **stays**. Producer `film_facts` targets remain **listed** Watchlist ids; this record adds no Producer population, priority or target class, and does not add departed lids as Producer targets. A programme member that is not listed stays outside the Producer.

### 4. AGENTS.md Canonical Film

Priority may follow a Watchlist **appearance** (an observed add), not only current membership. Eligibility still starts at admission. Membership and availability remain filters, not the catalog boundary.

### 5. Clauses amended by this record

This record amends only:

1. **ADR 0186 decision 5**, the **Superseded** bullet, test T22, and the `not_on_watchlist` skip of owner `requeue` for `age_exceeded` terminals. O3 membership-only removal, the three causal effects, and the rest of the ledger (backoff, bound, concurrent writers, owner dismiss) stay.
2. **ADR 0244** decision 5 `personal` predicate (option A). O-1b, O-2a, classes, the 1-in-8 background share and the rest of 0244 stay.
3. **ADR 0241 decision 9** wording only: source eligibility for LID-first work is the pending ledger, not current membership. Fail-closed and listed Producer targets stay.
4. **AGENTS.md Canonical Film**, the priority sentence named in decision 4.

The ADR registry and the `Amended by` notes on those records are updated in this documentation delivery. Current-runtime descriptions stay accurate until the implementation is delivered.

### 6. What is not decided here

No runtime code, schema, migration, flag, Scheduled Task, backfill, import, cutover, forced Letterboxd or Producer run, Watchlist edit, Diary challenge, S8c activation, Events redesign, lid-only admission, Discovery TV, or Producer snapshot-policy change. ADR 0256 and ADR 0262 proof rules are unchanged. ADR 0232 stays the listed-freshness mechanism; do not reuse its supersede as the admission-ledger rule. ADR 0173 / O3 stay: removal is membership-only; a Film is not deleted.

## Alternatives considered

- **Keep supersede-on-leave; wait for the next Watchlist add.** Rejected by the owner on 20 December 2026: a film that was on Watchlist and then removed is more important than a random EPG guest; waiting for the next appearance to bind TMDB is wrong; do not edit Watchlist.
- **New `departed` ledger state, queue or scheduler.** Rejected: `pending` plus the existing due select is enough.
- **Add departed lids as Producer `film_facts` targets, or relax ADR 0241 decision 9 fail-closed.** Rejected: LID-first work stays on the Watchlist admission pass; fail-closed stays.
- **0244 option B (admission only; enrichment stays current membership / EPG / rated).** Rejected by the owner on 20 December 2026: enrich as well as admit; option A.
- **Treat listing evidence as `personal` forever.** Rejected as wider than the decided bound: the add observation keeps `personal` / live **until core is usable**; after that, O-1b uses current membership, rated and availability facts.
- **A new parallel admission owner (a 0264-only ledger).** Rejected: amend ADR 0186 and ADR 0244.

## Consequences

- After implementation, an unresolved lid that leaves the current snapshot stays due on the existing three-per-step Watchlist admission pass, including no-op scans. Control lid `3mQy` is in that class.
- After admit, that Film is `live` for Catalog Enrichment at least until core is usable, even when it is no longer a current Watchlist member and has no EPG availability.
- Removal remains membership-only (O3). Ratings enqueue still runs. Catalog Film, once admitted, is not deleted.
- `superseded` on the admission ledger stops being written by leave. Historical leave-superseded rows are reopened as `pending` by the implementation. Identity-inventory `history` for `superseded` remains valid for any leftover historical rows.
- Leave-superseded rows that stay `pending` (and historical rows the implementation reopens) occupy ADR 0186's `pending` cap. Reopen must not fill the cap and then refuse new Watchlist promotions (`admission_ledger_full`) without a visible, bounded plan. Exact reopen batch shape is engineering.
- Until implementation is delivered, live Sync still supersedes pending on remove.

## Recovery and migration boundary

This record writes no data and changes no runtime. Implementation is a later delivery on the existing Letterboxd admission and Catalog Enrichment paths. A code revert would not undo Films admitted after a later live delivery, nor restore `superseded` on rows the implementation reopened. No flag, migration or production operation is authorized here.

## Evidence

- **Product direction:** owner decisions of 20 December 2026 on AIR-974: (1) keep `watchlist_admission_pending` after leave; (2) Watchlist add observation keeps personal / live enrichment until core is usable (0244 A). Durable card: [AIR-974](https://trello.com/c/XAatOgZp).
- **ADR Accept:** [Product Owner Accept](https://github.com/vladimino/iptv-watchlist/pull/1758#issuecomment-7885976942), 2026-12-20, keep pending after leave and 0244 option A.
- **Binding drop rule:** ADR 0186 decision 5, bullet Superseded; runtime `removal_enqueue` → `supersedeAdmissions`.
- **Implementation:** not started. This PR is documentation only.
- **Dated verification:** not recorded. No production admission of the control lid is claimed.
- **Uncertainty:** listing-evidence capability may still be `capture` rather than `sealed`; the implementation derives the add observation from whichever indexed Watchlist facts are readable (ledger, change rows, listing evidence) and treats an unreadable source as unknown, never absent.

## Follow-ups

- Implementation after Accept: stop supersede on `removal_enqueue`, reopen leave-superseded pending rows, derive `personal` clause (4). Natural Letterboxd slot acceptance on AIR-974. S8c, Watchlist edits and forced runs stay out of scope.
