# Letterboxd reverse resolve-or-import: side-effect gate, stop and rollback

**Status: dormant. No operation described here exists in production, and no upstream call was made while preparing this page (2026-12-08).** The adapter `src/letterboxd-reverse-resolve.js` is not imported by any route, job, cron, Producer, Workflow or Admin action and is not bundled. The concrete transport proposed below, `src/letterboxd-reverse-transport.js`, is likewise dormant, not bundled and composed nowhere. There is nothing to run, observe or stop today. This page is the executable S4b proposal: what must hold before the first call, exactly what may run after an owner GO, and how to stop it afterwards.

## Why it is a gate

`/tmdb/<movie id>` can make Letterboxd import a film into a third-party catalog. It is a request with an upstream side effect, not a read. That a browser may use the shortcut is not authorization or capacity proof for unattended calls. A code deploy never activates it: activation is a separate, owner-authorized slice with its own readback.

## The concrete transport proposed (AIR-825 preparation)

One transport, reusing the repository's existing bounded Letterboxd read pattern. Nothing new is invented for identity, redirects or limits:

| Question | Proposed answer |
| --- | --- |
| Client | `createReverseTransport({authorized, fetchImpl, knownLanding})` in `src/letterboxd-reverse-transport.js`, implementing the adapter's contract `{authorized:true, scope:'letterboxd', readState({tmdb}), resolveOrImport({tmdb})}`. Dormant until a composition slice (below) hands it a fetch and `authorized:true` under an owner GO; without both it answers a transport failure and makes no request. Offline proof: `tests/letterboxd-reverse-transport.mjs` (fake fetch, real parser, real adapter). |
| Identity | The composing fetch only (in the Worker, the default egress fetch). No cookie, no `Authorization`, no account session, no extra User-Agent: exactly the `Accept: text/html` header shape of the existing film-page reads. No Letterboxd credential exists or is requested. |
| Redirects | `redirect:'manual'` on every request; hops followed by the transport, at most four, only through `allowedHop` (https `letterboxd.com`/`boxd.it`). A missing/off-site/fifth hop is a transport failure, so the adapter reconciles by reading and never replays. |
| Bounds | Page/search reads 25 s, the import request 30 s, bodies capped at 2 MiB (the adapter's own ceiling), one request in flight, sequential by construction. |
| Refusals | The transport **never names a policy refusal** in this proposal: no reliable documented signal is known without a live probe, and page text is never classified as a refusal. Every non-verified answer stays `response`/`failure` and the adapter types it unresolved or conflict. A refusal observed in the canary is recorded by the operator as an observation and escalated (the documented manual route is Letterboxd support's data address); only a later reviewed slice with a stored fixture may teach the transport a named refusal. |

### `readState` is read-only and never touches `/tmdb/<id>`

Any request to `/tmdb/<id>` — a HEAD included — can import server-side before it redirects, so `readState` uses only reads that cannot import, in this order:

1. **A landing already known.** The composition injects `knownLanding({tmdb})`: an indexed D1 read of the trusted Letterboxd claim/slug the Film already holding that TMDB movie carries (no external call, no write). A lid is followed `boxd.it/<lid>` exactly like the existing bounded follow; a `/film/<slug>/` path is read directly. An invalid or failing lookup fails closed as a transport failure; it never falls through to search and never permits an import.
2. **The documented site search.** Letterboxd's advanced-search documentation defines `tmdb:<id>` as "films by TMDB ID". One GET of `/search/tmdb%3A<id>/`; candidates are extracted with the same LazyPoster `data-item-link` grammar the Watchlist parser already proves on this site. Exactly one candidate is followed and its landing answer returned. **Zero candidates on a complete 200 page with no next page — and nothing else — is `not_imported`**, the only answer that permits the one import.

Everything else returns as the response it is and can never permit an import: a challenge page behind a 200 (checked before the page is read as search results), any non-200 — a generic 404 included, never absence — a truncated body, more than one candidate, a next-page link, or a final URL outside `/search/` and a film landing.

`not_imported` is not proof of absence for admission and writes nothing. It is safe to be wrong in both directions: a false negative only sends the documented `/tmdb/` request, which redirects to the existing page when the film is already imported upstream (Letterboxd imports only films not already in its database); a false positive cannot verify, because the landing's own `data-tmdb-id`, type, lid field and `og:url` must still equal the request under the adapter's proof rule.

### `resolveOrImport` is the side effect

One manual-redirect GET of `https://letterboxd.com/tmdb/<movie id>` — the documented browser shortcut — hops followed as above, the final answer returned in the contract shape. The adapter calls it at most once per attempt, only after `not_imported`, never after an uncertain outcome of itself, and reconciles a lost reply with one `readState`, never a replay. A timeout is a `failure` of cause `timeout` (the import may still complete upstream; the reconciling read is what settles it).

## What the official documentation does and does not authorize (read 2026-12-08)

Recorded in full in the [dated research note](../evidence/letterboxd/air-825-s4b-transport-research-2026-12-08.md). In short: the film-data page documents `/tmdb/<id>` as a browser shortcut that forces an import for films not already in the database and states TV entries cannot be imported that way; the support article describes a daily import of non-compilation (and some adult) TMDB movies, Video/TV exclusions with a manual-import route for residual cases; and the API page offers API access **by request only**, explicitly not granted for private/personal projects. So there is no Letterboxd-issued API authorization available to this project class to claim, and none is claimed: the transport is the documented browser shortcut plus the same unauthenticated site reads the service already performs, bounded below, and the owner GO authorizes our side of that side effect. If the owner judges that insufficient, the answer is to not run it — not to disguise another client as authorized.

## Before any call (owner decision, recorded on AIR-825)

1. **Transport and authorization:** the transport above, composed only inside the Worker (the shared cooldown coordinator, the page tools and the `knownLanding` D1 read exist only there; an offline script could not honestly enforce the shared cooldown, so no offline executor is proposed). The composition is one owner-only Admin action, behind the existing owner assertion and signed-capability confirmation, that runs the pinned ids sequentially and returns typed outcomes. Its code lands only after the GO, with independent review and exact-head CI; deploying it composed-but-unauthorized still makes no call (`authorized:false` by default).
2. **Scope, rate and cooldown:** at most three movies in total (below), one at a time, at least 60 seconds between ids (composition-enforced spacing between `acquire` calls; the adapter itself never sleeps), the shared `letterboxd` cooldown in `enforce` mode (the adapter refuses to run otherwise, reading the gate immediately before each request), and the Watchlist-priority probe returning exactly `false` before each request — a due Watchlist check, an invalid probe answer or a non-enforcing/skipping cooldown stops the act.
3. **Bounded verification:** the three phases below, with a dated readback of outcome classes and no repeated side effect on a lost reply.
4. **Stop and rollback plan:** below.
5. **Route:** none is recorded. Verification composes the adapter **without** an environment, so no evidence row, refusal row, Film, claim or receipt can be written; the returned evidence plan is discarded unpersisted and the operator log is the only record. Which route a Discovery-originated check records remains the S7 ledger-contract decision; this gate neither spends it nor fakes it (`discovery_scan` stays refused by the adapter).

### Phase 0 — live pins, re-read at execution time (no pin from preparation carries over)

Dated observations in preparation (2026-12-08, MCP read-only: ratings pipeline idle, storage authority open, last Letterboxd Sync slot finished) are **not** execution pins. At execution the operator re-reads and records: deployed schema version; the admission marker state and generation; the `upstream_coordination` mode (must be `enforce` — if it is not, setting it is a separate owner-authorized write and this verification waits for that decision); the `letterboxd` cooldown row; that no ratings/Watchlist run or lease is live; and the exact head SHA serving the composition endpoint. Any changed pin against the GO text stops the run for a fresh GO.

### Phase 1 — read-only canary (no import is possible)

Two already-famous movies whose TMDB ids are pinned here: **27205** (the id Letterboxd's own film-data page uses as its example) and **603**. Before any Letterboxd request, each id must pass the existing TMDB movie-detail verification (one movie document, type `movie`, not `adult`, not `video`) and an indexed D1 read must show no settled pair already answers it (otherwise it leaves the set). Expected outcome per id: `readState` finds the landing (known landing or one search candidate) and the adapter returns the verified relation with **zero** `/tmdb/` requests. If either id comes back unresolved — including the search page not matching the extraction grammar above — the verification **stops**: the search surface is unproven live, Phase 2 does not run, and the recorded outcome classes go back to the owner. A wrong landing (conflict) likewise stops the run.

### Phase 2 — one import exercise (only if Phase 1 verified by reading)

Exactly one movie Letterboxd does not have yet, selected at Phase 0 from concrete candidates by this procedure and pinned by id and title in the execution record before any request: TMDB movie-detail verifies a `movie` that is not `adult`/`video` and not excluded by the existing presented-film policy; the indexed D1 read shows no owner with a settled Letterboxd pair and no Watchlist/Diary pending work for it; and its `readState` is the complete zero-candidate search result. Then one `acquire`: `not_imported` → one `resolveOrImport` → verified by the import answer, or by one reconciling read after an uncertain one. One id, one import request at most, no retry inside this GO. A pending or lost outcome is recorded as such; a second attempt needs its own GO on the recorded state.

## Exact write set of the verification run

- The upstream import itself, at most once, only in Phase 2.
- Shared-cooldown writes through the existing coordinator `after`, only for a sent 429/403/challenge response (the coordinator's existing single writer; mode `enforce` is a Phase 0 pin, and changing that mode is a separate authorized write, not part of this run).
- Nothing else. No Film, claim, alias, evidence, typed-refusal or receipt row; no marker, flag, Task, Access or schema change; no Discovery/source adoption. The outcome log lives on the card/evidence record, never in D1.

## Stop conditions (any one ends the run at once, mid-list)

A challenge, 403 or 429 answer; an enforced or unreadable cooldown; Watchlist work due or a priority probe that is not exactly `false`; an unverified, ambiguous or conflicting answer in Phase 1; a second candidate or a next page on the verification search; any request returning to a host/path outside the transport table; a moved Phase 0 pin; or the third id. Resuming after a stop needs the recorded outcome classes and, where the stop was a transport signal, a fresh GO — the cooldown `until` is a floor, not a permission.

## Behavior to expect once activated

- One attempt reads first and sends at most one import. After a lost reply it reads the landing again and never replays the import. Watchlist priority and the shared cooldown are checked again immediately before every request. Every answer after a send carries the `priorImport` handoff; the caller must keep it in its own work state and pass it back, and while its backoff is in force no import is sent (a record that is not exactly `{sent:true, at, streak}`, or an invalid clock, fails closed; a stopped pass of `admitUnifiedEach` keeps the handoff on the stopped item).
- A 429, 403 or challenge writes the shared cooldown through the coordinator's existing single writer and stops the attempt; nothing is read or sent after it. The transport itself writes nothing and records no signal: it returns the answer, and the adapter/coordinator own the recording.
- A non-verified answer leaves no Film, no claim and no absence proof. A policy refusal is recorded as typed evidence only when a transport names it under its own closed classifier; this proposal's transport never does, so verification can produce no refusal row, and an observed refusal-shaped answer is an operator observation to escalate, never permission to mint.

## Rollback and disable

- **Stop/disable:** do not compose the transport (`authorized:false` makes the adapter refuse with `transport_not_authorized` before any call) and stop the caller that supplies it. No data cleanup is needed to stop.
- **Code rollback** reverts the adapter and transport only. It does **not** undo a third-party import that was already requested, and it does not revert D1 rows (admitted Films, claims, evidence, typed refusals), markers, the cooldown row or Scheduled Tasks. Any data correction is its own owner-approved procedure.
- Typed refusals and evidence are retained history; they are withdrawn only by the ledger's scoped withdrawal. This verification writes none.

## Readback

Per id, the operator record states: the Phase 0 pins, each request class in order (read/import/reconcile counts), the typed outcome and reason, and for a verified relation the slug/path, lid and proof digest — with Madrid time (UTC where it pins a log). No response HTML is stored. The record is posted to AIR-825 and, if the run happens, distilled into a dated evidence note; the card is not marked done by the run alone — S4 stays available-for-adoption until the separate S7 decision.

See [the lifecycle architecture](../architecture/film-person-lifecycle.md#reverse-route-adapter-tmdb-movie-to-letterboxd-id-by-resolve-or-import-adr-0241-slice-s4a-dormant-not-live-behavior), [the transport contract](../reference/integrations/letterboxd-ratings.md#reverse-route-transport-contract-and-side-effect-gate-dormant) and the [dated research note](../evidence/letterboxd/air-825-s4b-transport-research-2026-12-08.md).
