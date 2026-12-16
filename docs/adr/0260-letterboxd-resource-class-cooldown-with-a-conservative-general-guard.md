# ADR 0260: One Letterboxd cooldown mechanism with a conservative general guard and resource-class cooldowns for a justified independent failure

**Status:** Proposed  
**Original decision date:** unknown (Proposed; the Product Owner chose direction B at the Concept Review, 2026-12-16)  
**Recorded at:** 2026-12-16  
**Approval source:** direction only, not an ADR decision: [Controller comment recording the owner's «утверждаю» for direction B](https://trello.com/c/8afyVxpR#comment-6b21e1aff1ceeb080ac3ac30). The ADR-specific owner decision is pending.  
**Related work:** [AIR-951](https://trello.com/c/8afyVxpR); [Concept Brief](https://trello.com/c/8afyVxpR#comment-6b21e0061c706fd8d1879626); characterization [PR 1639](https://github.com/vladimino/iptv-watchlist/pull/1639)  
**Supersedes:** None. It narrowly amends [ADR 0211](0211-catalog-enrichment-producer.md) decision 5 and [ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md) decision 7 (one `letterboxd` scope); everything else in both stays.  
**Superseded by:** None

## Context

ADR 0211 decision 5 and ADR 0207 decision 7 give letterboxd.com and boxd.it **one** durable `letterboxd` cooldown shared by every consumer. A challenge on one resource therefore blocks every other consumer. Confirmed facts:

- Production, 15.12 16:31–16:46 Madrid: mode `enforce`, scope `letterboxd`, reason `challenge`, writer `letterboxd-diary`; the Watchlist slot then reported `rate_limited` / `upstream_cooldown` without sending a request (Trello AIR-951).
- Offline characterization ([`tests/letterboxd-sync-cooldown-cascade.mjs`](../../tests/letterboxd-sync-cooldown-cascade.mjs)): a Diary page-1 challenge writes the shared row, the same slot's Watchlist phase sends zero requests, the persisted outcome is `rate_limited` with the reason `upstream_cooldown` (different from a real `http_429`), and the last genuine Watchlist snapshot is unchanged. A skip says nothing about the Watchlist itself.
- Owner GETs (not from the Worker, one client): Diary page 1 → 403 challenge (01:39:50 Madrid), Watchlist page 1 → 200 (01:43:41). This is **not** proof that the two resources are independent for the Worker, and `cf-mitigated` or one local 200 is never proof of a WAF area.
- Schema (migration 0045): `upstream_cooldown(scope PRIMARY KEY CHECK scope IN ('tmdb','letterboxd','wikidata'), until_at, reason, retry_after_s, set_by, updated_at)` with a monotonic trigger (`until_at` never shortens) and a no-delete trigger. Mode `upstream_coordination(id=1, mode off|observe|enforce, revision)`.

The cascade makes an available resource wait for an unrelated blocked one. Removing the cascade is only acceptable if the protection of the blocked resource and every real shared limit stay intact, no challenge is bypassed and no request is added.

## Decision

**One coordinator, one table, one mode. A resource-class cooldown is written only for a justified, independent failure; everything else stays the general `letterboxd` guard.** (Direction B, owner-approved as direction.)

1. **Classes.** A closed list of resource classes of the `letterboxd` scope, encoded in the existing `scope` column (the primary key stays, no new table): `letterboxd:diary` (`/<user>/diary/…`) and `letterboxd:watchlist` (`/<user>/watchlist/…`). Everything else is **general**: boxd.it, film pages, member film pages, lists, search, anything unknown or unparseable. The class of a request is computed in `UpstreamCooldown` from the request URL by one function (`classOfUrl`); no caller passes or names a class and there is no caller exception (a scope is an access domain, not a producer). TMDB and Wikidata are not changed.
2. **Writing (the classification, conservative).** The signal decides the row. A class row is written only if **all** hold; otherwise the **general** `letterboxd` row is written exactly as today:
   - the signal is a Cloudflare **challenge** (`cf-mitigated: challenge` or the existing body test), **not** a 429, a `Retry-After`, or a 403 without a challenge;
   - the request URL is in a listed class **and** the response is that URL's own answer: a redirect to another class, another host or a `/cdn-cgi/` path is general;
   - no general row is active and no **other** class row is active (a second class blocked is evidence of a broader domain);
   - the isolation switch (decision 5) is on and the schema supports class rows.
   Unknown area ⇒ general. A failed class write (for example a CHECK from an older schema) ⇒ the **general** row is written instead; a protection is never swallowed silently.
3. **Reading (any active row blocks).** A request to class X is skipped while the general row is active **or** the row `letterboxd:X` is active. A request to a general URL is skipped while the general row is active **or any** class row is active (an unknown resource gets the conservative answer). **Two distinct active class rows count as the general guard** (computed at read; no extra write). TMDB and Wikidata ignore all of it.
4. **Escalation, no extra request.** While a class row is active, the other classes keep their **already scheduled** requests (no probe, no reordering, no retry, no change of volume). Any 429, `Retry-After`, 403 or challenge answer of **any** class while a class row is active writes the **general** row (decision 2). Independence is therefore never assumed: it is the absence of a signal on requests that were going to happen anyway. If the owner does not accept that the sibling's scheduled request is sent while a class row is active, direction B has no activation path and the general guard stays (see Consequences, R1).
5. **Switch.** One column `resource_isolation TEXT NOT NULL DEFAULT 'off' CHECK (resource_isolation IN ('off','on'))` on the existing `upstream_coordination` row (no new table, no new mode value). It is read with the mode, once per coordinator. `off` ⇒ every write is the general row (today's behaviour) but already written class rows are still honored until they expire. It exists because activation and rollback must be separable from the schema (decision 8).
6. **Monotonic, durable, concurrent.** Class rows reuse the same upsert (`until_at = MAX`), the monotonic and no-delete triggers (recreated on the rebuilt table) and the same Retry-After clamp (30 s … 3600 s, default 900 s for a challenge). Concurrent writers cannot shorten anything; two class rows written at once are read as general (decision 3).
7. **Modes.** `off`: nothing read or written but the mode row (today). `observe`: classification and writes happen, `would_skip` is counted with the class, nothing is skipped. `enforce`: skips as decided. Each telemetry line carries the class in `scope` (`letterboxd:diary`), so the evidence report, the admin cooldown list and the operator script keep working unchanged on a string.
8. **Schema and compatibility.** One numbered migration (the number is assigned by the owner; **not applied by this ADR or a deploy**) rebuilds `upstream_cooldown` with `scope` widened to `tmdb, letterboxd, letterboxd:diary, letterboxd:watchlist, wikidata`, copies every row, recreates both triggers, and adds `resource_isolation` (`off`). Old code on the new schema keeps working (it reads only the three scopes it knows); new code on the old schema is the `off` / general-fallback path of decision 2.
9. **Compatible rollback (never shortens protection).** Old code ignores class rows and could request a blocked resource at once, so a code rollback is **not** the first step:
   1. set `resource_isolation = off` (owner operation); from then every new signal writes the general row;
   2. either wait until the latest class row `until_at` has passed (at most 3600 s, readable in `/admin/settings`), or run the single guarded **fold** statement that sets the general row to `MAX(general until_at, latest class until_at)` (an extension; the monotonic trigger permits it);
   3. only then roll the code back. The mode operator gets the `isolation off → on` and `on → off` transitions and the fold as exact-predecessor guarded statements like the existing four mode transitions; production use of each is a separate owner operation.
10. **Independent health.** Source health and the last genuine success stay per source (`LetterboxdSync.readModel`: `sources.ratings|watchlist`). A skip never advances a success, a stale Watchlist is the absence of a new genuine success, and the read model names the cooldown `reason`, its class and `until` for a skip.

**Not decided:** the migration number, any production apply, mode or switch change, any schedule or flag; Ratings/Diary parsing or retry policy; request order or volume; the real WAF area (still unknown); whether TMDB or Wikidata need classes.

## Alternatives considered

- **A. Keep the single scope and improve diagnostics** (truthful source-specific outcomes). Kept as part of AIR-951 regardless; it does not remove the cascade.
- **B. This ADR.** Chosen as direction by the owner.
- **C. Half-open probe: one extra Watchlist request during the Diary cooldown.** Rejected: more requests to a blocked domain.
- **D. Exceptions by caller or `set_by`.** Rejected: a scope is a domain, not a producer.
- **E. A parallel class-cooldown table or coordinator.** Rejected: duplicate authority and duplicate guards; the existing table and coordinator suffice.
- **F. Reorder Watchlist before Diary so the sibling is observed first.** Rejected: changes request order to work around the limit.
- **G. Classes with no conditions (every challenge is class-local).** Rejected: a single `cf-mitigated` or a local 200 does not prove a WAF area; the conservative default is the general guard.

## Consequences

- A challenge on Diary no longer stops the Watchlist scan when the conditions hold; a real shared limit, a 429, an unknown resource or a second blocked class still blocks everything.
- **R1 (owner decision).** While a class row is active, the sibling class sends its scheduled request into a possibly challenged domain. It is the baseline request, not an extra one, and any failure escalates to the general row at once; it still contacts the domain. If this is not acceptable, B stays inert and the general guard remains the only protection.
- **R2.** No evidence of independence exists from the Worker today; the first natural evidence is the next slots after activation. Activation conditions: schema applied, a dated `observe` report of would-be class writes and escalations, owner approval of R1, then the switch.
- Complexity: one closed class list, one URL classifier, one reader rule (class + general + two-class rule), one switch column, one table rebuild. No new table, mode value, scheduler, cap or delay.
- Cost: one extra indexed read of at most two rows per decision, only for the letterboxd scope and only when the mode is on.
- Compatibility: old code is safe on the new schema; rollback needs the ordered steps of decision 9.

## Recovery and migration boundary

Reversible by decision 9 without shortening any active protection. The migration is forward-only and idempotent-guarded like 0045 (refuses an unexpected schema version). This ADR authorizes none of: a migration number, an apply, a mode or switch change, a Scheduled Task, a probe or a data write. Each is a separate owner operation.

## Delivery sequence (after Accepted)

1. **Offline, dormant PR:** classifier and reader/writer rules behind `resource_isolation`, the migration file (owner-assigned number, not applied), operator transitions, telemetry, docs. Core CI and independent review.
2. **Apply** the migration (owner production operation; schema only, switch `off`, behaviour unchanged).
3. **Observe report:** a dated L0 report of class decisions, escalations and would-skips.
4. **Switch on** (owner operation) with the natural slots as dated L0 evidence; rollback per decision 9.

## Test plan

Real Diary / Watchlist / slot on one migrated D1 (extend `tests/letterboxd-sync-cooldown-cascade.mjs`): Diary challenge ⇒ class row, Watchlist request sent, outcome per the real result; actual 429 and `Retry-After` ⇒ general; unknown URL, redirect to another class or host ⇒ general; second class challenged ⇒ general; sibling failure ⇒ general; concurrent writers (both class rows) ⇒ read as general; expiry and monotonic writes; `off` / `observe` / `enforce`; switch `off` writes general and honors old class rows; new code on the old schema falls back to general; old code on the new schema; migration rebuild preserves rows and triggers; fold statement only extends; TMDB and Wikidata independent; Catalog `coordinator.fetch`, reverse verification, lid-recheck, rated candidates, removal rating all treat a class row as active for general URLs; read model, admin list, evidence report and operator script on class scope strings; no extra request and no changed order in any fixture.

## Documentation

`docs/reference/integrations/upstream-cooldown.md`, `docs/runbooks/letterboxd-sync.md`, `docs/architecture/observability-and-failures.md`, `docs/reference/data/d1-schema.md`, the migration registry, a one-line pointer in ADR 0211 decision 5 and ADR 0207 decision 7, and this registry entry.

## Evidence

- **Original decision:** direction only (see Approval source).
- **Implementation:** none yet.
- **Dated verification:** [characterization PR 1639](https://github.com/vladimino/iptv-watchlist/pull/1639) (offline); production evidence 15.12 as quoted on the card.
- **Uncertainty:** the real WAF area and the Worker's access to the Watchlist are unknown; one owner GET each is not independence.

## Follow-ups

[AIR-951](https://trello.com/c/8afyVxpR) stages 2–4; the migration number, apply and switch are separate owner operations.
