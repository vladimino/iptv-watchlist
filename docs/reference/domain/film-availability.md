# Film availability lifecycle

Contract of [ADR 0114](../../adr/0114-film-availability-lifecycle.md) (Accepted; the owner decisions behind it are recorded in the ADR). One pure function, `filmAvailability(shows, now, {runtimeMinutes})` in `src/domain/film-availability.js`, says what a **film** offers at an instant. The same source runs in the Worker (bundle name `FilmAvailability`) and in the browser (`/film-availability.js`, loaded before `app.js`). It reads only the shows it is given: no storage, network, clock or time zone, and it changes nothing.

IPTV is used to choose a film from the archive (catch-up), not to watch linear television.

## States

| State | Word | Condition |
| --- | --- | --- |
| `available` | «Доступно» | Some show has **ended** and is still inside the 72-hour catch-up (`end <= now` and `start + 72 h > now`) |
| `soon` | «Скоро» | No such show, and a show is **on air now** (`start <= now < end`) or **starts in the next 24 hours** (`now < start < now + 24 h`) |
| `unavailable` | «Недоступно» | Neither |

- **Archive wins.** If a ready recording exists the state is `available`, whatever is on air or ahead. A repeat or a show on air is only additional information (`nextStart`, `onAir`). `available` and `soon` never hold together.
- **A show on air is not an archive.** The film turns `available` at the **effective end** of the show, with no further delay. For `soon`, `appearsAt` is the earliest effective **end** among the candidates (the show on air, and shows starting inside the next 24 hours), never a start. It is a **schedule-based calculation** (the EPG end, or start + film runtime), not verified availability of a recording at the provider: no provider probe, no buffer and no advertising heuristic are used, and a client must not present it as a guarantee.
- **Elapsed time, not calendar days.** `+24 h` and `72 h` are millisecond arithmetic, so a 23-hour or 25-hour day (DST) and a call at 23:50 Madrid behave like any other instant. A show exactly 24 hours ahead is outside; one millisecond inside is `soon`.
- **The catch-up is 72 elapsed hours counted from the START of a show** (an owner decision, see the ADR). At exactly `start + 72 h` the recording is gone; the end of the window of the latest ready show is `archiveUntil`.
- **Only the given shows count.** The 168-hour retention of stored shows is storage, not a product horizon: a show later than 24 hours ahead is not read as `soon`, and holding more shows than the product windows never changes the answer.

## The effective end of a show

The end that every rule above uses is the **effective end**:

1. the EPG `end` when it is a time after the `start`;
2. otherwise `start + runtime × 60 000 ms` when the film has a finite positive `runtime` in minutes (`options.runtimeMinutes` of the helper; the catalog consumers pass `film.runtime`). The owner accepts the minor divergence between the film runtime and the broadcast duration; there is no buffer, no advertising heuristic and no provider probe;
3. otherwise the end is **unknown and never invented**.

| Show | Effect |
| --- | --- |
| started, effective end unknown | `unknown`: **ignored**, neither a ready recording nor a promised one; it cannot make a film `available` |
| future (inside 24 h), effective end unknown | the film is `soon`; `appearsAt` is the earliest known end among the other candidates or `null`; `appearsAtKnown` is `false`, so no exact hour is promised |
| future (inside 24 h), effective end known | `soon`, `appearsAt` = that end, `appearsAtKnown: true`; `appearsAtEstimated` is `true` when the earliest end was derived from the runtime and `false` when the EPG gave it |

A show without a usable `start` is ignored. A `now` that is not a finite number gives `unavailable`. The end instant itself already belongs to the archive (`end > now` is on air, `end <= now` is ready).

## Result

| Field | Meaning |
| --- | --- |
| `state`, `label` | `available` / `soon` / `unavailable` and its word |
| `appearsAt` | `soon` only: the earliest known **effective** end among the candidates (scheduled or estimated), milliseconds; `null` otherwise or when no end is known. Not a promise that the provider's recording is ready then |
| `appearsAtKnown` | `soon` only: `true` when every candidate has an effective end; `false` means do not promise an hour; `null` otherwise |
| `appearsAtEstimated` | `soon` with a known `appearsAt` only: `true` when that earliest end came from the film runtime, `false` when the EPG gave it; `null` otherwise |
| `archiveUntil` | `available` only: the latest start of a ready show + 72 h, milliseconds |
| `archiveShow` | `available` only: `{start, end}` of that show (helper only; not in the API field) |
| `onAir` | A show is on air now. It does not make the film available |
| `nextStart` | The first start later than `now` among the given shows (helper only; the API keeps its own `nextStart`) |

