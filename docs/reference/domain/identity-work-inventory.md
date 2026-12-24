# Identity work inventory

**Status:** implemented and read-only. The route `GET /api/admin/identity-work`, the pure module and the derived archive registry rules exist; the owner page `/admin/identity` (the «Идентификация» tab of the admin navigation) shows it (see [Owner page](#owner-page)). The decision is [ADR 0170](../../adr/0170-unified-identity-work-inventory.md). The installed [Limbo inventory](data-health.md#limbo-inventory) and [`GET /api/admin/limbo`](../api/admin.md#limbo-inventory) are unchanged. Source: [`src/admin/identity-work.js`](../../../src/admin/identity-work.js) (route and storage reads), [`src/domain/identity-work-inventory.js`](../../../src/domain/identity-work-inventory.js) (pure rows, filters, cursor; bundled as `IdentityWorkInventory`) and [`src/domain/letterboxd-import-registry.js`](../../../src/domain/letterboxd-import-registry.js) (pure registry rules; bundled as `LetterboxdImportRegistry`). Candidate writers no longer update `letterboxd/imports/registry.json` (ADR 0246 G5); at marker `d1` the archive list comes from D1. Tests: [`tests/admin-identity-work-api.mjs`](../../../tests/admin-identity-work-api.mjs), [`tests/identity-work-inventory.mjs`](../../../tests/identity-work-inventory.mjs), [`tests/letterboxd-import-registry.mjs`](../../../tests/letterboxd-import-registry.mjs); the [GET side-effect audit](../../../tests/get-write-audit.mjs) registers the route.

**Role:** a read-only owner view of all identity work that has not yet become a trusted Film: EPG observations, Letterboxd rated candidates and stalled canonical Films, in typed lanes with honest per-lane coverage.

## Route

`GET /api/admin/identity-work`, owner-only behind the same Access application. `GET` only; any other method is 405. It calls no TMDB or Letterboxd, no Discovery or metadata continuation, no D1 or R2 writer and no Task. AIR-1081 deleted the owner archive apply and `identityStep`: rated candidates are historical evidence and nothing advances them. Its storage calls are `get`, `head` and one delimiter `list` of `letterboxd/imports/`.

| Query | Meaning |
| --- | --- |
| `type` | `film`, `epg_observation`, `watchlist_admission` or `letterboxd_rated_candidate`. Omitted: all lanes, in lane order |
| `disposition` | `retryable`, `blocked`, `needs_owner_review`, `waiting`. `include=resolved` adds `resolved` rows |
| `archive` | One 64-hex `archiveSha256`. Restricts the candidate lane to that archive; the response still reports the global `archives` coverage and never presents the selection as global |
| `q` | Case-insensitive substring of the title or short code, applied inside the page's source only; never a search across unread sources |
| `limit` | Integer 1 to 25 |
| `cursor` | Opaque; see below. A `pin` of an older page is ignored |

An unknown value is 400 (`unknown_type`, `unknown_disposition`, `invalid_archive`, `invalid_limit`), never "everything".

## Row

```text
{ key, type, status, reason, disposition,
  title, year, shortCode, archiveSha256,          // as applicable to the type
  provenance: [{source, ref}],                    // never dropped by deduplication
  observedAt, lastProgressAt, ageMs,
  film: {filmId, proof, storedId?, tmdbId?} | null,        // only with trusted movie provenance
  observedHints: [{kind, trusted: false, ref}],   // title_year_match, same_short_code; best-effort, see below
  source: { ...the lane's own fields } }
```

`observedHints` are **best-effort and scoped to rows actually present in the same response** (the same page, or the same lane page of one archive). They are computed from those rows only, are never trusted, never set `film` and never create a merge. An empty or absent `observedHints` means "not observed", never "no other candidate exists": no global candidate correlation index exists, and the registry holds only per-archive counts and etags. A bounded derived correlation index (provenance, consistency rules, its own coverage) is a possible later card, not part of this contract.

## Inert archive evidence (ADR 0234), not the runtime

Accepted [ADR 0234](../../adr/0234-identity-work-inventory-archive-evidence.md) (P1-A, P2-A regress) is implemented as a pure decision, [`src/domain/identity-work-archive-evidence.js`](../../../src/domain/identity-work-archive-evidence.js), and a batch read, [`src/identity-work-archive-evidence-read.js`](../../../src/identity-work-archive-evidence-read.js). `GET /api/admin/identity-work` does not import or call either. The row above is what the route returns. The inert decision is available for a later activation and is not a second runtime.

The batch read takes the short codes the caller is deciding and the admission film ids those candidates already hold. Each statement receives at most 50 list values, and the JSON of that list stays under 32 KiB. Live `asserts` page-check rows for one such list are read to completion in keyset pages of 100, which is a round trip and not a limit on how many rows a candidate may have. The rows are indexed by short code once; a later verdict reads that code's list. Reconstruction is a separate existence check, so reconstructed or ineligible rows cannot hide a live assertion; `reconstructedExcluded` stays that existence flag and is not a negative. A scoped `refutes` is also an existence check on `scope_evidence_key`: a page check has no `source_order`, so any such refutes leaves that assertion unresolved. Redirects and trusted movies use `json_each`. A code that was not in the read is unreadable, not "no evidence". A film id that does not resolve to a current Film is not a disagreement.

**List validation.** Elements are validated by the schema they come from and never by an arbitrary cap. A short code is a stored evidence value, `film_identity_evidence.subject_value` and `object_value` are `CHECK length BETWEEN 1 AND 300` (migration 0041), counted in characters. A Film id is `film:` plus a suffix (`film.id CHECK LIKE 'film:%'` has no length bound; `film_identity_evidence.film_id` is 6 to 300 characters), an evidence key is exactly 64 hex characters, and redirect survivors are `film.id` values checked the same way. A value the schema cannot hold cannot carry evidence: it is counted in `stats.rejected` (a code is then `invalid_value`, an unusable survivor is an unreadable chain, a bad evidence key makes the read `unreadable`), and a valid value is never dropped. Lists are split by UTF-8 size under 32 KiB, so valid long values make more lists, not rejected ones.

**Request budget.** The whole read, not only one statement, is bounded by 800 D1 queries, derived from the provider limit of 1 000 queries per Worker invocation on Workers Paid ([D1 limits](https://developers.cloudflare.com/d1/platform/limits/)) minus a reserve of 200 for what the same request already reads. The whole route is measured on the real production bundle at marker `d1` (`tests/identity-work-route-queries.mjs`, the harness of the GET side-effect audit, a page archive of 703 verified candidates): the candidate lane takes 31 D1 queries, the Film lane alone 2 and all lanes 49 (the test pins these values). The all-lanes figure was 47 while the test seeded the pre-flip Ratings documents; since [AIR-1039](https://trello.com/c/3GVXHh5l) the world records Stages A, B and C flipped and seeds the candidates as Stage C rows, which is the state production reads, and the all-lanes request costs 2 more statements (the difference is measured, not attributed statement by statement), with no R2 read and no write. The audit world holds no Discovery observations; a full observation index adds at most 1 statement, because the shows of all listed observations are read by one statement (AIR-1030; derived from the code, not measured), so the estimate for this fixture plus the observation-index extrapolation is 50 queries (49 measured + 1 derived) against the reserve of 200 (50 + 800 under the 1 000 allowance). It is a measured scenario, not a universal bound: the other variable reads of the route (the Limbo issue reads, the Watchlist admission page, the diary document) are not shown bounded by it, and the wired route has to be measured on a populated world at activation. `tests/identity-work-route-budget.mjs` measures the candidate-lane functions alone (its own figure, 31 for the candidate lane). A caller never gets more than that allowance, and a budget that is not a positive integer is `budget_invalid`.

**Bounded continuation.** The pure helper `evidenceBeforeFilter` decides every verified candidate of a document and then filters and pages it; it is the reference decision and what a whole read would produce. `evidenceCandidatePage` is the form for activation: it gives the same rows page by page without reading a whole archive.

- It walks the rows in short-code order after the cursor and reads the evidence of the verified ones in groups, sized to the budget that is left (`groupQueryEstimate`), only as far as the page needs it. It applies the filter to each decided row, so a regression that the admission-only filter hides is still found, and a full page stops reading.
- A group denser than its estimate is halved and read again, so it is reduced and never skipped. A speculative attempt on a multi-code group spends at most `PROBE_FACTOR` (4) times its estimate, so probing a dense area costs a small bounded amount and the rest of the request is left for a single code read on its own. After a group is read the group size doubles back up.
- A spent budget stops the page before the group it could not read. The cursor is the last short code **decided**, not the last one served, so the next request continues there. A short or empty page with `exhausted: false` is expected.
- A group that was never read is never passed. If nothing can be decided at all the result is `incomplete`, with `evidence.blocked` naming the code, an unchanged cursor, `complete: false` and `exhausted: false`, and the reason separates probing from proof. `retry_alone` means this call spent part of the allowance on larger groups, which does not prove the code does not fit: the same cursor is retried with `groupSize: 1`, which reads the blocked code alone with the whole allowance (the page result carries `retry: {groupSize: 1}`). `code_over_budget` (allowance 800) and `budget_too_small` (a smaller caller budget) are final: the code failed alone with the whole allowance and nothing was spent probing. An incomplete page is not an exhausted scan and does not hide the code behind the legacy filter. The retry is deterministic and needs no stored state beyond the `groupSize` the route passes back for one request.
- A read that genuinely fails (a storage error) keeps the admission-only verdict of its group, is counted in `evidence.unreadable` and `evidence.byReason`, and makes the page `complete: false`.

An 11 096-code archive (a 2 MiB document) with only late conflicts is traversed in 3 requests (798 + 535 + 5 queries), a 50-code group that does not fit a budget of 6 is read in halves with all five late conflicts delivered under the unresolved filter, and a first code whose isolated read costs 446 queries (between 400 and 800) is decided on a fresh page after 5 splits with its decisive late row. The candidate counts per archive are not observable while no candidate document is stored in D1, and the 703 admission rows of the largest archive are a lower-bound proxy ([evidence](../../evidence/letterboxd/air-623-archive-evidence-readiness-2026-12-01.md)).

The live route still filters with `filterRows` and then slices with `pageCandidateRows`, with the cursor the last short code served; neither the pure helper nor the page function is called by it. Activation, which this change does not perform, replaces that one step. The decision rewrites a `verified` row only: a removed, retryable, waiting or other state keeps its admission-only disposition, reason and film, and when the live evidence agrees with the stored admission the row keeps that admission proof and the source reason. Checked before activation: the owner page already shows an empty page that carries a `nextCursor` as "the queue has not ended" with «Показать ещё» ([page test](../../../tests/admin-identity-work-page.mjs)), and the route mints a cursor whenever the page is not exhausted, so a short page is handled. An `incomplete` page is new: the route must report it in the page coverage with the blocked code and must not read as an empty queue. The prerequisites for that are in place and inert: the cursor decoder already accepts the optional `groupSize` (absent or exactly 1, anything else is `stale_cursor`), and the owner page already renders `coverage.letterboxd_rated_candidate.page.evidence` (incomplete with the blocked code and the retry or final reason, degraded with the unreadable count by reason, stopped by budget) and never reads such a page as an empty queue or an exhausted scan. Rows are appended page by page while coverage is the page just loaded, so the client keeps what an earlier page of the same query left undecided (the unreadable count by reason, summed across archives, and the code of a final incomplete) and shows it as «Раньше в этом списке» on every later page, including a clean terminal page and an empty accumulated list; a `retry_alone` page leaves nothing behind (the next page is the retry), and a new query or a reload starts clean. The route sends no `evidence` yet, so nothing changes today. For `retry_alone` it hands the retry to the **next request** (the invocation's budget is shared, so a retry inside it cannot have the whole allowance) by minting a cursor at the same position that carries `groupSize: 1`, which is not a loop because the hint is dropped after that request; for `code_over_budget` and `budget_too_small` it mints no cursor. The [GET side-effect audit](../../../tests/get-write-audit.mjs) is unchanged because the route's storage calls are unchanged.

A `film` lane row also carries the record's `storedId` when the Limbo item has one, and the page's card link uses it instead of `filmId`. `film.tmdbId` is the confirmed TMDB movie id (AIR-1033). A candidate row takes it from its admission row. For the `film` rows of one page, one bounded `SELECT` of `film_external_id` reads the trusted, non-conflicting `tmdb` claim of the Film, found by the stored key (a Film id, or the trusted claim of a `tmdb_<n>` or Letterboxd id). No claim, two different ids or an unreadable read leaves the field out; it is never parsed from a Film id. `key` is `epg:<observationKey>`, `lbc:<archiveSha256>:<shortCode>` or `film:<canonicalFilmId>`. `status` and `reason` are the source's own words. `disposition` comes from a fixed table per lane and starts nothing. `film` is set only by proof. For a candidate the proof is a D1 `film_rated_admission` row whose `archive_sha256` **and** `source_code` both equal the candidate's `(archiveSha256, shortCode)` and whose `tmdb` is a typed movie Film identity; a row that matches the short code alone (another ZIP with the same code) never confirms this candidate, and the historical R2 receipt is never an alternative proof. For an observation the proof is the canonical catalog with movie provenance. A title, year, short code, alias match or `tmdb_tv` id never sets it.

## Coverage

Three different questions are answered separately and are never merged into one word. For the Letterboxd candidate lane:

```text
coverage.letterboxd_rated_candidate: {
  enumeration: {state, reason, registered, listed, unindexed, registryOrphans},
  counts:      {basis: "registry_estimate", summarizedAt, state, byStatus},
  page:        {archiveSha256, state, reason, documentEtag}
}
```

- **`enumeration`** answers "do we know which archives exist": `complete` only when the delimiter listing was not truncated and every listed prefix is in the registry and every registry row has a listed prefix. It proves prefix presence only. A truncated listing (`listing_truncated`), an `unindexed` prefix or a `registryOrphans` row makes it `partial`.
- **`counts`** are an **estimate** from the derived registry, labelled with `summarizedAt`. They are never called verified: the registry is written after the primary write and not transactionally, so the response cannot establish that another archive's document still matches its summary.
- **`page`** is the only verified part: `read_whole` when this request read the page archive's candidate document completely, otherwise `oversized` (over 2 MiB), `unreadable` or `registry_stale` (the document's etag differs from the registry row).

Consequently the response never states that the candidate lane is globally `full`, and never says "no work" for it. It may say "the registry estimates 0 pending in N archives, enumeration complete" and nothing stronger. The `film` and `epg_observation` lanes keep the single-source states `full`, `partial`, `unavailable` and `unknown`; an index that is declared partial is `partial`.

## Bounds

- One delimiter `list` of `letterboxd/imports/`, at most 1000 prefixes, no bodies.
- One registry object `letterboxd/imports/registry.json`, at most 256 KiB and 500 archives.
- At most one candidate document per request, at most 2 MiB.
- No N+1 reads, no unbounded `list`, no ZIP access.

## Order and cursor

Lane order is `film`, `epg_observation`, `watchlist_admission`, `letterboxd_rated_candidate`. Inside a lane: `ageMs` descending (unknown age last), then `key`; candidates by archive `(registeredAt, sha)` and then `shortCode`. There is no global cross-lane sort by age.

**No list pin** ([ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) §5, [AIR-1030](https://trello.com/c/P6ww8exa)). The route reads current facts on every request. It holds neither a Limbo tuple nor the archive registry etag, answers no `stale_pin`, and ignores a `pin` sent by an older page.

**What the cursor holds.** The filter key and limit, the evaluation clock of the first page (`nowMs`, reused by every later page, so ages and dispositions cannot cross a threshold inside one walk; a new first request evaluates at the new time), the lane and the position. For the `film`, `epg_observation` and `diary_identity` lanes the position is the age and key of the last row served (oldest first, unknown age last), so rows that appear or leave between pages skip or repeat nothing after it. Inside the candidate lane it is the page archive's `sha`, the last short code and the `documentEtag` read when the cursor was minted; the admission lane keeps its authority generation.

**What is validated on each request.** The filter key and limit; for a cursor inside an archive, that the archive's document etag still equals the cursor's; for the admission lane, the authority generation (each 400 `stale_cursor`). A cursor inside the `film` or `epg_observation` lane whose facts cannot be read is refused with that 503 reason instead of ending the walk. The cursor also carries which sources the first page could read: a later page that depends on one of them and cannot read it is a retryable 503 (`observation_index_unavailable`, `diary_unavailable`, `archive_list_unavailable`, and inside the `film` lane `localization_unavailable` or `metadata_unavailable`), as is a ledger that cannot be read for a cursor inside the admission lane, its start included (`admission_unavailable`), and a candidate document that cannot be read in the middle of it (`archive_unavailable`). The page keeps its rows and cursor, shows the reason and repeats the same page on request; the group page shows an unread observation index as a failed read, never as an empty queue. The page drops a repeated row key.

**A to B transition.** When archive A is exhausted the next cursor names B with no `documentEtag`; B's document is read fresh at that request and its etag is recorded in the following cursor. B's etag differing from any earlier value is not a change: it is a different document.

**What is not detectable.** A change to A after the reader moved to B is detected only through the registry etag, because the existing writers update the registry after their primary write. If the registry update has not landed, the change is not detected and the pages already served keep their per-archive version. The response therefore states `snapshot: "per_archive"` and each candidate page names its `documentEtag`; it never claims one global snapshot. A caller that needs a fresh view starts again without a cursor.

## Authority

| Data | Owner | Role here |
| --- | --- | --- |
| Canonical Film, `film_rated_admission` | D1 | Read; the only confirmation of a candidate's Film link |
| Discovery observations and decisions | D1 | Read through the existing reader |
| Unverified `rated-candidates.json` | R2, compare-and-swap at marker `r2`; a D1 Ratings document at marker `d1` ([ADR 0222](../../adr/0222-letterboxd-import-coordination-documents-in-d1.md)) | Read, one archive per request |
| `letterboxd/admissions/verified-films.json` | R2 receipt | Evidence only; never confirms a link |
| `letterboxd/imports/registry.json` | leftover derived R2 projection | No live writer. At marker `d1` it is neither written nor read as authority: the archive list and the candidate documents come from D1. A leftover object is historical until a separately authorized deletion |

## Owner page

`/admin/identity` is its own owner page and its own tab, «Идентификация», of the admin navigation (between «Лимб» and «Постеры»), titled «Единая очередь идентификации». It is not part of `/admin/limb`: that page holds only the Limbo queue, and the two pages are two documents with two scripts (`/admin-limbo.js`, `/admin-identity.js`), so opening either starts only its own read and sends nothing to the other's route. The page is read-only: its only request is `GET /api/admin/identity-work`, it posts nothing, starts no import, identity step, backfill or restore, and stores nothing in the browser. Source: [`public/admin-identity.html`](../../../public/admin-identity.html), [`src/admin/identity-work-client.js`](../../../src/admin/identity-work-client.js) (the GET client), [`src/admin/identity-work-view.js`](../../../src/admin/identity-work-view.js) (pure HTML) and [`public/admin-identity-work.js`](../../../public/admin-identity-work.js) (controller); tests: [`tests/admin-identity-work-page.mjs`](../../../tests/admin-identity-work-page.mjs) and, on the served assets of the built Worker, [`tests/admin-limb-startup.mjs`](../../../tests/admin-limb-startup.mjs).

- Controls: type, state (`disposition`), a search box (`q`, applied by the server inside the page's own source), «показывать и решённые» (disabled while a state is chosen, because a state filter already decides about resolved rows), apply, reset, refresh. The default list is unresolved.
- Rows are grouped under a heading per lane in the order the server returns them. Each row shows its disposition, the source's own status and reason, age, provenance and last progress. A Film link appears only for a row whose `film` carries proof; otherwise the row says the Film is not confirmed. Observed hints are listed as unproven and never as a link.
- «Показать ещё» continues from `nextCursor` and drops a repeated row key. A page can be short or empty while `nextCursor` is set; the page then says the queue has not ended. A `stale_cursor` keeps the shown rows on screen under a banner that says they are not current and offers a reload from the first page.
- A new first page (apply, reset, refresh, reload) clears the previous query's rows, coverage and cursor before it reads, so a failed first read shows nothing of the old list as current and sends no old cursor. A failed or stale list hides «Показать ещё»; retry and reload start from the first page.
- Coverage is in a closed panel under the verdict: per-lane state for Film and EPG, and for Letterboxd the enumeration, the registry-estimated counts (labelled as an estimate with its time, never as verified, and scoped to the archives the registry holds; archives outside it are named as unknown). An absent, unreadable or invalid registry shows no counts at all, never zeros and the page archive's own state. The page never states that the candidate lane is complete or that no work exists.

## Group entry link

The heading of `/admin/identity` carries a permanent link «Открыть групповую идентификацию» to `/admin/identity/group` (a plain anchor, not part of the queue read). The group page reads this queue itself, `type=epg_observation`, `limit=10`, as a bounded and partial worklist; that read adds no parameter or field to the route. A row with `film.tmdbId` carries a link to `/admin/identity/group?tmdbId=<digits>` ([ADR 0181](../../adr/0181-owner-confirmed-group-assign-of-selected-observations.md)). The link is navigation only: the queue route stays read-only and no group candidate is read by the queue.

## Registry

`letterboxd/imports/registry.json` was a derived, droppable projection: `{schemaVersion: 1, updatedAt, archives: {<sha>: {registeredAt, generatedAt, counts: {pending, admitting, needs_review, verified, removed}, documentEtag, revision, summarizedAt}}}`, at most 256 KiB and 500 archives. Candidate writers no longer update it (ADR 0246 G5). A leftover object is historical evidence until a separately authorized deletion; runtime does not prune it. Candidate documents still carry a `revision` that rises by one inside the compare-and-swap that writes them. The pure registry rules remain in `LetterboxdImportRegistry` for leftover reads at marker `r2` and for tests. Rules that still apply to a leftover object:

- A leftover registry that is unreadable or of another schema is left untouched and reported by the read (`registry_unreadable`, `registry_invalid`, `registry_oversized`).
- At marker `d1` the inventory lists D1 archives and does not treat the leftover object as authority.
- Physical deletion is a separate owner GO.

## Implementation notes and limits

- Archives that are present in the listing but not in the registry are paged **after** the registered ones, each labelled `indexed: false`; they are counted in `enumeration.unindexed` and are never reported as an empty queue. With no registry object at all every listed archive is paged this way, ordered by hash.
- An archive filter accepts any 64-hex hash; an archive with no candidate document reports `page.state: absent`.
- A page reads at most one candidate document, so a page can be shorter than `limit` (or empty) while `nextCursor` names the next archive. A caller continues until `nextCursor` is `null`.
- A page that the Film and Discovery lanes fill exactly hands over to the candidate lane with a cursor and reads no candidate document in that request.
- Film rows group every Limbo issue of one Film into one row (`source.issues`); the Discovery observation row carries no `film` because the Limbo reader holds no canonical movie proof for it. A `tmdb_tv` claim is never a Film link.
- Admission proof is one `SELECT ... FROM film_rated_admission WHERE archive_sha256 = ? LIMIT 5001` per request, and only when the page archive holds a `verified` candidate. More than 5000 rows, or a failed read, makes the proof `unavailable`: such rows are `waiting` with reason `admission_unreadable`, never `resolved` and never `admission_unconfirmed`.
- A candidate with state `pending` or `admitting` in an archive whose checkpoint is stopped is `blocked` with the stop code as `reason`; a `needs_review` row is `retryable` when its reason is one the identity step can retry, otherwise `needs_owner_review`.
- If the Limbo evaluation cannot be loaded the Film and EPG lanes report `unavailable` with the reason and the candidate lane is still served.
- A query for only the candidate lane does not load the Limbo facts; a query for only Film or EPG rows does not list or read the candidate store.

## Response

```json
{
  "snapshot": {"sources": ["letterboxd/imports/registry.json", "..."], "evaluatedAt": "2026-11-18T12:00:00.000Z", "scope": "per_archive"},
  "type": null, "disposition": null, "include": null, "archive": null, "q": null, "limit": 25,
  "rows": [{"key": "lbc:<sha>:Aa1", "type": "letterboxd_rated_candidate", "status": "needs_review", "reason": "tmdb_fetch_failed", "disposition": "retryable", "title": "Film", "year": 2001, "shortCode": "Aa1", "archiveSha256": "<sha>", "provenance": [{"source": "letterboxd_archive", "ref": "<sha>"}, {"source": "archive_chunk", "ref": "0"}], "observedAt": "...", "lastProgressAt": "...", "ageMs": 864000000, "film": null, "observedHints": [], "source": {"chunk": 0, "rating": 4, "enrichment": null, "retryOf": null, "historicalTmdb": null, "stopped": false}}],
  "nextCursor": null,
  "coverage": {
    "film": {"state": "partial", "observed": 2},
    "epg_observation": {"state": "partial", "observed": 1, "index": {"available": true}},
    "letterboxd_rated_candidate": {
      "enumeration": {"state": "partial", "reason": "unindexed_archives", "registered": 1, "listed": 2, "unindexed": 1, "unindexedArchives": ["<sha>"], "registryOrphans": 0, "orphanArchives": []},
      "counts": {"basis": "registry_estimate", "summarizedAt": "...", "state": "estimate", "byStatus": {"pending": 1, "admitting": 0, "needs_review": 1, "verified": 0, "removed": 0}},
      "page": {"archiveSha256": "<sha>", "state": "read_whole", "reason": null, "documentEtag": "...", "indexed": true, "admissions": "not_needed"},
      "snapshot": "per_archive", "selected": null
    }
  },
  "vocabulary": {"types": ["film", "epg_observation", "watchlist_admission", "letterboxd_rated_candidate"], "dispositions": ["retryable", "blocked", "needs_owner_review", "waiting", "resolved"]}
}
```

A lane that the query excluded has no `coverage` entry. `page.state` is `read_whole`, `registry_stale`, `oversized`, `unreadable`, `absent` or `not_read`. `enumeration.state` is `complete`, `partial` or `unknown` (listing unavailable). Errors: 400 `unknown_type`, `unknown_disposition`, `unknown_include`, `invalid_archive`, `invalid_query`, `invalid_limit`, `stale_cursor`; 405 for a method other than `GET`; 503 as above for a cursor inside a lane that cannot be read. The `epg_observation` lane is `unavailable` with `reason: index_stale` and `index.reasons: ['generation_moved']` when the observation index answered `stale` without a manifest (the D1 generation moved during the read); it is never `partial` with a count of zero, and the `film` and `letterboxd_rated_candidate` lanes still answer.

## Performance bounds

The Film and EPG lanes read what `GET /api/admin/limbo` reads, and each request loads those sources itself; the two owner pages are separate pages, so one page never has both reads in flight (a second tab or another client still can). The observation index reads at most 3,000 observations and, by one further statement, all their shows (AIR-1030).

| Bound | Value |
| --- | --- |
| Delimiter `list` per request | 1, at most 1000 prefixes, no bodies |
| Registry object | 1 `get`, at most 256 KiB and 500 archives |
| Candidate document | 1 `head` and at most 1 `get`, at most 2 MiB; a larger one is judged from `head` and never read |
| D1 | at most 1 `SELECT` of `film_rated_admission` for the page archive, `LIMIT 5001`, none without a `verified` candidate; the Limbo lanes read what the Limbo route reads |
| Rows per page | `limit` 1 to 25 |
| Cursor | at most 6000 characters |
| Outbound calls, writes, ZIP access | none |

Measured production sizes are in the [dated measurement](../../evidence/letterboxd/identity-work-inventory-measurement-2026-11-18.md).

## Synthetic cases the implementation must satisfy

| Case | Required result |
| --- | --- |
| Two archives with the same short code | Two rows (`lbc:<shaA>:x`, `lbc:<shaB>:x`); no merge. Each carries a `same_short_code` observed hint only when both rows are in the same response; otherwise no hint, which means "not observed" |
| Remake with the same title and year | Two rows; the candidate's own `same_title_year` reason; no `film`, no cross-link |
| EPG observation and a candidate for one not yet proven movie | Two rows. A `title_year_match` hint appears only when both rows are in the same response and is untrusted; no `film`, no Film created |
| `tmdb_tv` id on an observation | The claim stays `tmdb_tv`; it is not counted as `tmdb`; no `film` |
| `film_rated_admission` row with the same `source_code` but another `archive_sha256` | Does not confirm the candidate: `needs_owner_review`, `reason: admission_unconfirmed`; the typed movie identity must also match |
| Candidate `verified` with a `film_rated_admission` row matching `archive_sha256`, `source_code` and a movie `tmdb` | `disposition: resolved`, trusted `film`, absent from the default list, `provenance` kept; the Film row appears only if the Film is itself stalled |
| Candidate `verified` without a D1 admission row | `needs_owner_review`, `reason: admission_unconfirmed`; the historical receipt does not confirm it |
| Candidate `needs_review` or retryable | Own `status` and `reason`; `disposition` from the table; no action started |
| Archive with receipts but not in the registry | Counted in `enumeration.unindexed`; enumeration is `partial`, never empty |
| Registry row whose prefix is not listed | Counted in `enumeration.registryOrphans`; shown; enumeration `partial` |
| Candidate document unreadable or over 2 MiB | `page.state` is `unreadable` or `oversized`; no rows are invented for that archive |
| Listing truncated at 1000 prefixes | `enumeration.state: partial`, `listing_truncated` |
| Candidate document of the page archive changed between pages | 400 `stale_cursor` |
| Registry changed after A was served, reader now on B | The walk continues |
| Archive A mutated after the reader moved to B, registry not yet updated | Not detected; B's page is internally consistent, the response says `snapshot: per_archive`; a restart reads A anew |
| Films or observations change between pages | No refusal; the next page starts after the last row served |
| Registry estimate says 0 pending, enumeration complete | Reported as an estimate with `summarizedAt`; never as "no work" |
| Double receipt for one short code in one archive | One row, key `(archiveSha256, shortCode)` |

## The Watchlist admission lane

`watchlist_admission` lists the durable ledger of Letterboxd ids that still need a Film (`watchlist_admission_pending`, [ADR 0186](../../adr/0186-letterboxd-sync-and-independent-watchlist-authority.md)), one row per id, read from D1 and joined to the first-seen snapshot for the title, year and age. Key `wla:<lid>`; `shortCode` is the Letterboxd id; `status` is the ledger state; `reason` is the last bounded reason code.

| Ledger state | `disposition` |
| --- | --- |
| `terminal` (the attempt cap of the shared check, or `owner_dismissed`; rows written before AIR-599 may carry `age_exceeded`) | `needs_owner_review` |
| `pending` with a retry time in the future | `waiting` |
| `pending`, due | `retryable` |
| `resolved`, `superseded` | `resolved` (shown only with `include=resolved`) |

**[ADR 0264](../../adr/0264-lid-first-pending-survives-leave-and-watchlist-add-keeps-personal-enrichment.md) (AIR-974):** leave no longer writes `superseded` on this ledger. The admission step reopens historical leave-superseded rows as `pending` (bounded under the pending cap). Leftover `superseded` rows stay `history` until reopened.

**The filter is part of the SQL, before any page limit.** The requested `disposition` and `include` become one source filter (`owner_review`, `waiting`, `retryable`, `history`, `open` or `all`; `blocked` names no ledger state and yields no rows), so a work list is complete however many historical `resolved`/`superseded` rows (which have no cap) precede a row. The lane is paged by **keyset** over `(first-seen version, lid)`: the cursor carries the position of the last row read and the **Watchlist authority generation** of the page that minted it, and a cursor from another generation is `stale_cursor`. A page may hold fewer rows than the limit only because the title search (`q`) is applied to the page read; the cursor still continues, so nothing is skipped and nothing repeats while rows change between pages.

The row never carries a `film` link: identity stays a Film fact. `coverage.watchlist_admission` is `complete` (this was the last page), `partial` with reason `more_pages` (another page exists; the answer carries `nextCursor`) or `unavailable` with a reason (tables absent or the repository unreadable), never an empty queue. The route writes nothing.

Since AIR-599 ([ADR 0207 decision 4b](../../adr/0207-letterboxd-admissions-coordinated-in-d1-only.md)) each ledger row's `source` also carries `class` (the classifier of the shared check for a pending row's last reason, `needs_owner_review` for a terminal one), `streak` (the transport streak of the shared Diary entry, when one exists) and `revision` (`state`, `attempts`, `updatedAt`: the compare-and-swap token of the owner action).

## The Diary identity lane (AIR-599)

`diary_identity` lists the shared Letterboxd check document (`letterboxd/facts/scans/diary-identity.json`: the entries and its bounded backlog), read only, in queue order (oldest `queuedAt` first). It is an in-memory lane paged by index like `film`. Keys: `did:<lid>` for an entry, `dbl:<lid>` for a backlog id (an id with an entry is shown once). `source` carries `attempts`, `streak`, `nextRetryAt`, `class`, `slug`, `route`, `checkId`, `requeued` and `queuedAt`.

| Entry | `disposition` |
| --- | --- |
| `owner_dismissed` | `resolved` (only with `include=resolved`) |
| attempts at the cap (6) | `needs_owner_review` |
| due (`nextAttemptAt` past or absent) | `retryable` |
| backed off | `waiting` |
| backlog id (reason `diary_cap`) | `waiting` |

`coverage.diary_identity` is `{state: 'complete', version, backlogVersion, entries, backlog, cap, backlogCap}` (the backlog is part of the same document: both versions are its one stored version, the compare-and-swap token of the owner action) or `{state: 'unavailable', reason}`. The owner page shows each ledger and Diary row's class, attempts, transport streak and next check, and the lane's fill. The owner `requeue` and `dismiss` are the separate route [`POST /api/admin/identity-work/owner-action`](../api/admin.md#owner-requeue-and-dismiss-of-the-shared-letterboxd-check-post-apiadminidentity-workowner-action); this `GET` stays read-only.
