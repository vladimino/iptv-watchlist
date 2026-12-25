# ADR 0271: A «Персоналии» catalog and permanent role-neutral Person pages over the shared canonical Person readers, computed counters, and typed unknown states

**Status:** Accepted  
**Original decision date:** 2026-12-22 (Product Owner, Europe/Madrid). Selected option: **the record as written**, accepted at design HEAD `eca2946843e5648f12b16b147d2646ee3067b2dc`, including the narrow amendment of ADR 0236 decision 8  
**Recorded at:** 2026-12-22, from `main` `50de2ab6`  
**Approval source:** [Product Owner decision recorded by the Controller, 2026-12-22](https://github.com/vladimino/iptv-watchlist/pull/1872#issuecomment-7941082549)  
**Amendment:** 2026-12-22, how the programme set is read and when it is complete (section 7 Bounds, Uncertainty; see "Amendment 2026-12-22"). Status remains **Accepted**; the original approval above is unchanged.  
**Amendment approval source:** [Product Owner decision recorded by the Delivery Controller, 2026-12-22](https://github.com/vladimino/iptv-watchlist/pull/1923#issuecomment-7964423870)  
**Amendment:** 2026-12-23, the default catalog order without text is the watched count, most first (decision 2, Sorts; see "Amendment 2026-12-23"). Status remains **Accepted**.  
**Amendment 2026-12-23 approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2004#issuecomment-7995072663)  
**Amendment:** 2026-12-23, the main navigation and the name of the section (see "Amendment 2026-12-23: main navigation"). Status remains **Accepted**.  
**Navigation amendment approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2016#issuecomment-7996441433)  
**Amendment:** 2026-12-24, the Film page cast (section 5 and decision 4; see "Amendment 2026-12-24: Film page cast"). Status remains **Accepted**.  
**Cast amendment approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2143#issuecomment-8034881746)  
**Amendment:** 2026-12-25, filter lists, URL and API parameters and interface design moved out of this record at the owner's request (see "Amendment 2026-12-25"). Status remains **Accepted**.  
**Amendment 2026-12-25 approval source:** [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2222#issuecomment-8051571795)  
**Related work:** [AIR-1001](https://trello.com/c/4kZccJ4o) (P1, this record); AIR-997 to AIR-1000 (P2 to P5); [AIR-982](https://trello.com/c/vgbkePXK) (shared index and reader). Builds on [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md), [ADR 0242](0242-native-person-key-is-role-neutral-identity.md), [ADR 0243](0243-canonical-film-search-and-read-contract.md) and [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md)  
**Supersedes:** None  
**Superseded by:** None  
**Amends:** ADR 0236 decision 8, only its "no new pages" clause for portraits. **Extends:** ADR 0270, which keeps a public Person page out of its scope

## Context

The Product Owner decided on 22 December 2026 (decision 9) and accepted the record as a whole the same day.

Canonical Persons (ADR 0236) are visible only as names on a film card, where a click filters the programme. ADR 0270 gives Admin a search and detail over the shared reader but explicitly excludes a public page. The owner needs a catalog of every admitted Person and a permanent page per Person. Nothing here says what runs in production.

## Decision

### 1. Population and identity

- The catalog and its search hold **every admitted Person with a usable name**: the ADR 0270 searchable collection (at least one member record, not a redirect source) without the Persons the index marks `unnamed` (no preferred and no original name). Unnamed Persons are **hidden**: no search result (also not by identifier) and no share of any `total`. Films, programme membership and a portrait are not conditions. Admin search (ADR 0270) is unchanged. P2 must show that `unnamed` and the reader's display-name rule agree.
- A Person has one permanent role-neutral page and read. All routes stay behind the existing Access protection.
- A retired Person id resolves through `person_redirect`: the API answers `redirected` with the survivor, the document answers a temporary redirect (`302`, because an exact merge undo may restore the id). `absent` is a `404`; `unavailable` is a `200` that says so. Unknown is never absence.
- A direct link or redirect to an unnamed Person still answers `found`: the Person exists, so it is not reported absent. No catalog, search or credit link leads there.
- A name is never used to guess an identity: a credit without a canonical Person id has no Person link.

### 2. Catalog and filmography reads

The accepted filters, sorts, URL and API parameters are the contract of the [catalog API](../reference/api/catalog.md#person-catalog-reads-accepted-target-air-1001) and [programme filters](../reference/domain/programme-filters.md). This record fixes the principles they follow.

- **Search** is the ADR 0270 search (same index, reader and matching). No second index, no scan fallback. An unbuilt index is a typed `503`.
- **Presence.** A presence filter means "at least one film of this Person, in **any** role, has the fact"; different filters may be satisfied by different films, and they combine with AND. A role restriction is independent: it never narrows which credits the presence filters or counters read. Counters describe the Person and do not change with filters.
- **Watched.** A film is watched when its watched fact is `true` **or** it has a stored rating (ADR 0246 §5 `consumed`, presentation only: a rating still never produces a `watched = true` fact). A missing fact is never counted as "unwatched", so a watched counter is a lower bound.
- **Order of operations.** Filters and sort apply to the whole matching set **before** `LIMIT`; a count order never sorts a partial set and answers a typed `sort_unavailable` instead. The keyset cursor is bound to the query and to the Person authority generation; it is a live keyset, not a snapshot. Text search keeps the reader's work bound, so a page may be short and still carry `next`.
- **Filmography** is complete and reverse: one row per canonical Film with all of the Person's roles, reachable to the last film with no hidden cap.
- **Current programme** is exactly the «Все показы» set of [programme filters](../reference/domain/programme-filters.md): films in ADR 0114 state `available` or `soon`, over all channels. The state comes only from `filmAvailability` (`src/domain/film-availability.js`), including its effective-end rule; no SQL copy of it. For a filter to apply before `LIMIT`, the Worker first reads the whole pinned window once through the existing `readAvailabilityWindow` (`src/availability-reader.js`) and drives the person query or filmography with the resulting id set.

### 3. Film detail credits

The People block of a Film reads the credits of the existing Film detail read (no second request; programme and Watchlist payloads do not grow), bounded by the existing canonical read of 200 credits per role (`CAST_CAP`), with typed partial, empty and unavailable states. A GET makes no provider call.

### 6. Unknown semantics

A count that cannot be read is `null` («нет данных»), never `0`; a known zero is `0`. A presence filter or count sort whose authority cannot be read is a typed refusal of **that** request, never an empty list. When programme coverage is incomplete (including a truncated window), the answer says `incomplete`; absence of a mark is not proof of absence.

### 7. Read and API composition

The public reads are the Person list, the Person header, the Person filmography and the existing Film detail read (additively within `film-detail/1`); their routes, parameters and shapes are in the [catalog API](../reference/api/catalog.md#person-catalog-reads-accepted-target-air-1001).

- All reads are GET/HEAD with no writes (ADR 0107), join the `tests/get-write-audit.mjs` corpus, and make no provider call.
- One reader per fact: Person search and S7 reader (extended with the year order and the filters, not copied), canonical Film titles, personal facts, prediction facade, Watchlist authority, the availability window and by-film readers.
- **Bounds.** Credit work is bounded by one pass over the credit index for a count sort, or one pass over the credits of the films in each presence filter, plus the sort index for the total. For each returned or candidate Person, counters and role or presence probes read only that Person's credits; a Person detail reads only that Person's credits; no scan of Film or programme documents. The programme set is read by `readAvailabilityWindow` as one D1 batch over the pinned run, at most 40,000 rows per statement; above that the filter is unavailable. It is `complete` only when the run is marked replayed and no window row is unattached or refused and no run row is reference-less. *Amended 2026-12-22; see the Amendment.*
- **No new persisted counter, projection, table, index or migration.** Counters and filters are computed. In the [offline feasibility measurement](../evidence/film-person/air-1001-person-catalog-query-feasibility-2026-12-22.md) the costliest measured first page (watched-count sort plus total) reads about 488k rows. The measurement does not include the identity resolution of the availability reader, hydration or text search. A persisted count may be proposed only with live evidence that a catalog read exceeds 1 s at p95, as an amendment of this record with an owner for its consistency.

### 8. Delivery split and the AIR-982 boundary

| Part | Scope |
| --- | --- |
| AIR-982 (not this record) | Person term and sort index, its writers, backfill, readiness, shared search and Admin |
| P2, AIR-997 | The reads above and their typed states, redirect and cursor behaviour, filtered year-ordered filmography, the extended credits section of the Film detail read, read audit, bounds tests |
| P3, AIR-998 | `/people` UI, URL state, Back/Forward, states, the shared Person card |
| P4, AIR-999 | `/person/<id>` UI and document statuses |
| P5, AIR-1000 | Navigation entry, Film card and Film page links, separate filter control, People block over the Film detail read, its overlays and states, blank-name fix |

P2 starts on inert code but user acceptance needs, verified live: the applied and ready Person index (AIR-982), a canonical Person authority, film-keyed personal facts for watched filters and counts, the prediction route that serves `film.id`, and a film-keyed programme binding. Where one is not available the request answers its typed state; it never substitutes another store. No part of this record activates any of them.

### 9. Product Owner decisions, 22 December 2026

1. Presence filters and counters cover all roles; role is an independent filter.
2. "Current programme" is the existing definition of [programme filters](../reference/domain/programme-filters.md), neither restated nor widened.
3. People without a usable name are hidden from the catalog and search.
4. and 5. Film page cast and name rendering: interface design, moved out by the amendment of 2026-12-25.

## Amendment 2026-12-24: Film page cast

**Approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2143#issuecomment-8034881746). Interface design, moved out of this record by the amendment of 2026-12-25; see [UI and read models](../architecture/ui-and-read-models.md#film-page-people-block-air-1000). The 200-per-role read bound is unchanged.

## Alternatives considered

| Alternative | Decision |
| --- | --- |
| Persisted per-Person film and watched counters | Rejected now: computable within the measured bounds; adds writers in every credit and personal-fact path |
| Build the catalog from the programme snapshot | Rejected: excludes people outside the programme (the ADR 0270 finding) |
| A second public search index or reader | Rejected: two sources of matching truth |
| Treat a missing watched fact as unwatched, or filter only known `false` | Rejected: the first claims what is not proven, the second is nearly empty (only an owner mark writes `false`) |
| Offset pagination | Rejected: cost grows with the page and shifts under change |

## Consequences

The catalog answers without new state, at a read cost that grows linearly with credits. Count sorts are the most expensive reads. Catalog completeness and some filters depend on domains whose activation is separate.

## Recovery and migration boundary

No schema or data change. Every part ships behind ordinary code delivery and can be reverted by reverting code; so nothing is lost.

## Evidence

### Original decision

[Owner decision, 2026-12-22](https://github.com/vladimino/iptv-watchlist/pull/1872#issuecomment-7941082549).

### Implementation

None.

### Dated verification

[Offline query feasibility, 2026-12-22](../evidence/film-person/air-1001-person-catalog-query-feasibility-2026-12-22.md).

### Uncertainty

Live D1 latency, production distributions (credits per Person, watched and programme volumes) and the live state of every dependency in decision 8 are not proven. Whether `readAvailabilityWindow` serves a whole production window within its row cap and statement budget was not measured when this record was written. P2 measured it: it does not, so this record is amended rather than the definition copied (*Amendment 2026-12-22*). The live latency of the amended read is not proven.

## Follow-ups

ADR 0236 and ADR 0270 carry cross-references to this record.

## Amendment 2026-12-22: the programme set is one batch read, with typed completeness

**Approval source:** [Product Owner decision of 2026-12-22, recorded by the Delivery Controller](https://github.com/vladimino/iptv-watchlist/pull/1923#issuecomment-7964423870): Accepted. **Selected option:** read the whole programme window as one D1 batch; `filmAvailability` and the existing resolver still decide. Together with the amendment of the same date of [ADR 0248](0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md).

**Why.** On the recorded production window (14,158 rows, 6,453 stored Films) the reader this record relied on stops at its budget of 40 statements, because it captures each stored Film's identity separately. The programme filter would always answer unavailable.

**What changes.**

- *Bounds.* The programme set is read as one D1 batch over the pinned run. The caps of 5,000 rows, 50 rows per Film and the per-Film statement budget no longer apply to it. The one cap is 40,000 rows in any statement of the batch; above it the filter is `unavailable`, never a cut list.
- *Completeness.* The set is `complete` only when all of these hold: the pinned run is marked as having completed its Discovery replay ([ADR 0267](0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md)), no window row is unattached or refused, and no row of the run is without a source reference. Otherwise the Films shown are true members and the rest is not proven, so the public `programme.state` is `incomplete`.
- *Consequence accepted with the option.* One refused or unattached row anywhere in the window makes the state `incomplete`, and a run that never completes its replay stays `incomplete`. The ADR 0267 carry-over from the previous run is not applied to this set.

**What does not change.** The definition of the current programme, `filmAvailability` as its only source, the filters, sorts, counters and typed states of this record. No SQL copy of «Архив» or «Скоро».

**Alternatives rejected.** A superset of raw stored ids without the identity check (33,922 instead of 33,581 persons in the mixed test world); a per-Film check of each result (755 statements for the largest person); a limit of 50 Films; hiding the filter for now; leaving it unavailable. Measurements and their limits: [evidence](../evidence/film-person/air-997-programme-window-one-batch-2026-12-22.md).

**Not authorized by this amendment.** No migration, flag, Task or production operation.

## Amendment 2026-12-23: the default order is the watched count

**Approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2004#issuecomment-7995072663). **Decision:** the Product Owner approved in chat on 23 December 2026 changing the default order of the catalog to the number of watched films, after using that order in production.

The default order is a contract of the [catalog API](../reference/api/catalog.md#person-list-route-air-997).

**Consequences.**

- The default is a count order, but it is not a requested one. When the request names no `sort` and no `dir` and the personal authority cannot be read or moves during the read, the list is served in name order, says so (`fallbackSort`), and keeps that order through its cursor. An explicit `sort=watched` and the watched filter keep the typed refusal of decision 6.
- Cost: a count sort reads the whole set. The [offline measurement](../evidence/film-person/air-997-person-catalog-list-cost-2026-12-22.md) gives the first page 425,040 rows and 187 ms of statement time against 61,975 rows and 6 ms by name, at 57,225 named Persons; production holds more, and its latency of this read is not measured. The threshold of decision 7 (a catalog read above 1 s at p95) is unchanged.

**What does not change.** Cursors and typed states. No migration, flag or production operation.

## Amendment 2026-12-23: main navigation

**Approval source:** [PR comment](https://github.com/vladimino/iptv-watchlist/pull/2016#issuecomment-7996441433). **Decision:** Product Owner, in chat on 23 December 2026. Interface design, moved out of this record by the amendment of 2026-12-25; see [main navigation](../architecture/ui-and-read-models.md#main-navigation).

## Amendment 2026-12-25: filter lists and interface design moved out

**Status:** Accepted. **Date:** 2026-12-25. **Approval source:** [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2222#issuecomment-8051571795). **Work:** AIR-1137.

At the owner's request this record keeps architecture only. The filter and sort lists and the URL and API parameters are maintained in the [catalog API](../reference/api/catalog.md#person-catalog-reads-accepted-target-air-1001) and [programme filters](../reference/domain/programme-filters.md); screen, navigation and card design in the catalog API screen sections and [UI and read models](../architecture/ui-and-read-models.md). Changing them needs no amendment here unless it changes a principle of this record. No earlier approval is withdrawn.