`showPhase(show, now, {runtimeMinutes})` gives the phase of one show: `future` (not started), `on_air` (started, before the effective end), `archive` (ended, still inside the start-based 72 hours), `expired` (ended, past the catch-up), `unknown` (started and no valid end can be determined) or `invalid` (no usable start). A show that has not started is `future` whether or not its end is known.

## Relation to the catalog fields

`GET /api/catalog/available` and `GET /api/catalog/film/<id>` take **all** their availability fields from this helper ([catalog API](../api/catalog.md)), so they cannot contradict each other:

| Field | Value |
| --- | --- |
| `availability` | `{state, label, appearsAt, appearsAtKnown, appearsAtEstimated, archiveUntil, onAir}` |
| `availableNow` | `availability.state === 'available'`: a ready recording exists. A show on air is **not** one |
| `shows[].status` | The five phases above: `future`, `on_air`, `archive`, `expired`, `unknown` |
| `shows[].effectiveEnd` | The effective end in milliseconds (the EPG `end`, else start + runtime), or `null`. `shows[].end` is the EPG value or `null` |
| `availableUntil` | `availability.archiveUntil` as an ISO time when the film is `available`, else `null` (nothing to watch now). A repeat never extends it |
| `nextStart` | The earliest returned show that has not started |

The list order of `GET /api/catalog/available` and the choice between two ids of one identity use an internal key (latest returned start + 72 h), not a response field. A client must read `availability` and the five statuses; the in-repo clients (`public/app.js`) do not read these catalog fields. The ADR records how these fields changed meaning and the compatibility impact. `predictionPriority`'s own `availableNow`/`availableUntil` (hot processing, `src/enrichment.js`), the stored watchlist `availableUntil` (`src/sources.js`, `src/domain/film-person.js`) and the browser's own availability functions are **not changed** by this lifecycle: hot-processing eligibility and the horizon stay as they are, and its internal priority signals are not user-visible archive readiness. The main period selector and the shortlist already read the helper ([programme filters](programme-filters.md)); the film page show layout moves to it in later UI work.

Tests: `tests/film-availability.mjs` (a table of transitions, 23:50 Madrid, both DST nights, exact end and 72-hour boundaries, the runtime fallback future → on air → archive → expired, unknown without end and runtime, windows, and a seeded sweep of invariants) and the catalog tests (`tests/catalog-available.mjs`, `tests/catalog-film.mjs`: both endpoints reuse the one helper, all five show statuses, `availableNow` consistency).

## Browser consumers

- **Film page «Показы» block.** `filmAvailability(film)` in `public/app.js` calls `filmAvail` for the film state and `FilmAvailability.showPhase(show, now, {runtimeMinutes: film.runtime})` for each listed show, over the same shows it lists (`availableShows`, the programme window). Rows are grouped `archive`, then on air and `unknown`, then `future`. An `unknown` row says «Окончание неизвестно» and is not counted as a recording or a promise; a row on air names its effective end; a row with a ready archive names its own start-based deadline when several are listed. The film-level line says «Архив доступен до» (`archiveUntil`) for `available`, the expected end of the show (`appearsAt`, flagged as estimated when it came from the runtime) for `soon`, and nothing it cannot know otherwise. «Последний шанс» is derived from `archiveUntil` only, never from a repeat. The block adds no request and no second hourglass; it is re-rendered by the same clock tick as the poster badge.

## Accepted target: read by `film.id` ([ADR 0248](../../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md), Accepted; E1a delivered offline and inert, nothing else is implemented)

