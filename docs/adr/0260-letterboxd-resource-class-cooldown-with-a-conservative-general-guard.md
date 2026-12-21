# ADR 0260: One Letterboxd cooldown mechanism with a conservative general guard and resource-class cooldowns for a justified independent failure

**Status:** Accepted  
**Original decision date:** 2026-12-16 (option B, directional Diary-only isolation; Concept Review direction of the same day, then the ADR-specific decision)  
**Recorded at:** 2026-12-16  
**Approval source:** [Product Owner decision recorded by the Delivery Controller, 2026-12-16: option B Accepted («принимаю»)](https://github.com/vladimino/iptv-watchlist/pull/1640#issuecomment-7763814996)  
**Amendment:** 2026-12-19, owner-approved bounded trial (E1/E2 no longer a mandatory pre-activation gate; see "Amendment 2026-12-19"). The original approval above is unchanged.  
**Amendment approval source:** [Product Owner decision, 2026-12-19: option B approved («конечно B»), recorded by the Delivery Controller](https://trello.com/c/8afyVxpR#comment-6b26ca6373bb2cfa28057e0d)  
**Amendment:** 2026-12-20, Watchlist admission reads of `boxd.it` and the film page are Watchlist reads, not general, while only the Diary cooldown is active (see "Amendment 2026-12-20"). Status remains **Accepted**. The original 2026-12-16 approval and the 2026-12-19 amendment are unchanged.  
**Amendment approval source:** Product Owner decision of 2026-12-20, 08:17 Madrid: the owner's choice in this Project chat. Durable card record: [AIR-954 comment, 20.12.2026 08:17 Madrid](https://trello.com/c/SiHxLAFZ#comment-6b27812192378a77f2431b31).  
**Related work:** [AIR-951](https://trello.com/c/8afyVxpR); [Concept Brief](https://trello.com/c/8afyVxpR#comment-6b21e0061c706fd8d1879626); offline characterization [PR 1639](https://github.com/vladimino/iptv-watchlist/pull/1639) (independently reviewed and merged; offline fixtures only); [AIR-954](https://trello.com/c/SiHxLAFZ) (Watchlist admission Diary-cooldown defect)  
**Supersedes:** None. It narrowly amends [ADR 0211](0211-catalog-enrichment-producer.md) decision 5 and [ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md) decision 7 (one `letterboxd` scope); everything else in both stays.  
**Superseded by:** None

## Context

ADR 0211 decision 5 and ADR 0207 decision 7 give letterboxd.com and boxd.it **one** durable `letterboxd` cooldown shared by every consumer. A challenge on one resource therefore blocks every other consumer. Facts:

- Production, 15.12 16:31–16:46 Madrid: mode `enforce`, scope `letterboxd`, reason `challenge`, writer `letterboxd-diary`; the Watchlist slot reported `rate_limited` / `upstream_cooldown` without sending a request (Trello AIR-951).
- Offline characterization, [PR 1639](https://github.com/vladimino/iptv-watchlist/pull/1639) (merged; fixtures in `tests/letterboxd-sync-cooldown-cascade.mjs` and `tests/upstream-cooldown-cascade.mjs`; they show no real upstream availability and no WAF scope): a Diary page-1 challenge writes the shared row and the same slot's Watchlist phase sends nothing; a skip is not a Watchlist failure and differs from a real 429.
- Owner GETs from one local client (not the Worker): Diary page 1 → 403 challenge, Watchlist page 1 → 200. This is **not** evidence that the resources are independent for the Worker; `cf-mitigated` or one 200 never proves a WAF area.
- Schema (migration 0045): `upstream_cooldown(scope PRIMARY KEY CHECK scope IN ('tmdb','letterboxd','wikidata'), until_at, reason, retry_after_s, set_by, updated_at)` with a monotonic trigger and a no-delete trigger; `upstream_coordination(id=1, mode off|observe|enforce, revision, updated_at)`. Current code: `scopeOfUrl` maps a host to a scope; `guard`/`fetch` call `peek(scope)`; writers call `after(scope, {status, headers, html})` with whatever the caller has; `classifySignal` recognizes a 429 (duration from `Retry-After`, else 300 s), a challenge and a 403, and **not** a standalone `Retry-After`, a 5xx, a timeout or a 404.

The cascade makes an available resource wait for an unrelated blocked one. It may be removed only if the protection of the blocked resource and every real shared limit stay intact, no challenge is bypassed and the evidence for "independent" is real.

## Decision

**Accepted as a dormant design.** The decision authorizes dormant implementation, tests, documentation and ordinary reviewed delivery; it does **not** authorize a migration number, a migration apply, switch activation, a mode change, an extra upstream probe or any other production operation, and if evidence is insufficient the general guard stays in effect. It includes the directional Diary-only isolation contract, the automatic durable revocation on contrary evidence, and R1 only under the evidence and activation conditions of decisions 2 and 7.

**One coordinator, one table, one mode. A resource-class cooldown is possible only after an owner-attested, evidence-based activation; without it, and for anything unknown, the general `letterboxd` guard is the only guard.** (Direction B, approved by the owner as direction only.)

### 1. Terms

- **Scope** stays the three access scopes of `scopeOfUrl`; it is unchanged and every log, mode and caller keeps using it.
- **Cooldown key** is the row key: a scope or `scope:class`. The closed class list is `letterboxd:diary` (`/<user>/diary/…`) and `letterboxd:watchlist` (`/<user>/watchlist/…`). Every other Letterboxd URL (boxd.it, film, member film, list, search, anything unknown) is **general**. *Amended 2026-12-20: Watchlist admission reads of `boxd.it` and the film page are Watchlist reads, not general, while only the Diary cooldown is active; see the Amendment. `classOfUrl` and writes stay as written here.*
- **Writable class.** Initially only `letterboxd:diary` can be **written**: a challenge on a Watchlist URL stays general. `letterboxd:watchlist` is a **read** class (its requests are not blocked by a Diary row) and stays non-writable until its own evidence and a separate owner decision. This is the direction for which evidence can exist (decision 2).
- **Effective deadline** of a request = the maximum `until_at` over the rows that block it (decision 4).

### 2. Evidence prerequisite and its direction (no evidence ⇒ inert)

A class row can be written only while `resource_isolation = 'on'`, and that value is set only by an owner operation that cites a **dated evidence report**. Absent, unreadable or not approved ⇒ `off` ⇒ today's behaviour. The report is passive and read-only (decision 9) and is **directional**: it supports only "a Diary challenge while the Watchlist of the same slot is genuine". The single switch therefore authorizes only the Diary-class write; a Watchlist challenge needs its own evidence and decision and stays general.

- **E1 (divergence, directional):** distinct slots with the Diary `blocked` / `challenge` and the Watchlist of the same slot genuinely `committed` / `no_change` with no cooldown skip (periods before coordination was enforced or while it was `off`).
- **E2 (no contrary evidence, with coverage):** the report lists, per slot of its window, `observed`, `contrary` (a Watchlist challenge, 429 or 403 together with a Diary challenge) or **`unknown`** (no stored outcome, a truncated export, a skipped phase). **Unknown is never absence of contrary evidence.** E2 holds only when the window's coverage is complete and no slot is `contrary`; otherwise the report says `insufficient` and the switch stays off.

The number of slots and the window are **not** fixed here: a threshold is the owner's acceptance in the activation decision (three slots on two days was only an illustration) and is **not** a prerequisite for delivering the offline implementation. Historical divergence is **not** current provider policy, and the report says so. The honest risk: whether enough pre-enforcement slots exist is unknown until the report is run; the feasible acceptance evidence is E1/E2 over stored history; **if it cannot be reached without sending a request into a restricted domain, B stays inert and that external blocker is the outcome.**

**Contrary evidence revokes the authorization durably.** An escalation (decision 5) writes the general row **and, in the same batch, sets `resource_isolation = 'off'` with `revision + 1`** on the existing coordination row (`WHERE resource_isolation = 'on'`; it only ever raises protection). The class assumption is therefore not restored when the general row expires: only a new owner operation (exact predecessor revision, citing a refreshed report) can set it `on` again. This is the single narrow case where the coordinator writes the coordination row, and the owner confirms it when accepting this ADR. There is no staleness timer.

*Amended 2026-12-19: the "evidence report" prerequisite of this decision is replaced for the owner-approved bounded trial by the Amendment below; E1/E2 remain defined here as the passive report's vocabulary and are not deleted.*

### 3. Request-bound context (no caller-selected class)

`guard` and `fetch` already hold the request URL. They record, in a `WeakMap` keyed by the response `headers` object (the same identity `after` already uses to record a response once), `{requestUrl, finalUrl: response.url, redirected: response.redirected}`. `after(scope, response)` resolves that context from `response.headers`, so no caller changes and no caller names a class (Diary's `after('letterboxd', {status, headers, html})`, `getHTML` and the others keep working). The class is computed once, in `UpstreamCooldown`, and only when **the request URL and the final URL (after the real redirect behaviour) are the same listed class on a Letterboxd host**. A missing context (a plain object, a caller that bypassed the guard), a redirect to another class, host or `/cdn-cgi/` path, a body-only classification, or an unparseable URL ⇒ **general**. No signal is dropped: every recognized signal writes at least the general row as today. A direct `peek('letterboxd')` with no URL (pre-claim readers, status probes of the scope) is a **general** read.

### 4. Reading (independent of the switch)

In `enforce`, a request is skipped while **any** row that blocks it is active, **whatever the switch says**: a class request (Diary or Watchlist page) → the general row or its own class row; a general request → the general row **or any class row**. The switch gates only **new class writes** (decision 7); it never lowers the protection of an existing class row, so `on → off`, the rollback wait and the fold keep enforcing every active row. One statement reads the keys that apply (`WHERE scope IN (…)`, primary-key lookups, at most three rows) and the decision returns `{key, reason, until}` from **that read**; a skip's cause and expiry come from it, never from a later row. Moving the **mode** out of `enforce` is the existing owner operation and, as today, stops all enforcement; a rollback receipt (decision 10) is valid only while the mode stays `enforce`. TMDB and Wikidata are untouched.

*Amended 2026-12-20: a Watchlist admission read of `boxd.it` or the film page is a Watchlist-class request, so a Diary-only class row does not skip it; a general `letterboxd` row still does. See the Amendment.*

### 5. Writing: signals, classification, escalation (atomic)

Signals are today's `classifySignal` result: a 429 (duration from its `Retry-After`, else the existing default), a Cloudflare challenge, a 403. A standalone `Retry-After`, a 5xx, a timeout, a 404 and a success are **not** signals and stay unchanged. Because `classifySignal` gives a challenge priority, the class decision looks at the **raw response first**:

- **General, always (global protection):** a 429 (including a 429 that also carries a challenge header), a 403 or 429 carrying a valid `Retry-After` (including a 403 challenge with `Retry-After`), a 403 without challenge, a challenge on a general or Watchlist URL, or a challenge with no usable context. The row and its duration are exactly what `classifySignal` writes today.
- **Class write:** a plain challenge (no 429, no `Retry-After`) on a `letterboxd:diary` URL, **only if** the live fence of decision 7 holds and no general row is active. Otherwise the general row.
- **Same-class signal while a general row is active** (a late or in-flight reply): a general write (an extension); no class row is created or lengthened.
- **Escalation:** any signal on a request other than the Diary class (the Watchlist, a general URL) while a Diary class row is active. Even when only one class row exists it is written **directly to the general row** with `until_at = MAX(existing general, this signal's deadline, every active class row)` and it revokes the switch (decision 2).

The writes are one D1 **batch** (atomic): (1) the fenced class upsert, **or** the general upsert; (2) the conditional general fold `until_at = MAX(general, all active class rows)` when applicable; (3) the switch revocation on an escalation. D1 serializes batches, so after every batch the invariant holds: **while an escalation has happened the general row covers the longest active class row**, a durable general guard, not a read-time rule. Same-class repeated signals only extend their own row; late responses only extend; the monotonic and no-delete triggers stay.

**Failure semantics.** A **fenced no-op** (the live mode/switch condition is false) is not a failure: the same transaction runs the conditional **general** write. An actual **D1/SQL error** fails the whole batch atomically and nothing can succeed inside it: it is the existing `write_failed` receipt plus the caller's own local backoff (ADR 0211 fail-safe), and the coordinator attempts one separate general-only statement; if that fails too, it is the same receipt. A guaranteed write under a D1 outage is **not** promised, as today.

### 6. Modes

Isolation applies **only in `enforce`**. `off` and `observe` ignore the switch and keep their current contract: `off` reads and writes nothing but the mode row; `observe` writes the general row exactly as today and skips nothing. No class write happens outside `enforce`.

### 7. The switch and its live write fence

One column `resource_isolation TEXT NOT NULL DEFAULT 'off' CHECK (resource_isolation IN ('off','on'))` on the existing `upstream_coordination` row (no new table or mode). The coordinator reads it **separately from the mode** (a second statement, run only when the mode is `enforce`): an absent column or a failed read means `off` for isolation and **never changes the mode it already read** (an old schema keeps `enforce`). The cached value only decides whether a coordinator *tries* a class write; the **write statement carries the live fence**: it inserts or extends a class row only `WHERE (SELECT mode FROM upstream_coordination WHERE id = 1) = 'enforce' AND (SELECT resource_isolation FROM upstream_coordination WHERE id = 1) = 'on'`, otherwise (fenced no-op) it runs the general write in the same transaction. A coordinator created before the switch moved therefore cannot write a class row after `off` commits, and a coordinator that reads `off` while the owner re-enables cannot be made to write a class row it did not intend: it simply writes general.

### 8. Schema, compatibility and the real adaptations

One numbered migration (number assigned by the owner; **not applied by this ADR or a deploy**) rebuilds `upstream_cooldown` with the key CHECK widened to `tmdb, letterboxd, letterboxd:diary, letterboxd:watchlist, wikidata`, copies every row, recreates both triggers, and adds `resource_isolation` (`off`). Old code on the new schema keeps working (it reads only the three scopes it knows; the new rows are inert for it, see decision 9). New code on the old schema: the isolation read fails ⇒ `off`, class writes fenced off ⇒ general.

Concrete adaptations (the previous "a string passes through" claim is withdrawn): `src/upstream-cooldown.js` (`readMode` split, `classOfUrl`, the headers-keyed context, `peek`/`after` rules, the batch), `scripts/upstream-cooldown-mode-production.mjs` (`decide` validates rows against the cooldown keys, not only `SCOPES`; adds the exact-predecessor `isolation off → on` (requires the evidence report reference), `on → off` and the fold, as separate owner operations), `src/admin/settings.js` (cooldown list shows key = scope + class), `LetterboxdSync.readModel` (the reason stays `upstream_cooldown`/`http_429`; a skip adds the key and `until` from the decision), `getHTML` and the Watchlist/Diary skip errors (carry `{key, reason, until}` from the decision), telemetry (`upstream_cooldown` and `upstream_request` lines keep `scope` and add a **`resourceClass`** field; `upstream_traffic` keeps `scope === 'letterboxd'` and its existing HTTP-answer `class` field, and adds `resourceClass` beside it, so the two are never confused), `scripts/upstream-cooldown-evidence-report.mjs` (an optional `resourceClass` column), and the tests below.

### 9. The evidence report (passive, no extra request, no mode change)

A read-only script (L0) over **existing durable facts**: `letterboxd_slot` outcomes and reasons per slot, the `upstream_cooldown` rows and their writers, and the Worker logs already exported. It computes, per slot, the **hypothetical** class decision under the decision-5 rules and labels it `hypothetical`; **actual** decisions are the rows and outcomes that really happened; **unknown** (no slot data, truncated export, general URL) is its own bucket and never zero. It creates no durable shadow authority, sends nothing and changes no mode. The earlier idea of a report produced by running `observe` is withdrawn: `observe` does not enforce the current general guard and is not an authorized validation path.

### 10. Compatible rollback (never shortens protection)

1. `isolation on → off` (exact-predecessor owner operation) or an automatic revocation (decision 2). From its commit the live fence makes **every** later write general: **no new or extended class row can appear**, so every class `until_at` is fixed, and reads keep **enforcing every active class row** (decision 4) with the maximum and its provenance (key, reason, writer) preserved.
2. **Receipt:** read back the switch `off`, the coordination `revision`, and the maximum class `until_at`.
3. Either wait until that fixed maximum has passed (an exact instant), or run the single guarded **fold** (`general.until_at = MAX(general, max class until_at)`, only `WHERE resource_isolation = 'off' AND revision = <receipt revision>`); read back that the general row covers it.
4. Roll the code back only if the revision still equals the receipt revision. A **re-enable** (`off → on`, exact-predecessor revision) or a mode change moves the revision and **invalidates the receipt**: steps 2–3 are repeated. A stale coordinator cannot invalidate a receipt because its writes are fenced, and a concurrent re-enable is visible as the moved revision. Existing rows, reasons and writers are kept; nothing is deleted or shortened. Leaving `enforce` for another mode is the existing owner operation and ends enforcement for all scopes, so a receipt does not cover it.

### 11. Independent health

Source health and the last genuine success stay per source. A skip never advances a success; a stale Watchlist is the absence of a new genuine success. The product benefit is **limited to the named independent classes**: Catalog, identity checks, removal lookups and every other **general** URL remain blocked by any class row.

*Amended 2026-12-20: Watchlist admission reads of `boxd.it` and the film page are Watchlist reads. Other identity checks and Catalog film-page reads stay general and remain blocked by any class row. See the Amendment.*

**Not decided:** the migration number, any production apply, mode or switch change, schedule or flag; Ratings/Diary parsing or retry policy; request order or volume; the real WAF area; classes for TMDB or Wikidata.

## Amendment 2026-12-19: owner-approved bounded trial replaces the E1/E2 pre-activation gate

**Approval source:** [Product Owner decision of 2026-12-19, option B, recorded by the Delivery Controller on AIR-951](https://trello.com/c/8afyVxpR#comment-6b26ca6373bb2cfa28057e0d) (quote: «конечно B. я вообще не понял, почему мы до сих не отвязали их друг от друга, хотя это решение давно было принято уже»). The original 2026-12-16 approval of option B (directional Diary-only isolation) is kept and not reconsidered.

**Why.** The E1 prerequisite of decision 2 is unreachable passively: the pre-enforcement history has no confirmed Diary challenge with a genuine Watchlist (the [18 Dec report](../evidence/letterboxd/air-951-resource-class-passive-report-2026-12-18.md) stays `insufficient`, E1 = 0, and under `enforce` the general guard itself prevents the divergence from occurring). The owner chose not to wait for evidence that the current guard makes impossible to collect.

**What changes.**

- E1/E2 are **no longer a mandatory precondition** of the first `--switch --isolation on` for this owner-approved bounded trial. No new threshold and no further research is introduced; the historical reports stay as they are (`insufficient`) and are not rewritten.
- The basis for the switch-on is the **owner's live sample, not a Worker proof**: [the dated owner probe of 18 Dec 2026](../evidence/letterboxd/air-951-resource-class-owner-curl-2026-12-18.md) (Diary 403 `cf-mitigated: challenge`, Watchlist 200, 44 s apart, one client at one moment) together with this amendment as the owner decision. The operator's `--evidence-report` reference cites that note and this ADR; it is a dated reference, not a verdict. This is **not** a claim that `supports` holds and not Worker evidence of independence (R2 stands as a statement of what is unknown).
- The **first natural slot after the switch is the verification**: a read-only acceptance of the per-source outcomes (a genuine Watchlist `committed` / `no_change` with its receipt and `lastSuccessAt`; Diary stays `blocked` while it is blocked; the `letterboxd` and `letterboxd:diary` rows and the switch and revision read back).
- The owner's R1 disposition is given for this trial: additional scheduled Watchlist requests that today's `enforce` would skip are accepted.

**What does not change.** The classifier, fences, schema, schedules, modes and the operator's guards are unchanged. The general guard stays the only guard for everything but a plain Diary challenge. The trial never authorizes a bypass of a challenge on the Diary or of a known general restriction, any forced or extra probe, a forced sync, a retry, a change of egress, or a change of mode, flag, Task or Access. **Any evidence of a general restriction (a raw 429, a `Retry-After`, a Watchlist challenge or 403, or access denied) means the switch is not turned on, and after it was turned on the existing conservative escalation and automatic durable revocation apply unchanged; there is no re-enable after a revocation without a new owner operation.** An undetermined outcome is never reported as success: it is reported at once and the switch is set `off` by agreement with the owner, and the trial is not continued as successful.

**Not authorized by this amendment.** It is not the production switch-on: the operation needs its own explicit owner GO on the concrete command, exact predecessor revision and operator SHA-256. Ratings (Diary) recovery is decided separately through permitted access or an official export; the Watchlist is not held hostage to the Diary.

## Amendment 2026-12-20: Watchlist admission film-page reads are Watchlist reads

**Approval source:** Product Owner decision of 2026-12-20, 08:17 Madrid: the owner's choice in this Project chat. Selected option: allow Watchlist admission to read the film page while only the Diary cooldown is active. Diary reads stay blocked by `letterboxd:diary`. A general `letterboxd` cooldown still blocks the follow. If the film page itself challenges, existing escalation to the general row stays. Durable card record: [AIR-954 comment, 20.12.2026 08:17 Madrid](https://trello.com/c/SiHxLAFZ#comment-6b27812192378a77f2431b31). Status remains **Accepted**. The original 2026-12-16 approval of option B and the 2026-12-19 bounded-trial amendment are kept and not reconsidered.

**Why.** After resource isolation was on, a Diary challenge wrote `letterboxd:diary`. Watchlist listing succeeded as `letterboxd:watchlist`. Watchlist admission then followed `https://boxd.it/<lid>` and the film page. Decisions 1, 4 and 11 classified those URLs as general reads, so any class row skipped them. That skip was transport `upstream_cooldown` and stopped the admission pass. The owner chose to treat those admission follows as Watchlist work.

**What changes.**

- Watchlist admission reads of `boxd.it` and the film page are **Watchlist reads** (`letterboxd:watchlist`), not general, while only the Diary cooldown is active. A Diary-only class row does not skip that follow.
- This is a narrow owner-approved exception to decisions 1, 4 and 11 for those admission reads only. It is not a general caller-selected class and does not reopen Alternative D for other producers.
- `classOfUrl` is unchanged: `boxd.it` and film pages remain general for classification and for writes.
- Diary reads stay blocked by `letterboxd:diary`. Other identity checks, Catalog film-page reads, removal lookups and every other general URL stay general and remain blocked by any class row.
- A general `letterboxd` cooldown still blocks the Watchlist admission follow.
- Writes stay URL-bound (decision 3). A challenge on that film page still writes the general row. If that challenge happens while a Diary class row is active, the existing escalation of decision 5 writes the general row, folds the class deadline and revokes the switch.

**What does not change.** The classifier, fences, schema, class-write rules, Diary isolation, general guard, modes, operator, schedules and Access. Lid-only admission, ADR 0262 TV admission, and the owner's Watchlist are out of scope. This amendment authorizes no production write, forced sync, flag change, switch operation or S8c activation.

## Risk disposition for the owner (R1, R2)

- **R1.** With isolation on and a class row active, the sibling class **sends requests that today's `enforce` would skip**. Against the current `enforce` that is **additional fetches into a possibly restricted domain**; these are scheduled Watchlist requests that the current self-imposed guard would skip, never a bypass of a known general restriction; "no extra scheduled work" is **not** "zero additional actual fetches against current `enforce`". Each such request still ends in the general guard on any signal (decision 5). This is a behaviour change that needs the owner's explicit disposition, together with the evidence of decision 2; it is not a technical default.
- **R2.** No Worker-side evidence of independence exists today, and history is not current provider policy. Activation conditions, all required: the migration applied (owner operation), the directional evidence report reviewed with E1/E2 accepted at a threshold the owner sets, the owner's explicit R1 disposition (no bypass of a known general restriction, no forced upstream probe), then the switch operation. Delivery of the offline implementation does not depend on any of them or on production recovery. If E1 cannot be met, the outcome was the documented external blocker; *amended 2026-12-19: the owner's decision B replaces that gate, see the Amendment.*

## Alternatives considered

- **A. Keep the single scope and improve diagnostics.** Kept as part of AIR-951 regardless; it does not remove the cascade.
- **B. This ADR.** Approved as direction and then accepted (see the Approval source).
- **C. A half-open extra probe during the cooldown.** Rejected: more requests to a blocked domain.
- **D. Exceptions by caller or `set_by`.** Rejected: a scope is a domain, not a producer.
- **E. A parallel class table or coordinator.** Rejected: duplicate authority and guards.
- **F. Reordering Watchlist before Diary.** Rejected: changes request order to work around the limit.
- **G. Classes with no evidence prerequisite.** Rejected: a challenge or one 200 does not prove a WAF area.
- **H. A report produced by `observe`.** Rejected: `observe` stops enforcing the current guard.

## Consequences

- The cascade between the two named classes can end **only** after the owner attests the evidence; every other consumer is unaffected by the benefit and still blocked by a class row.
- Complexity: one closed class list and classifier, one headers-keyed context, one read statement of at most three primary-key rows, a write batch of up to three statements on a class or escalation write (the class or general upsert, the conditional fold, the switch revocation) instead of one, a second small statement per coordinator in `enforce` for the switch, one column, one table rebuild. Quantified against today: reads 1 row → ≤3 rows per Letterboxd decision; one extra statement per coordinator; writes 1 → up to 3 statements on an escalation (2 on a plain class write, 1 on every other write). No new table, mode value, scheduler, cap or delay.
- Compatibility: old code is safe on the new schema; rollback needs the ordered steps of decision 10.

## Recovery and migration boundary

Reversible by decision 10 without shortening any active protection; the migration is forward-only and refuses an unexpected schema version like 0045. This ADR authorizes none of: a migration number, an apply, a mode or switch change, a Scheduled Task, a probe or a data write; each is a separate owner operation.

## Delivery sequence (after Accepted)

1. Offline, dormant PR: classifier, headers-keyed context, batch and fence, split mode read, the operator, admin, read-model, telemetry and report adaptations, the migration file (not applied), docs. Core CI and independent review.
2. Migration apply (owner operation; schema only, switch `off`).
3. Evidence report (L0, read-only) and the owner's R1 disposition (amended 2026-12-19: the owner's decision B and the dated owner probe replace the E1/E2 gate for the bounded trial).
4. Switch `on` (owner operation citing the dated reference and the amended ADR); dated natural-slot L0 evidence afterwards; rollback per decision 10.

## Test plan

Real Diary / Watchlist / slot on one migrated D1 with the exact clock of the slot: a class row only for a plain challenge on a Diary URL with the switch on, `enforce`, context and no general row; a Watchlist challenge ⇒ general; a **429 with a challenge header**, a **403 challenge with `Retry-After`**, a 429, a 403, a general URL, a missing context, a redirect to another class, host or `/cdn-cgi/` ⇒ general; a standalone `Retry-After`, a 5xx, a timeout, a 404 ⇒ not a signal; a late same-class reply while a general row is active ⇒ general extension, no class row; a sibling signal with **only one** class row ⇒ written to general with the fold of all active deadlines **and** the switch revoked in the same batch; an escalation followed by general expiry does **not** restore class writes (switch off until an owner re-enable); the **cached** switch (coordinator created before `off`) cannot write a class row; **enforcement of existing class rows while the switch is off, during the wait and after the fold**, and late replies then; the fold only extends and is refused when the switch is not off at the receipt revision; a re-enable or mode change invalidates the receipt; the exact wait equals the fixed class maximum; a fenced no-op writes general in the same transaction, an injected D1 error is the `write_failed` receipt with the single general-only attempt (no promised write); the batch is atomic; old code on the new schema and new code on the old schema (mode kept); `off`/`observe` unchanged; TMDB and Wikidata independent; every real caller (Diary, Watchlist, Catalog `coordinator.fetch`, reverse verification, lid-recheck, rated candidates, removal rating, pre-claim readers) for read and write; the real redirect; no lost signal; the skip's `{key, reason, until}` from the decision; the operator accepts and rejects the right keys; admin list, read model, evidence report, traffic and request telemetry with the class; the report's `observed` / `contrary` / `unknown` and hypothetical / actual separation, with unknown never counted as absence of contrary evidence; no extra request and no changed order in any fixture.

## Documentation

`docs/reference/integrations/upstream-cooldown.md`, `docs/runbooks/letterboxd-sync.md`, `docs/architecture/observability-and-failures.md`, `docs/reference/data/d1-schema.md`, the migration registry, a one-line pointer in ADR 0211 decision 5 and ADR 0207 decision 7, and this registry entry; all with the implementation PR.

## Evidence

- **Original decision:** the [Concept Review direction](https://trello.com/c/8afyVxpR#comment-6b21e1aff1ceeb080ac3ac30) and the [ADR-specific decision](https://github.com/vladimino/iptv-watchlist/pull/1640#issuecomment-7763814996).
- **Implementation:** none yet.
- **Dated verification:** none for the design; the characterization is [PR 1639](https://github.com/vladimino/iptv-watchlist/pull/1639) (merged, offline only); production evidence 15.12 as quoted on the card.
- **Uncertainty:** the real WAF area, the Worker's current access to the Watchlist, and whether E1 can be reached at all.

## Follow-ups

[AIR-951](https://trello.com/c/8afyVxpR) stages 2–4; the migration number, apply, report review and switch are separate owner operations.
