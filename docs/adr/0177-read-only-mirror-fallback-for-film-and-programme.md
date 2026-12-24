# ADR 0177: Film and programme reads may fall back to existing R2 mirrors, best-effort, read-only and visibly degraded

**Status:** Accepted  
**Original decision date:** 2026-11-19  
**Recorded at:** 2026-11-19  
**Approval source:** [Explicit Product Owner acceptance of ADR 0177 on AIR-541](https://trello.com/c/0i308J15#comment-6aff5ffbfb28393ad929dcf9) on 2026-11-19, after [independent technical PASS of the agreed A/B3/C1/D1 contract on PR #791](https://github.com/vladimino/iptv-watchlist/pull/791#pullrequestreview-5982927760) at HEAD `2ad7d7c6`. Approval is for the architecture contract; implementation, production writes, migrations, flags and schedules remain separate.  
**Related work:** [AIR-541](https://trello.com/c/0i308J15), [AIR-414](https://trello.com/c/GJefgNm8), [AIR-79](https://trello.com/c/485tlGLA), [AIR-531](https://trello.com/c/t5dNQxdC), [AIR-537](https://trello.com/c/wbe7jjNs); [ADR 0079](0079-d1-authoritative-published-epg.md), [ADR 0108](0108-epg-mirror-reconciliation-writer.md), [ADR 0162](0162-d1-only-authority-retire-rollback-toolchain.md)  
**Supersedes:** None (narrows ADR 0108 decision 1 and the fail-closed reader rule of ADR 0079 only for the degraded read path below; ADR 0162's refusal of non-`d1`/`open` markers is unchanged). Amended on 2026-12-22 by the [AIR-649 amendment](#amendment-2026-12-22-air-649-the-film-page-shows-no-saved-copy) in one point only: the film page's use of decision 6; and by the [second AIR-649 amendment](#amendment-2026-12-22-air-649-the-server-film-fallback-is-retired-with-its-route), which retires decision 6 and the film route on the server; and by the [third AIR-649 amendment](#amendment-2026-12-23-air-649-no-saved-copy-anywhere-the-record-is-retired), which retires everything that was left, so no decision of this record is in force. The original text below is preserved as the historical decision.  
**Superseded by:** None

## Context

D1 is the only authoritative database. `GET /api/programme`, `/api/watchlist`, `/api/catalog/available` and `/api/catalog/film/<id>` read the pinned D1 generation and fail closed with `published_epg_unavailable` or a typed 503 when D1, the EPG pin or Discovery cannot answer. On 2026-11-19 about 18:24-18:27 Madrid this produced 503/502 on film, programme and catalog routes and the client showed "Каталог сейчас недоступен" although earlier published data still existed in R2.

### Confirmed mirror contract (code at `main`, 2026-11-19)

- `PublishedEpg.writeMirrors` writes in this order: `epg/generations/<run>/programme.json`, root `programme.json`, root `watchlist.json`, `epg/generations/<run>/watchlist.json`, the pointer `epg/published-generation.json` (`{programmeRunId, phase}`), then the D1 marker (`mirror_programme_run_id`, `mirror_etag`, `mirror_watchlist_etag`) in a fenced update. The five-object update is not atomic and there is no commit manifest.
- **Generation-addressed copies are not immutable.** `putStable()` compare-and-set **overwrites** an existing key when its content differs. `replacePart()` (used by `patchProgramme` and `saveWatchlist`) rewrites the root object and the same run's generation copy after a D1 commit, and `repairMirrors()` may rewrite them again. A copy at `epg/generations/<run>/...` therefore identifies the **run**, not a frozen byte state.
- **`programme.json` carries `runId`; `watchlist.json` does not** (its shape is `{updatedAt, films}`). A watchlist object is tied to a run only by the key of its generation copy, or by the pointer and the D1 marker etags (the latter unreachable while D1 is down). The programme/watchlist pair is therefore a best-effort join, never a proven one.
- `PublishedEpg.readAuthority()` throws `published_epg_unavailable` for **both** transient D1 failures **and** structural refusals: partial or missing `published_epg*` tables, a `schema_contract` version below 8, and `mode !== 'd1'` or `cutover !== 'open'` (the intentional ADR 0162 fail-closed cases). The code alone cannot distinguish them today.
- `/api/catalog/film/<id>` needs the film **identity** from Discovery admission / Film-Person. `catalogFilmRoute()` returns its typed 503 when that identity refuses, **before** it reads the optional programme and watchlist context (which already degrade to "nothing known" and are listed in `degraded`).
- Read-only R2 inspection recorded on AIR-541 (by the owner's session, not repeated here): recent generation-addressed `programme.json` and `watchlist.json` mirrors exist, the **current run has no `discovered-films.json`**, and the root `discovered-films.json` mirror is historical. This ADR therefore does not rely on any R2 catalog identity copy.

## Owner decisions (settled; recorded on AIR-541)

- **A. No hard mirror TTL.** Verified stable fields stay visible with their own timestamps. A historical schedule is distinguished from an unverified *current* availability.
- **B3. Existing run ids and etags are a best-effort degraded join heuristic.** The owner knowingly accepts eventual-consistency risk. No new manifest writer and no strict cross-document atomicity requirement.
- **C1. Existing mirrors only.** A verified film identity is displayed from them if available; a Discovery-only film with no usable source gets a neutral shell. No new catalog or Discovery R2 writer.
- **D1. Last-known-good lives only in app-instance memory.** No persistence across reload.

## Decision

1. **D1 stays the authority; R2 is a degraded read replica.** A healthy D1 never reads R2 for these routes, and no request is ever served from a mirror by default.

2. **Fallback classifier: temporary faults only, classified by the cause at each throw site.** The fallback runs only when the authoritative read ends in a *temporary* state, and a top-level code such as `published_epg_unavailable` or `canonical_read_unavailable` is not enough, because both wrap different causes. Implementation must mark the error at the throw site (a typed `temporary: true` and reason; no message matching):
   - **Temporary (fallback allowed), at any stage of the authoritative read:** a D1 binding failure (transport error, timeout, overload) while reading the marker **or any later statement**: the document SELECT in `readDocumentAt` / `readCompletedProgramme` after a successful marker read, and the Film/Person reads `CanonicalCatalogReader.catalogTitlesFromD1`, `catalogMetadataFromD1` and the canonical Film reads when their wrapped SELECT throws (the `catch` sites that carry a driver `cause`); `discovery_unavailable`, `discovery_fence`, `discovery_incomplete`, `film_person_unavailable`, `film_person_generation_moved`, `admission_unavailable`; `published_epg_fence` only after the existing one bounded D1 retry also fails.
   - **`canonical_read_unavailable` has two causes.** A failed D1 SELECT (a caught driver error) is temporary. The same code thrown for **invalid stored content** (a missing or mismatched row, an over-cap credit list, unparsable stored JSON) is not temporary and stays a hard 503.
   - **Structural (hard refusal, no fallback, unchanged):** a successfully read marker with `mode !== 'd1'` or `cutover !== 'open'`; missing/partial `published_epg*` tables; an invalid `schema_contract` version; `discovery_not_authoritative`, `film_person_not_open_read`, `canonical_read_not_authoritative`; a held cutover (`film_person_held`); invalid stored content as above. These keep today's 503 and never reach R2.
   - **`published_epg_fence` (409, `retry:true`) keeps its meaning:** the client retries D1; a fence is never answered from a mirror on first sight.
   - Confirmed absence, retirement and conflict (404/410/409) are produced only from authoritative state and are **never** produced from a mirror.

3. **Per-object candidate selection, not per package.** For each needed object, candidates in order: the pointer's generation copy, the root mirror object, older generation copies by run id in the key. Each object is validated alone: JSON parses, bounded size, required fields, and for `programme.json` has a `runId` and the expected programme schema. A root programme is valid by its **own** schema and `runId`, even when `epg/published-generation.json` points to an older run (the update is non-atomic). Pointer agreement is only a best-effort **join/provenance signal and a ranking input** (a pointer-matching candidate ranks first), never a per-object validity gate; a pointer-lagging root programme remains a valid standalone source. `watchlist.json` has no `runId`, so it is validated by shape (`films` array, `updatedAt`) and attributed by key. An invalid object is discarded and does not disqualify the others. Because copies can be overwritten within a run (see Context), no field is treated as frozen.

4. **Best-effort join (B3).** A programme and a watchlist are joined only when both come from the same run key (or the root pair whose programme `runId` equals the pointer run). This is a heuristic: the response labels the join `joined:"best_effort"` with each document's own `asOf`. If no pair qualifies, the independent objects are shown without joined facts. No cross-run derived fact is computed.

5. **Freshness (A).** No TTL. Each object carries its own `asOf` (programme timestamp, watchlist `updatedAt`). Schedule data (`shows`, `availableUntil`) is shown as a *historical schedule at `asOf`*. States that depend on "now" (`available`, `soon`, hot, last-chance, Discovery membership) are not recomputed against a stale snapshot and are shown as `unverified`; no fictitious show status is created.

> **Amended 2026-12-22 (AIR-649):** the film page reads the typed Film read and shows no saved copy; on a failed read it offers a retry. See the [amendment](#amendment-2026-12-22-air-649-the-film-page-shows-no-saved-copy). The [second amendment](#amendment-2026-12-22-air-649-the-server-film-fallback-is-retired-with-its-route) retires this decision: the route and its mirror fallback no longer exist. The text below is the historical decision.

6. **C1: film page identity from existing mirrors.** When the Discovery/Film-Person identity refuses with a *temporary* fault, `catalogFilmRoute()` no longer exits at once: it attempts a mirror identity lookup. A film identity is *verified from a mirror* only if a validated programme object (`films` or `catalogFilms`) or watchlist object contains an entry whose TMDB id equals the requested id exactly (`tmdb_<id>` / `tmdbId`), with the minimal fields the page needs (id, title). Two valid records that carry the **same verified TMDB id** are the same identity even when their title or year differ (names are localized, updated independently and the copies are mutable). The preferred candidate is deterministic: the pointer-matching run first, then the newest run, then the newest object `asOf`; its title/year are shown with that source's `asOf`, and a disputed display attribute may instead be omitted while the confirmed identity is kept. The neutral shell is reserved for an absent, invalid or **contradictory identity key** (for example the same entry claiming two different TMDB ids), never for harmless metadata variation, and never yields a 409. The answer is `200` with `source:"mirror"`, `readOnly:true`, and only the fields the mirror holds; D1-owned facts (predictions, fingerprints, owner facts, ratings) and metadata are omitted and listed in `degraded`. A direct `/film/<id>` load and a reload use the same path. Two lookups stay separate: the permanent TMDB route `/api/catalog/film/<tmdbId>` (this decision), and the existing SPA path that resolves a non-`tmdb_` member `/film/<id>` from the programme/watchlist through `resolveFilm` in `public/app.js`; the latter already reads those documents and benefits from the degraded programme/watchlist responses without a new identity rule. For a Discovery-only film with no usable mirror entry, the API keeps its typed `503 unavailable` (with `reason`) and the HTML/client render the neutral shell "Сведения пока не загружаются" with a retry; the HTML document status stays 200 for a fault and is never turned into 404/410.

7. **Write fence (server-enforced).** A `readOnly:true` GET and disabled controls are not the fence. Rules:
   - No mutating handler ever reads from the mirror reader. Every mutation (`POST /api/started`, `POST /api/catalog/watched`, ratings and owner-fact writes, `/api/ui/filter-presets` POST/PATCH/DELETE, sync/executor routes) keeps its own authoritative D1 read-and-fence first and answers a typed 503 when D1 cannot answer, exactly as today. The degraded read module is not importable by write paths (enforced by a static test).
   - **Degraded-origin contract:** a client that rendered from a mirror sends `X-Data-Origin: mirror` on mutating requests. The server refuses it with `409 degraded_origin_write_refused` even when D1 has recovered, so a stale degraded page cannot write after recovery until it completes an authoritative refresh. Film-dependent writes additionally accept `X-Expected-Run: <runId>`; a mismatch with the current pin answers `409 published_generation_changed`. Requests without these headers behave exactly as today, so normal mode has no new write refusal.
   - GET/HEAD perform no R2 PUT, no reconcile, no SQL write. Authority transitions (held, switching) refuse writes through the existing gates.

8. **Client.** A compact "Сохранённая копия · обновлена …" note names source and `asOf`; write controls are disabled with tooltip and aria text; no optimistic writes. **D1:** the last good result is kept only in app-instance memory (a transient error keeps what is shown) and is lost on reload; nothing is persisted. After D1 recovers, the normal source and write actions return only after a successful authoritative refresh.

9. **Observability.** Additive diagnostic fields `source=authoritative|mirror`, `runId`, `asOf`, `readOnly`, typed `reason`, `joined`; events for fallback activation, success/failure, age, validation failure and automatic recovery, with no personal data and de-duplicated to avoid spam. The normal response shape is unchanged.

## Amendment 2026-12-22 (AIR-649): the film page shows no saved copy

**Status:** Accepted.  
**Decision date:** 2026-12-22 (Europe/Madrid).  
**Approval source:** [Product Owner decision recorded on the AIR-649 card](https://trello.com/c/AmxRHJOS#comment-6b2a9a1793ec977d2105faf0): «копию не показывай, лучше «попробуй ещё раз»».  

**Decision 6, as amended, for the film page only.** The permanent film page reads the typed Film read (`GET /api/catalog/film-id/<segment>` with its sections). It does not use `/api/catalog/film/<tmdbId>`, a mirror identity or a saved copy of the film. When that read fails, the page says «Попробуй ещё раз» with a retry and never presents stale data as the answer. A row already loaded from the programme or Finds may paint while the read is in flight; a proved section of the typed read wins over it.

**What does not change.** The server route `/api/catalog/film/<tmdbId>` and its mirror fallback, the Admin consumer of that route, the programme and watchlist degraded reads and their «Сохранённая копия» note, the fault classification, the write fence (decision 7) and every production gate. This amendment authorizes no migration, flag, Task, Access change or production operation.

## Amendment 2026-12-22 (AIR-649): the server film fallback is retired with its route

**Status:** Accepted.  
**Decision date:** 2026-12-22 (Europe/Madrid).  
**Approval source:** [Product Owner decision recorded on the AIR-649 card](https://trello.com/c/AmxRHJOS#comment-6b2a9a1793ec977d2105faf0): «копию не показывай, лучше «попробуй ещё раз»»; the same record states that the old route is removed together with this amendment.  

**Retired.** `GET /api/catalog/film/<tmdbId>` itself, with decision 6: the mirror film identity (`findMirrorFilm`) and the degraded `200` answer of one film. Where decisions 2–5, 7–9 and the test plan name that route or its film page identity, that part no longer applies. This replaces the sentence of the previous amendment that kept the server route and an Admin consumer: neither the film page nor Admin calls it any more.

**What stays.** `GET /api/programme` and `GET /api/watchlist` with their degraded answers and the «Сохранённая копия» note; the cause classification of temporary faults; per-object validation and the best-effort join; the server write fence (decision 7); the memory-only last-known-good; the observability of the two remaining degraded reads. The HTML document status of `/film/<id>` is the identity verdict of the typed Film read and is unchanged. This amendment authorizes no migration, flag, Task, Access change or production operation.

## Amendment 2026-12-23 (AIR-649): no saved copy anywhere, the record is retired

**Status:** Accepted.  
**Decision date:** 2026-12-23 (Europe/Madrid).  
**Approval source:** [Product Owner decision recorded on the AIR-649 card](https://trello.com/c/AmxRHJOS#comment-6b2bd251c39139d2d87a6cd5): «да, не вижу смысла пытаться играть в reliability. сбой базы обычно временный, я могу подождать и обновить страницу».  

**Retired.** Everything that was still in force: the degraded `200` answers of `GET /api/programme` and `GET /api/watchlist` (decisions 1–5 and 9), with the mirror reader and its events; the «Сохранённая копия» note, the disabled controls and the read-only state after a failed refresh (decision 8); and the server write fence, `X-Data-Origin` and `X-Expected-Run` (decision 7). Nothing serves a copy, so nothing can produce a degraded origin: a tab opened before the change that still sends `X-Data-Origin: mirror` is treated as any other request, and the authority checks of each write handler decide. The Watchlist standalone-mirror fallback that [ADR 0186](0186-letterboxd-sync-and-independent-watchlist-authority.md) built on this record goes with it.

**What happens instead.** A failed read of the programme or the Watchlist is a typed `503` (`409` for a moved fence or generation, as before). A failed first load shows a plain Russian message with «Попробуй ещё раз»; a failed background refresh keeps what is on screen, says that it could not refresh and offers the retry, without labelling it a copy and without locking writes. ADR 0079 and ADR 0108 decision 1 are no longer narrowed by this record. The R2 mirror writers and the other readers of those objects are unchanged. This amendment authorizes no migration, flag, Task, Access change or production operation.

## Test plan (acceptance for the implementation)

Offline, isolated fault injection only; no production write:

- **Healthy D1:** identical responses and statuses as before, and **zero additional R2 GET/HEAD** on the normal hot path (instrumented bucket).
- **Classifier:** transient D1 error, Discovery/Film-Person temporary faults and `published_epg_fence` retry fall back; wrong marker, missing tables, bad schema version, held cutover and non-authoritative codes do **not**. Also: a document SELECT failing **after** the marker read succeeds falls back; a Film/Person titles or metadata SELECT failing falls back; `canonical_read_unavailable` from a failed SELECT falls back while the same code from invalid stored content does not.
- **Races:** pointer older/newer than root and copies, including a **pointer-lagging root programme** that is still used as a valid standalone source; same-run overwrite between two reads (`putStable` change, ABA); programme-only, watchlist-only, different runs.
- **Objects:** corrupt or truncated JSON of one object with a valid sibling gives partial rendering, not a global 503.
- **Freshness:** stale timestamps and time-sensitive claims (`available`/`soon`/hot are `unverified`, historical schedule labelled).
- **Film page (C1):** cold-loaded `/film/<id>` and reload with a mirror identity; two valid copies of the same TMDB id with different titles or years show the deterministic preferred candidate with its `asOf` (no shell); a contradictory identity key and a Discovery-only film give the neutral shell; the permanent TMDB route and the SPA `resolveFilm` member route are tested as separate paths; HTML 404/410/409 for authoritative absent/retired/conflict is unchanged and never produced from a mirror.
- **Write fence:** direct POST with D1 down is refused with no R2 PUT; a `X-Data-Origin: mirror` write after D1 recovery is refused; `X-Expected-Run` mismatch is refused; authority-transition (held) write rejection; normal-mode writes unaffected.
- **LKG (D1):** memory-only; reload loses it; transient error keeps it; recovery refresh restores the normal source.
- Real rendered browser QA (desktop and mobile, Back/Forward, focus/keyboard, disabled states, network request check) as the card requires.

## Alternatives considered

- **Global `isMirrorComplete ? render : fail`.** Rejected by the owner: one bad object becomes a total outage.
- **Fallback on `published_epg_unavailable` alone.** Rejected: it also encodes structural ADR 0162 refusals.
- **Silent R2 fallback for any error.** Rejected: hides D1 faults and risks a mirror on a normal read.
- **New `manifest.json` commit proof (B option b) / new R2 catalog copy (C option b).** Not chosen: the owner accepted B3 and C1.
- **Persistent browser LKG.** Not chosen (D1 is memory-only).
- **Restoring R2 as co-authority.** Rejected: contradicts ADR 0079 and ADR 0162.

## Consequences

- Reads survive a short D1/EPG/Discovery outage for any film that appears in a valid mirror object; films known only to Discovery still get only a neutral shell.
- Mirror staleness and the best-effort join become user-visible and are labelled; a rare eventual-consistency mismatch between a programme and a watchlist is knowingly accepted.
- New code paths and a typed temporary/structural error class in `published-epg.js`; a degraded-origin header contract on write routes with no effect when absent.
- No new writer, schema, flag, cron or Task.

## Recovery and migration boundary

This ADR authorizes no production operation: no R2 or D1 write, flag, schedule, Task, migration or sync. Rollback is a normal code revert to D1-only serving and does not touch stored data.

## Evidence

- **Original decision:** owner choices A, B3, C1 and D1 recorded on [AIR-541](https://trello.com/c/0i308J15), followed by [explicit final acceptance](https://trello.com/c/0i308J15#comment-6aff5ffbfb28393ad929dcf9) after [independent technical PASS](https://github.com/vladimino/iptv-watchlist/pull/791#pullrequestreview-5982927760).
- **Implementation:** the AIR-541 implementation PR: `src/mirror-read.js` (per-object validation, best-effort join, TMDB identity), the throw-site `temporary` marking in `src/published-epg.js`, `src/discovery-authority.js`, `src/film-person-authority.js` and `src/owner-review-d1.js`, the degraded read handlers and `degradedWriteFence` in `src/worker.js`, and the client note, disabled controls and memory-only last-known-good in `public/app.js`. Contract: [degraded reads](../reference/api/degraded-reads.md); picture: [EPG publication and availability](../architecture/epg-and-availability.md#degraded-read-from-r2-mirrors-adr-0177); diagnosis: [runbook](../runbooks/mirror-fallback-diagnostics.md); offline evidence: [AIR-541](../evidence/api/air-541-mirror-fallback-offline-2026-11-19.md). Delivery, post-merge verification and owner UX acceptance are tracked on AIR-541, not here.
- **Implementation note:** the shipped client does not send `X-Expected-Run` (the server accepts it, decision 7); it labels any write it could send while degraded with `X-Data-Origin: mirror`, and the controls are disabled. `GET /api/catalog/available` is not degraded because no mirror of the Discovery catalog exists for the current run (decision C1).
- **Dated verification:** 2026-11-19 code reading of `src/published-epg.js` (`putStable`, `writeMirrors`, `replacePart`, `repairMirrors`, `readAuthority`) and `src/worker.js` (`catalogFilmRoute`, `loadJSON`, write routes); R2 object inventory as recorded on AIR-541 (current run lacks `discovered-films.json`; root copy historical). No production read or write was made by the author of this draft.
- **Uncertainty:** the exact D1 fault class of the 2026-11-19 incident (Observability not read here); retention of older generation copies; how often a programme/watchlist best-effort join is inconsistent in practice.

## Follow-ups

Implementation (typed fault classification, mirror reader and C1 identity, write fence, client note and memory LKG, observability, tests and browser QA) follows separately under AIR-541, with independent code PR review, approved delivery, safe verification and the owner's UX acceptance. Acceptance of this ADR does not imply that the runtime fallback has shipped.