The states, windows and effective end above do not change. The proposal changes only how the shows reach the function: each show row of the pinned published generation gets typed source references and a nullable `canonical_film_id` attached with the row by the identity resolver itself (late attachment is Discovery's, owner decision D-A of ADR 0248) (initial attachment only, never unbound or reassigned automatically; a stale association is excluded for every consumer until the existing identity correction route moves it), and one coherent read returns, per `film.id` (resolved to its survivor), the **known** shows and the lifecycle computed from them, with `coverage` `known_only` or `incomplete` (unattached, stale or reference-less rows, or a cap exhausted and typed `partial`). It never returns a Film-level "absent" and is not the ADR 0232 proof of "assigned or positively absent", which stays on the addressed candidate path. A filter or sort over availability is driven by the pinned run's rows in `[now − 72 h, now + 24 h)` grouped by the resolved survivor; Films with no known show or an `incomplete` coverage have no value and follow the valued Films in `film_id` order; a negation returns Films not known to be in the set and never claims they are proven unavailable; the cursor keeps the first page's instant. The Predictions Hot priority (rank, `expiresInMs`, the 36-hour carry) is a separate function of the same rows. Until the ADR is Accepted and delivered, the current readers (the Film aggregate's key bridge, the Worker's TMDB map) are the contract.

**Actual versus target after AIR-846 (E1a).** The additive columns (`source_lid`, `source_tmdb`, `canonical_film_id` on `published_epg_show`; `source_lid`, `source_tmdb` on `published_epg_stage_row`) and the four partial indexes exist in `migrations/staged/availability-source-refs.sql` (unnumbered, staged under the schema delivery gate), which is **not applied** anywhere. The publisher and Discovery's slot insert can record the typed references, but only while the temporary Worker setting `AVAILABILITY_SOURCE_REFS` is `on` **and** the columns are present; the default is off and a deploy sets nothing. `canonical_film_id` is written only by E1b (next paragraph), no reader reads a new column, and the ADR 0114 semantics and every API field are unchanged. Binding is E1b and the by-film read is E2; until then the legacy-key bridges above remain the only readers. Details: [schema contract](../data/d1-schema.md#availability-typed-source-references-air-846-e1a-numbered-migration-0069-provisional-inert-not-applied). The E2 schema-apply candidate (AIR-850) is prepared offline as a provisional numbered operator package and remains unapplied until the Controller admits it ([apply runbook](../../runbooks/availability-source-refs-apply.md)); the preparation changes no reader.

**Actual versus target after AIR-848 (E1b, inert).** Under the same setting-and-columns predicate the show rows are bound to a canonical `film.id` at write time by the shared Film aggregate resolver (`resolveFilmIdentityBatch` with `pairVeto`, module `src/availability-binding.js`). A row whose lid and TMDB id both resolve to the **same** survivor gets `canonical_film_id = survivor`; any other verdict (not found, retired, conflict, unsettled, disagreement, an unavailable resolver, a Film/Person marker that is not open) leaves it `NULL` (never attached) and aborts nothing. The attachment is guarded **inside the write statement** by the SQL twin of the resolver verdict: the captured read-set must still be exactly what the resolver read (per category the count of the captured keys equals the captured count and every captured row exists with all its columns, plus the claim-ledger fingerprint), so a claim that moved from Film A to Film B, or a ledger-only veto, between resolve and write writes `NULL` instead of a stale Film. Three writers share the module: the EPG publish copy (one `INSERT ... SELECT` per plan with `CASE WHEN guard THEN survivor ELSE NULL`, plus a remainder statement; a plan that cannot be built or a non-fence failure republishes the generation unattached), Discovery's guarded slot insert and replay (on the active path eligibility is the shared resolver's verdict alone, [ADR 0248](../../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md) decisions 3 and 4: a verified decision is assignable when its references resolve to one canonical Film, a member or a current catalog admission is not an alternative authority, and the legacy Film-record test remains only on the off / absent-schema / absent-module path; the stored row keeps the legacy storage key, the member Letterboxd id or `tmdb_<n>`, never the decision's own film id when that is neither; slot, hash, generation, lease and fence are unchanged; the guard decides only the attachment, inside `CASE`, never the `WHERE`, so a claim that moves between resolution and write writes the row with `NULL` instead of losing the slot, and one Film admitted from a programme member, a catalog admission or another source gets the same survivor), and the **binder** of the Discovery cheap pass, which only moves `NULL` to a survivor (`UPDATE ... SET canonical_film_id=? WHERE canonical_film_id IS NULL`) on the pinned run, by keyset over the partial unbound indexes; it never reassigns, never unbinds, creates no Film and adds no scheduler or admission-to-EPG write; its cursor (`bindAfter`) and lap clock (`bindLapAt`) live in the run's Discovery status and are carried forward unchanged by a chunk that skips it or whose guarded call was refused. No reader reads `canonical_film_id` yet (E1c, AIR-849) and no numbered migration is added. Off, an absent schema and an absent binding module are byte for byte the E1a behaviour. Every plan is bounded by its exact UTF-8 byte length and every submitted statement by its actual size (SQL plus parameters, `ATTACH_STATEMENT_BYTES`); a tuple that cannot fit alone is left unattached and never sent. Plan sizes and statement budgets (`ATTACH_STATEMENT_BUDGET`, `ATTACH_INPUTS_PER_CALL`, `ATTACH_PLAN_BYTES`, `BIND_PAGE`) are provisional engineering values, not product constraints.
