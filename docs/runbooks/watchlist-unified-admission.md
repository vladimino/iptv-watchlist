# Watchlist unified LID-first admission: cutover gate, fence and rollback

**Status: dormant. No operation described here exists in production.** The adapter `src/watchlist-admission-unified.js` is not imported by any route, job, cron, Producer, Workflow or Admin action and is not bundled. The live Watchlist admission is the existing bounded same-run check through the older one-key coordinator, unchanged. This page records what must hold before the Watchlist route switches to the unified commit, and how to stop or roll back afterwards. It authorizes nothing by itself.

## Why this is a gate

The switch changes which writer creates a Watchlist-admitted Film: from the older coordinator (TMDB claim committed, lid as alias, trusted lid claim attached later) to the unified commit (both verified claims, the page-check evidence row and both receipts in one fenced batch, owner resolved by either claim). The proof, the freshness path and the Watchlist ledger semantics do not change; the writer does. Two writers for one source is the failure this gate exists to prevent, so activation is one reviewed change with its own owner authorization for **this source only** — Diary (S5b) and rated archive (S5c) keep their writers and their own gates.

## Before activation (owner decision, recorded on the delivering card)

1. **Source-specific GO:** the owner's explicit authorization to cut over the `watchlist_admission` route only. No global admission toggle exists or may be introduced for this switch.
2. **Wiring and fence in one change:** the Watchlist route of the existing identity check calls the adapter (with the real bounded check injected) **instead of** the older coordinator, and the older path refuses the `watchlist_admission` route from that moment. The adapter refuses `old_writer_not_fenced` until the composing slice supplies `fenceOldWriter()` resolving to exactly `true` for this source — that proof is the fence; there is no flag or global toggle to flip. Beneath it, the admission marker pin every batch asserts (`d1` at its generation) fences a stale generation whole. Confirm no other caller still routes Watchlist admissions to the older path.
3. **Live preflight (read-only):** the admission marker mode and generation, the Film/Person marker, schema 0061 installed (the typed-refusal family the adapter may record under), in-flight `admission:lid:*` receipts for the affected lids, and the pending ledger rows the first bounded verification will touch. Migration 0061 being applied is a precondition, not part of this operation.
4. **Bounded verification plan:** a named small set of pending lids, the expected outcome classes (admitted/attached/present, pending by class), and the readback (Film, both trusted claims, evidence row, both receipts applied, the Watchlist row settled with its token guard, occurrence fields and `letterboxd_slot.closed_at` unchanged). No manual sync, import or upstream call is part of the verification beyond the ordinary bounded check the step already performs.
5. **Stop and rollback plan:** the conditions below.

## Behavior to expect once activated

- One LID-first hold per check: the lid key is held around the bounded check, released, then lid and tmdb are reserved in order and committed once. A live reservation elsewhere answers `wait` — it never polls and adds no intentional wait, so the ADR 0232 clock and pin are not extended by this writer.
- A committed admission settles the ledger row `resolved` (`identity:<tmdb>` — the actual verified movie id read from the committed claim). Every other outcome — conflict, typed refusal, unavailable source, wait, an uncertain attempt — leaves the row `pending` by its lid under the existing attempt/backoff policy; a challenge/403/429/cooldown stop also ends the pass with no further source checks, and the uncharged fence refusal (`not_now`, never `definite`) stops it the same way. A retained envelope from an earlier non-committed attempt resubmits with zero new source checks only with its original source object (required, exactly equal on reference and occurrence, evidence on this route); the adapter attaches that envelope automatically to outcomes, thrown failures and pass stops.
- A lost commit reply reconciles from current state on the next step (`present`, no second check, no second write).
- Diary facts, ratings links, membership, EPG and availability are not written by the adapter; downstream attachment happens through their existing paths against the returned `film.id`.

## Stop and rollback

- **Stop:** revert the wiring change (the route returns to the older coordinator in the same deploy) or disable the caller. No cleanup of the adapter is needed to stop; it is not bundled until wired.
- **Code rollback** reverts the wiring and the adapter only. It does **not** revert D1 rows a committed unified admission wrote (Film, both claims, admission row, evidence row, applied receipts), the Watchlist settlements made under the new writer, or markers. Anything admitted under both writers converges on one Film by the owner assertions, but undoing a settlement is its own owner-approved procedure.
- **Forward recovery:** if the unified writer is stopped mid-rollout, pending rows stay pending by reference and the older writer may resume them only after the fence is lifted deliberately — never run both routes for the same source at once.

See [the lifecycle architecture](../architecture/film-person-lifecycle.md#watchlist-lid-first-adoption-the-unified-adapter-for-the-watchlist-source-adr-0241-slice-s5a-dormant-not-live-behavior), [the Letterboxd identity reference](../reference/integrations/letterboxd-ratings.md#watchlist-lid-first-adoption-of-the-unified-admission-dormant) and ADR 0241 decision 11 (the retained ADR 0232 handoff; S13 owns its schema, and no end-to-end SLA is claimed before it).
