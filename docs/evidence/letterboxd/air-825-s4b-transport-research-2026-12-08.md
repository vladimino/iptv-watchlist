# AIR-825 S4b transport research: documented access conditions and existing clients (2026-12-08)

**Scope.** Preparation research for the executable S4b proposal in [the reverse-resolve runbook](../../runbooks/letterboxd-reverse-resolve.md): what Letterboxd officially documents about the `/tmdb/<id>` shortcut, its import policy, search and API access; which Letterboxd clients already exist in this repository; and one dated live read-only observation. **No request was made to `letterboxd.com/tmdb/…` or any other Letterboxd URL for this note.** Official pages were read through web search result extraction on 2026-12-08; quotations below are the returned official text, not a live probe of any import behaviour.

## Official documentation, as read

1. **Film data / import shortcut** — <https://letterboxd.com/about/film-data/>: "To import brand-new additions to TMDB *immediately* into Letterboxd, enter a URL in the following format (with the new ID) into your browser: `https://letterboxd.com/tmdb/27205` … Letterboxd will force a data import for films not already in our database, then redirect you to the film's page. TV entries cannot be imported via this method…" The documented actor is a person in a browser; the page grants no unattended/bulk permission and names no rate.
2. **Import policy** — <https://support.letterboxd.com/hc/en-us/articles/15269062752783-I-see-a-film-entry-on-TMDB-why-isn-t-it-on-Letterboxd>: Letterboxd imports "all non-compilation titles and some adult titles from TMDB's **Movies** section daily" and manually adds limited series/miniseries from TV; a missing film is typically marked "Video" or TV, or "Adult" without meeting import criteria; Video entries with a theatrical release date are imported; residual cases go to a manual-import email. A daily import also means absence is time-relative: a search miss today can become present without any request of ours.
3. **Advanced search triggers** — <https://support.letterboxd.com/hc/en-us/articles/15269032737935-What-advanced-search-options-are-supported>: the `tmdb` trigger returns "films—find films by TMDB ID" (example `tmdb:157336`). This is the documented read-only surface the proposed `readState` search uses; its live HTML shape is **not** proven by this note and is Phase 1's to confirm or stop on.
4. **API access** — <https://letterboxd.com/api-beta/>: "Access to the Letterboxd API is available by request only" (email application), and "At this time we are not granting access for data-analysis, visualization or recommendation projects, for LLM or GPT-related use, for private or personal projects, or for any usage that recreates current or planned features of our paid subscription tiers." This service is a private/personal project, so no Letterboxd-issued API authorization is available to claim. The proposal therefore claims none: it uses the documented browser shortcut with the same unauthenticated site-read pattern the service already uses, bounded and owner-gated, and says so plainly.

## Existing Letterboxd clients in this repository (code read at `e3fcde93`)

| Client | Shape worth reusing | Limit for the reverse route |
| --- | --- | --- |
| `LetterboxdRatedCandidates.follow` (`src/letterboxd-rated-candidates.js`) | `boxd.it/<lid>` manual-redirect bounded follow, 25 s / 3 MB, `allowedHop` hops, challenge stop via `transportStop` | Starts from a known lid; no TMDB-id entry point and no search |
| `fetchLetterboxd` (`src/catalog-enrichment-sources.js`) | Same manual one-redirect follow behind the shared cooldown coordinator, page tools injected | Dormant, lid-anchored agreement; no import operation |
| `LetterboxdDiaryIdentity.checkOne` (`src/letterboxd-diary-identity.js`) | Bounded step budget over the same follow + TMDB detail | LID-first only; a TMDB-first input has no lid to follow |
| `getHTML` (`src/sources.js`) | Watchlist/diary page reads through `coordinator.guard(fetch)`, body read once, signal recorded first | Auto-redirect fetch and page-shape assumptions; not a film-landing classifier |
| `UpstreamCooldown` (`src/upstream-cooldown.js`) | Shared `letterboxd` scope: `peek` before each request, `after` writes only on 429/challenge/403, mode row `off|observe|enforce` | Dormant while the mode row is not `enforce`; the adapter refuses to run unless enforcing |
| `src/letterboxd-identity.js` | `allowedHop`, `isFilmPage`, `isChallenge`, `pageEvidence` (incl. AIR-678 real-markup fields) | Pure; no fetching of its own |

No existing client fetches `/tmdb/<id>`, searches Letterboxd, or names a policy refusal. The prepared transport (`src/letterboxd-reverse-transport.js`) therefore only adds request shaping around the first two rows' pattern: known-landing follow, documented search, and the single import GET.

## Dated live observation (read-only, not an execution pin)

2026-12-08 13:37 UTC (14:37 Madrid), IPTV MCP `probe_read` / `feature_flags` / `ratings_sync_status`, all `sideEffects: none`: Access-authenticated; ratings pipeline `idle` with storage authority `open` (queueV2/cursorV2), last run finished 09:31 UTC, identity pending 0; Letterboxd Sync `cloudflare`/healthy, Watchlist last success 09:31 UTC. The MCP surface does not expose the D1 `upstream_coordination` mode row, the admission marker generation or the schema version, so those remain Phase 0 pins to re-read through an authorized operator read at execution time — this note claims no values for them.

## Unknowns the canary must settle (or stop on)

- The live search page shape (URL encoding of `tmdb:<id>`, LazyPoster result grammar, next-page signalling) — Phase 1 stop condition.
- How `/tmdb/<id>` answers a policy refusal — deliberately unclassified by the proposed transport until a stored fixture exists.
- Import latency and the pending window — bounded by the 30 s import timeout plus one reconciling read, never a replay.
- The live cooldown mode and cooldown row — Phase 0 pins.

## Decision left for the owner

The runbook's GO authorizes exactly: Phase 0 pin re-reads; Phase 1 read-only canary on TMDB 27205 and 603; and, only if Phase 1 verifies by reading, one Phase 2 import of one pin-selected absent movie — at most three ids, sequential, shared cooldown enforcing, Watchlist priority exact-false, stop on first transport signal, no D1 evidence/Film/claim/refusal writes. Declining it leaves S4b dormant and S7 blocked on this route, with no other consequence.

## Review addendum (2026-12-08, HOLD round 1 on PR #1382)

The independent preparation review held the first version on three boundary defects, all fixed offline in review round 1: (1) hop following was host-only — a read could be redirected into `/tmdb/…` and an import chain could re-enter it; the transport now enforces operation allowlists before every actual request, and Phase 1 is a structurally import-incapable read/classify composition (`allowImport` defaults false); (2) cooldown/priority gates sat at the adapter's logical-call boundary while one call could send several HTTP requests — gates now sit at the send boundary through the shared coordinator (exactly-once signal recording per response) under a 4-request/60 s per-operation budget; (3) an arbitrary complete-looking zero-candidate search page counted as `not_imported` — it no longer does: `not_imported` requires the exact search URL, an untruncated complete body, and an affirmative validated recognizer that does not exist yet, so the import is currently unreachable and Phase 2 is a separate decision after a read-only capture. The earlier "false negative is safe" argument is withdrawn: every `/tmdb/` request is a side-effecting attempt. No live request was made for the fixes.
