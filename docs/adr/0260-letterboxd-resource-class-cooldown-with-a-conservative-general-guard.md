# ADR 0260: One Letterboxd cooldown mechanism with a conservative general guard and resource-class cooldowns for a justified independent failure

**Status:** Proposed  
**Original decision date:** unknown (Proposed; the Product Owner chose direction B at the Concept Review, 2026-12-16)  
**Recorded at:** 2026-12-16  
**Approval source:** direction only, not an ADR decision: [Controller comment recording the owner's «утверждаю» for direction B](https://trello.com/c/8afyVxpR#comment-6b21e1aff1ceeb080ac3ac30). The ADR-specific owner decision is pending.  
**Related work:** [AIR-951](https://trello.com/c/8afyVxpR); [Concept Brief](https://trello.com/c/8afyVxpR#comment-6b21e0061c706fd8d1879626); offline characterization [PR 1639](https://github.com/vladimino/iptv-watchlist/pull/1639) (under independent review; not accepted evidence and not part of this branch)  
**Supersedes:** None. It narrowly amends [ADR 0211](0211-catalog-enrichment-producer.md) decision 5 and [ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md) decision 7 (one `letterboxd` scope); everything else in both stays.  
**Superseded by:** None

## Context

ADR 0211 decision 5 and ADR 0207 decision 7 give letterboxd.com and boxd.it **one** durable `letterboxd` cooldown shared by every consumer. A challenge on one resource therefore blocks every other consumer. Facts:

- Production, 15.12 16:31–16:46 Madrid: mode `enforce`, scope `letterboxd`, reason `challenge`, writer `letterboxd-diary`; the Watchlist slot reported `rate_limited` / `upstream_cooldown` without sending a request (Trello AIR-951).
- Offline characterization, [PR 1639](https://github.com/vladimino/iptv-watchlist/pull/1639) (pending review at the time of writing): a Diary page-1 challenge writes the shared row and the same slot's Watchlist phase sends nothing; a skip is not a Watchlist failure and differs from a real 429.
- Owner GETs from one local client (not the Worker): Diary page 1 → 403 challenge, Watchlist page 1 → 200. This is **not** evidence that the resources are independent for the Worker; `cf-mitigated` or one 200 never proves a WAF area.
- Schema (migration 0045): `upstream_cooldown(scope PRIMARY KEY CHECK scope IN ('tmdb','letterboxd','wikidata'), until_at, reason, retry_after_s, set_by, updated_at)` with a monotonic trigger and a no-delete trigger; `upstream_coordination(id=1, mode off|observe|enforce, revision, updated_at)`. Current code: `scopeOfUrl` maps a host to a scope; `guard`/`fetch` call `peek(scope)`; writers call `after(scope, {status, headers, html})` with whatever the caller has; `classifySignal` recognizes a 429 (duration from `Retry-After`, else 300 s), a challenge and a 403, and **not** a standalone `Retry-After`, a 5xx, a timeout or a 404.

The cascade makes an available resource wait for an unrelated blocked one. It may be removed only if the protection of the blocked resource and every real shared limit stay intact, no challenge is bypassed and the evidence for "independent" is real.

## Decision

**One coordinator, one table, one mode. A resource-class cooldown is possible only after an owner-attested, evidence-based activation; without it, and for anything unknown, the general `letterboxd` guard is the only guard.** (Direction B, approved by the owner as direction only.)

### 1. Terms

- **Scope** stays the three access scopes of `scopeOfUrl`; it is unchanged and every log, mode and caller keeps using it.
- **Cooldown key** is the row key: a scope or `scope:class`. The closed class list is `letterboxd:diary` (`/<user>/diary/…`) and `letterboxd:watchlist` (`/<user>/watchlist/…`). Every other Letterboxd URL (boxd.it, film, member film, list, search, anything unknown) is **general**.
- **Effective deadline** of a request = the maximum `until_at` over the rows that block it (decision 4).

### 2. Evidence prerequisite for any independent class (no evidence ⇒ inert)

A class row can exist only while `resource_isolation = 'on'`, and that value is set only by an owner operation that cites a **dated evidence report**. Absent, unreadable or not yet approved ⇒ `off` ⇒ today's behaviour. The report is passive and read-only (decision 9) and must show, from existing durable facts only:

- **E1 (divergence):** distinct slots in which the Diary was `blocked` with reason `challenge` **and** the Watchlist of the same slot reached a genuine `committed` / `no_change` outcome while no cooldown skip applied (the periods before coordination was enforced or while it was `off`). The number and window the owner accepts are recorded in the decision; the recommendation is at least three slots on at least two days.
- **E2 (no contrary evidence):** no slot in the same window where a Watchlist request was challenged, 429-limited or forbidden together with the Diary challenge, and no escalation (decision 5) since the switch was last reviewed.

What the report **cannot** establish: the provider's policy, the Worker's access to the Watchlist today, other classes, or the future. If E1 cannot be reached without sending a request into a restricted domain, **the switch stays off, B remains inert, and that blocker is the outcome**. A later sibling response can never justify an earlier isolation decision, so none is used for that. There is no automatic staleness timer (it would need a new durable timestamp and an arbitrary constant): an escalation or a repeated class challenge makes the owner re-review the report, and the owner turns the switch off if the evidence no longer holds.

### 3. Request-bound context (no caller-selected class)

`guard` and `fetch` already hold the request URL. They record, in a `WeakMap` keyed by the response `headers` object (the same identity `after` already uses to record a response once), `{requestUrl, finalUrl: response.url, redirected: response.redirected}`. `after(scope, response)` resolves that context from `response.headers`, so no caller changes and no caller names a class (Diary's `after('letterboxd', {status, headers, html})`, `getHTML` and the others keep working). The class is computed once, in `UpstreamCooldown`, and only when **the request URL and the final URL (after the real redirect behaviour) are the same listed class on a Letterboxd host**. A missing context (a plain object, a caller that bypassed the guard), a redirect to another class, host or `/cdn-cgi/` path, a body-only classification, or an unparseable URL ⇒ **general**. No signal is dropped: every recognized signal writes at least the general row as today. A direct `peek('letterboxd')` with no URL (pre-claim readers, status probes of the scope) is a **general** read.

### 4. Reading

In `enforce` with the switch on, a request is skipped while **any** row that blocks it is active: class request → the general row or its own class row; general request → the general row **or any class row**. One statement reads the keys that apply (`WHERE scope IN (…)`, primary-key lookups, at most three rows). The decision returns `{key, reason, until}` from **that read**, and a skip's cause and expiry come from it, never from a later row. TMDB and Wikidata are untouched.

### 5. Writing: signals, classification, escalation (atomic)

Signals are exactly today's `classifySignal`: a 429 (duration from its `Retry-After`, else the existing default), a Cloudflare challenge, a 403. A standalone `Retry-After`, a 5xx, a timeout, a 404 and a success are **not** signals and stay unchanged. Per signal:

- A **429**, a **403 without challenge**, a **challenge on a general URL or with no usable context** ⇒ the general row, as today.
- A **challenge on a listed class** ⇒ the class row `letterboxd:<class>`, **only if** the live fence of decision 7 holds and no general row is active. Otherwise the general row.
- A **signal of any kind on a sibling class while another class row is active** is an **escalation**: the general row is written with `until_at = MAX(existing general, this signal's deadline, every active class row)`.

The writes are one D1 **batch** (atomic): (1) the fenced class upsert (or the general upsert), (2) a conditional general upsert that, when **two or more distinct class rows are active**, sets `general.until_at = MAX(general, all active class rows)`. D1 serializes the batches, so after every batch the invariant holds: **while two or more class rows are active, the general row covers the longest of them** (a durable general guard, not a read-time rule). Concurrent first challenges on two classes end in that state; a late response only extends (the monotonic and no-delete triggers stay; an extension is the existing `MAX` upsert). A same-class repeated signal only extends its own class row. A failed or fenced-off class write falls back to the general write in the same batch; a protection is never swallowed.

### 6. Modes

Isolation applies **only in `enforce`**. `off` and `observe` ignore the switch: every write is the general row exactly as today and `observe` keeps its current meaning. No class write happens outside `enforce`.

### 7. The switch and its live write fence

One column `resource_isolation TEXT NOT NULL DEFAULT 'off' CHECK (resource_isolation IN ('off','on'))` on the existing `upstream_coordination` row (no new table or mode). The coordinator reads it **separately from the mode** (a second statement run only when the mode is `enforce`): an absent column or a failed read means `off` for isolation and **never changes the mode it already read** (an old schema therefore keeps `enforce`). The cached value only decides whether a coordinator *tries* a class write; the **write statement itself carries the live fence** inside the same batch: it inserts or extends a class row only `WHERE (SELECT mode FROM upstream_coordination WHERE id = 1) = 'enforce' AND (SELECT resource_isolation FROM upstream_coordination WHERE id = 1) = 'on'`, and writes the general row when the fence is false. A coordinator created before the switch moved can therefore not write a class row after `off` commits.

### 8. Schema, compatibility and the real adaptations

One numbered migration (number assigned by the owner; **not applied by this ADR or a deploy**) rebuilds `upstream_cooldown` with the key CHECK widened to `tmdb, letterboxd, letterboxd:diary, letterboxd:watchlist, wikidata`, copies every row, recreates both triggers, and adds `resource_isolation` (`off`). Old code on the new schema keeps working (it reads only the three scopes it knows; the new rows are inert for it, see decision 9). New code on the old schema: the isolation read fails ⇒ `off`, class writes fenced off ⇒ general.

Concrete adaptations (the previous "a string passes through" claim is withdrawn): `src/upstream-cooldown.js` (`readMode` split, `classOfUrl`, the headers-keyed context, `peek`/`after` rules, the batch), `scripts/upstream-cooldown-mode-production.mjs` (`decide` validates rows against the cooldown keys, not only `SCOPES`; adds the exact-predecessor `isolation off → on` (requires the evidence report reference), `on → off` and the fold, as separate owner operations), `src/admin/settings.js` (cooldown list shows key = scope + class), `LetterboxdSync.readModel` (the reason stays `upstream_cooldown`/`http_429`; a skip adds the key and `until` from the decision), `getHTML` and the Watchlist/Diary skip errors (carry `{key, reason, until}` from the decision), telemetry (`upstream_cooldown` and `upstream_request` lines keep `scope`, add `class`; `upstream_traffic` keeps `scope === 'letterboxd'` and adds `class`), `scripts/upstream-cooldown-evidence-report.mjs` (an optional class column), and the tests below.

### 9. The evidence report (passive, no extra request, no mode change)

A read-only script (L0) over **existing durable facts**: `letterboxd_slot` outcomes and reasons per slot, the `upstream_cooldown` rows and their writers, and the Worker logs already exported. It computes, per slot, the **hypothetical** class decision under the decision-5 rules and labels it `hypothetical`; **actual** decisions are the rows and outcomes that really happened; **unknown** (no slot data, truncated export, general URL) is its own bucket and never zero. It creates no durable shadow authority, sends nothing and changes no mode. The earlier idea of a report produced by running `observe` is withdrawn: `observe` does not enforce the current general guard and is not an authorized validation path.

### 10. Compatible rollback (never shortens protection)

1. `isolation on → off` (exact-predecessor owner operation). From its commit the live fence of decision 7 makes **every** later write general: **no new or extended class row can appear**, so every class `until_at` is now fixed.
2. Read back: the switch is `off` at the expected revision, and the maximum class `until_at`.
3. Either wait until that fixed maximum has passed (an exact instant, not a guess), or run the single guarded **fold** (`general.until_at = MAX(general, max class until_at)` and only `WHERE resource_isolation = 'off'` at the expected revision); read back that the general row covers it.
4. Only then roll the code back. Existing rows, reasons and writers are kept; nothing is deleted or shortened.

### 11. Independent health

Source health and the last genuine success stay per source. A skip never advances a success; a stale Watchlist is the absence of a new genuine success. The product benefit is **limited to the named independent classes**: Catalog, identity checks, removal lookups and every other **general** URL remain blocked by any class row.

**Not decided:** the migration number, any production apply, mode or switch change, schedule or flag; Ratings/Diary parsing or retry policy; request order or volume; the real WAF area; classes for TMDB or Wikidata.

## Risk disposition for the owner (R1, R2)

- **R1.** With isolation on and a class row active, the sibling class **sends requests that today's `enforce` would skip**. Against the current `enforce` that is **additional fetches into a possibly restricted domain**; against the original pre-coordination behaviour it is not an increase. Each such request still ends in the general guard on any signal (decision 5). This is a behaviour change that needs the owner's explicit disposition, together with the evidence of decision 2; it is not a technical default.
- **R2.** No Worker-side evidence of independence exists today. Activation conditions, all required: the migration applied (owner operation), the evidence report reviewed with E1/E2 met, the owner's explicit R1 disposition, then the switch operation. If E1 cannot be met, the outcome is the documented blocker above.

## Alternatives considered

- **A. Keep the single scope and improve diagnostics.** Kept as part of AIR-951 regardless; it does not remove the cascade.
- **B. This ADR.** Approved as direction.
- **C. A half-open extra probe during the cooldown.** Rejected: more requests to a blocked domain.
- **D. Exceptions by caller or `set_by`.** Rejected: a scope is a domain, not a producer.
- **E. A parallel class table or coordinator.** Rejected: duplicate authority and guards.
- **F. Reordering Watchlist before Diary.** Rejected: changes request order to work around the limit.
- **G. Classes with no evidence prerequisite.** Rejected: a challenge or one 200 does not prove a WAF area.
- **H. A report produced by `observe`.** Rejected: `observe` stops enforcing the current guard.

## Consequences

- The cascade between the two named classes can end **only** after the owner attests the evidence; every other consumer is unaffected by the benefit and still blocked by a class row.
- Complexity: one closed class list and classifier, one headers-keyed context, one read statement of at most three primary-key rows, a two-statement write batch instead of one on a class or escalation write, a second small statement per coordinator in `enforce` for the switch, one column, one table rebuild. Quantified against today: reads 1 row → ≤3 rows per Letterboxd decision; one extra statement per coordinator; writes 1 → 2 statements. No new table, mode value, scheduler, cap or delay.
- Compatibility: old code is safe on the new schema; rollback needs the ordered steps of decision 10.

## Recovery and migration boundary

Reversible by decision 10 without shortening any active protection; the migration is forward-only and refuses an unexpected schema version like 0045. This ADR authorizes none of: a migration number, an apply, a mode or switch change, a Scheduled Task, a probe or a data write; each is a separate owner operation.

## Delivery sequence (after Accepted)

1. Offline, dormant PR: classifier, headers-keyed context, batch and fence, split mode read, the operator, admin, read-model, telemetry and report adaptations, the migration file (not applied), docs. Core CI and independent review.
2. Migration apply (owner operation; schema only, switch `off`).
3. Evidence report (L0, read-only) and the owner's R1 disposition.
4. Switch `on` (owner operation citing the report); dated natural-slot L0 evidence afterwards; rollback per decision 10.

## Test plan

Real Diary / Watchlist / slot on one migrated D1 with the exact clock of the slot: a class row only with the switch on, `enforce` and context; a challenge with no context, via redirect to another class or host, a 429, a 403, a general URL ⇒ general; `Retry-After` alone, 5xx, timeout, 404 ⇒ not a signal; a sibling signal ⇒ escalation with the general deadline at least the longest class row; **concurrent** first challenges on both classes (two coordinators, one batch each) ⇒ the general row covers the longest class row; a late response only extends; the **cached** switch (coordinator created before `off`) cannot write a class row after `off`; the fold only extends and is refused when the switch is not off at the expected revision; the exact wait after `off` equals the fixed class maximum; old code on the new schema and new code on the old schema (the mode `enforce` is kept); `off`/`observe` unchanged; the batch is atomic; TMDB and Wikidata independent; every real caller (Diary, Watchlist, Catalog `coordinator.fetch`, reverse verification, lid-recheck, rated candidates, removal rating, pre-claim readers) for read and write; the real redirect; no lost signal; the skip's `{key, reason, until}` from the decision; the operator rejects and accepts the right keys; admin list, read model, evidence report, traffic and request telemetry with the class; the report's hypothetical / actual / unknown separation; no extra request and no changed order in any fixture.

## Documentation

`docs/reference/integrations/upstream-cooldown.md`, `docs/runbooks/letterboxd-sync.md`, `docs/architecture/observability-and-failures.md`, `docs/reference/data/d1-schema.md`, the migration registry, a one-line pointer in ADR 0211 decision 5 and ADR 0207 decision 7, and this registry entry; all with the implementation PR.

## Evidence

- **Original decision:** direction only (see Approval source).
- **Implementation:** none yet.
- **Dated verification:** none for the design; the characterization is [PR 1639](https://github.com/vladimino/iptv-watchlist/pull/1639), pending independent review; production evidence 15.12 as quoted on the card.
- **Uncertainty:** the real WAF area, the Worker's current access to the Watchlist, and whether E1 can be reached at all.

## Follow-ups

[AIR-951](https://trello.com/c/8afyVxpR) stages 2–4; the migration number, apply, report review and switch are separate owner operations.
