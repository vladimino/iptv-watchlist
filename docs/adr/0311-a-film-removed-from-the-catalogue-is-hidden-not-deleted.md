# ADR 0311: A Film removed from the catalogue is hidden, not deleted

**Status:** Accepted
**Original decision date:** 2026-12-26
**Recorded at:** 2026-12-26
**Approval source:** [owner decision, recorded on the PR](https://github.com/vladimino/iptv-watchlist/pull/2372#issuecomment-8099967293)
**Related work:** [AIR-1195](https://trello.com/c/4QvKeuxD)
**Supersedes:** None
**Superseded by:** None

## Context

The owner cannot take a junk record out of the catalogue. The first case is `film:tmdb:49426`, a mini-series stored as a film whose TMDB movie record is gone. `DELETE FROM film` runs only inside a Film merge, and 51 `REFERENCES film(` clauses in 13 migration files refer to `film`. `catalog_policy_exclude` ([ADR 0153](0153-owner-reversible-catalog-policy-exclusion.md)) only withdraws Discovery admission. The code list of [ADR 0172](0172-retired-films-are-not-re-admitted.md) cannot serve a button. `tmdb_retirement_decision` requires a TV id and a Letterboxd code. A deleted record would be created again by the next admission of the same number.

Line numbers and file names below were read on `origin/main` `ea291b8c`, schema version 112.

## Decision

### Answered by the owner on 26 December 2026

1. A Film can be removed from the catalogue and restored. It is hidden, not deleted, and is not created again. This needs a new table and this record.
2. A removed Film that later arrives from the Letterboxd Watchlist or with a rating is **not** restored automatically.
3. A Person left with no Films is **not** hidden from «Люди».
4. A direct link to a removed Film answers **not found**.

### Technical part

The owner accepted the following and assigned migration number 0113 on the same day. **Owner-confirmed:** hidden rather than deleted; removal by the owner only; refusal for a rating, a viewing, a Watchlist membership or «Особо жду»; refusal while a Letterboxd synchronization or archive import of the Film is unfinished, while the facts cannot be read, and for the old number of a merged Film (9); a removed Film cannot be merged until it is restored (10). **Engineering choices, not confirmed by the owner** (the owner was told the storage technicalities are taken on by the coordinating session): the storage design (5), identity and the internal `removed` state (6 and 7), the reader and writer assignment (8 and the matrix), and read behaviour while the state is absent or unreadable (12).

5. **Storage.** An append-only decision table, `film_catalog_removal_decision`, and the view `film_removed` (the Films with a `remove` that no `restore` supersedes). Every reader and writer asks the view. No column of any existing table changes.
6. **Identity is untouched.** The `film` row, its claims, aliases, credits, metadata and history stay. Identity resolution and admissions keep answering the removed Film for its numbers, and may attach a further proven claim to it. So a later arrival finds this Film: no second Film, and no restore. Suppression is by the stored claims, never by title: an arrival under a number the Film does not hold is a different Film.
7. **Not found is a presentation verdict, not an identity verdict.** A writer must never read «removed» as «absent» (an `absent` answer can lead to an admission). The shared resolver answers its own internal state `removed`; public surfaces map it to `404 absent`.
8. **Who stops.** Readers that list, count, open, search, rank, notify or publish omit a removed Film. Writers that derive, enrich or predict take no new work for it. Writers of identity and of personal facts continue.
9. **Removal is refused**, changing nothing, when the Film has a rating, a watched fact or viewing, a Watchlist membership or an unsettled Watchlist handoff, an active «Особо жду», or a pending row of an unfinished archive import; when any of these cannot be read; and when the id is a redirect source (the action applies to the survivor). The conditions are asserted inside the batch that inserts the decision. A prediction is machine data and is no reason to refuse.
10. **Merges.** A Film merge (`mergeFilms`, the TMDB id replacement) refuses when either side is removed. A removed source merged away would lose its removal; a live Film merged into a removed one would disappear with the owner's marks. The refusal is fail-closed and surfaced like any other merge refusal; the owner restores first.
11. **Authority.** Only the owner removes or restores, behind Cloudflare Access, through the site or the owner MCP admin action. No automatic process writes the table.
12. **Unreadable state.** While the table is absent, every reader and writer behaves as today and the action is unavailable. Once it exists, a read that cannot ask the view fails as that read fails today; it never shows the Film as if it were not removed.

### Personal facts that arrive after a removal

The fact writers are keyed by claims, so an archive import, the diary feed or the Watchlist sync **stores** the fact on the removed Film. The import counters («Оценки добавлены» and the others) include it. Because of decision 2 the Film stays hidden.

13. **Kept, not counted** (owner). The fact is stored. Until the Film is restored it is left out of lists, counts, statistics, the taste profile, prediction inputs, new Events and notifications.
14. So that a stored fact is not silent, the list «Убранные» shows, per Film, what it now holds (Watchlist, rating, watched), read at the time of the request, and the archive import result names the removed Films of that archive in its own line, not under «Не удалось распознать».

### Old Events

15. **Kept without a link** (owner). A stored Event about a removed Film keeps its text; its link to the Film is not offered.

```mermaid
flowchart TB
  A[Owner: remove or restore] -->|append| D[(film_catalog_removal_decision)]
  D --> V[view film_removed]
  S[Programme, Discovery, Watchlist, archive, diary] -->|claims| I[Identity and admission: the same film.id]
  I --> F[(film, claims, facts)]
  V -->|omit| R[Search, pages, Finds, lists, notifications, MCP]
  V -->|no new work| W[Enrichment, localization, ratings, predictions]
  F --> R
  F --> W
  V -->|list with stored facts| L[Убранные]
```

## Reader and writer matrix

Built from every statement under `src/` that names a film-keyed table, and from the file headers of the modules that reach Films through a shared reader. It is a static classification: statements were enumerated and read by line, not every surrounding branch, and no behaviour was run. Each row is a requirement on the implementation, which must prove it by test.

**Omit** = a removed Film is left out. **Stop** = no new work or write for it. **Keep** = unchanged on purpose. **Refuse** = the operation is refused.

### Shared resolution and public readers

| Files | R/W | With a removed Film |
| --- | --- | --- |
| `film-aggregate-resolver.js`, `film-aggregate.js`, `film-aggregate-route.js`, `film-detail-route.js` | R | Verdict `removed` after redirects; the page and API answer 404 `absent` for every spelling (`film:`, TMDB, Letterboxd). Section queries need no change once the verdict stops first |
| `canonical-catalog-reader.js` | R | `catalogCanonicalFilmFromD1`, the identity bridge, the permalink and card readers: internal `removed`, never `absent`. Title, year and poster for stored text (programme rows, old Events) may still be answered, without a link. `catalogStartedFilm` refuses a new mark. Cast and filmography proofs omit it |
| `film-search-reader.js` | R | Omit from text, browse, recent, Watchlist, rating and identity (`letterboxd_slug`) sources, and from the counts |
| `film-search-index-unit.js`, `film-search-index-writer.js`, `domain/film-search-index.js`, `film-localization-reconciler.js` (index pass) | W derived | A removed Film has an empty search unit, written in the removal batch; restore writes it again. The reader filter does not depend on the index being current |
| `published-epg.js`, `film-discovery-order.js`, `availability-reader.js`, `availability-binding.js` | R/W | Omit from Finds and «Последний шанс»; a programme show stays as a broadcast, without Film card, link or prediction. Show-to-Film binding stays (**Keep**), so the show is not rebound to another Film. Discovery order columns may be written (**Keep**) |
| `person-page-route.js`, `person-detail-route.js`, `person-filmography-reader.js`, `person-catalog-reader.js`, `person-search-reader.js`, `person-film-facts.js`, `canonical-person-reader.js`, `film-credits-reader.js`, `film-person-authority.js`, `catalog-d1.js` | R | Omit from filmographies, roles, card counts, ordering by count and filters. A Person with nothing left stays listed (decision 3) |
| `canonical-poster-read.js` | R | Omit (no poster hydration or fallback) |
| `event-record-reader.js`, `film-history-sources.js`, `film-history-aggregate` readers in `film-history-aggregate.js` | R | The Film history of a removed Film is not found. Stored Events keep their text and lose the link (decision 15) |
| `notification-reconciler.js`, `notification-api.js`, `anticipation-events.js`, `film-anticipation.js` | R/W | No new notification; existing ones are omitted from the list and the unread count. The bell cannot be set. A subscription cannot exist at removal (refusal) |
| `mcp.js`, `mcp-publications.js`, `mcp-admin-actions.js`, `mcp-tools/films.js`, `mcp-tools/analytics.js`, `mcp-tools/owner-anticipated.js`, `mcp-tools/programme.js` | R | Same answers as the site: not found or omitted. Owner actions on the Film (watched mark, bell, title, metadata) answer not found. New admin action: remove and restore |
| `worker.js` | R/W | Owner title overlay needs no change. `POST /api/started` answers not found. Route statuses follow the resolver |

### Owner admin

| Files | R/W | With a removed Film |
| --- | --- | --- |
| `admin-live-reader.js`, `admin-name-dead-end.js`, `admin/dashboard.js`, `admin/identity-work.js`, `identity-work-archive-evidence-read.js`, `admin/settings.js`, `mcp-tools/admin-settings-actions.js`, `mcp-tools/admin-subjects.js`, `mcp-tools/admin-reads.js` | R | Omit from the catalogue list, health counts, stopped and «Лимб» rows and name dead ends. «Убранные» is the one place that lists it |
| `admin/film-metadata-route.js`, `admin/film-title-route.js`, `admin/film-letterboxd-check.js`, `admin/film-tmdb-replace.js`, `film-letterboxd-check.js`, `film-tmdb-replace.js` | R/W | Refuse (not found). The replacement also refuses a removed target holder |
| `admin/discovery-recovery.js`, `discovery-title-proof-repair.js`, `owner-review-d1.js`, `film-owner-evidence.js`, `discovery-owner-evidence.js` | R/W | Keep: they record identity and owner evidence, not presentation |

### Identity, admission and merge writers

| Files | R/W | With a removed Film |
| --- | --- | --- |
| `film-admission.js`, `film-admission-unified.js`, `letterboxd-admission-d1.js`, `letterboxd-lid-attach.js`, `canonical-rated-admission-producer.js`, `canonical-discovery-admission-producer.js`, `discovery-unified-admission.js`, `canonical-producer-admission-handoff.js`, `canonical-producer-owed-stage.js`, `watchlist-admission-unified.js` | W | Keep: the holder of the number is the removed Film, so nothing is minted. Attaching a proven claim or a retention or admission row is allowed |
| `canonical-film-external-ids-producer.js`, `canonical-metadata-sync-producer.js`, `canonical-producers.js`, `canonical-producer-workflow.js`, `canonical-producer-adapters.js`, `canonical-film-writers.js`, `canonical-read-model.js`, `catalog-enrichment-episode-admission.js` | R/W | Keep claims, credits and membership writes. Stop metadata, localization and title refresh |
| `canonical-mutations.js`, `canonical-person-shadow.js`, `film-discovery-order.js` (merge), `personal-updated.js`, `personal-reassignment.js`, `film-metadata-provenance.js` (merge) | W | Refuse the merge when either side is removed (decision 10); otherwise unchanged |
| `identity-evidence.js`, `identity-evidence-writer.js`, `identity-evidence-state.js`, `identity-evidence-import.js`, `identity-evidence-family-a.js`, `identity-evidence-family-b.js`, `identity-evidence-fence.js`, `identity-evidence-refusal.js`, `identity-evidence-claim-history.js`, `claim-ledger-veto.js`, `tmdb-retirement-decisions.js`, `film-admission-historical-reconcile.js`, `film-dimension-parity.js` | R/W | Keep: ledgers, proofs and checks over identity |

### Membership and personal facts

| Files | R/W | With a removed Film |
| --- | --- | --- |
| `watchlist-membership.js`, `watchlist-d1.js`, `watchlist-discovery-ack.js`, `watchlist-discovery-settle.js`, `watchlist-discovery-coverage.js`, `watchlist-bootstrap.js`, `watchlist-cutover.js`, `letterboxd-sync-watchlist.js` | W | Keep membership and the handoff ledger, so sync does not loop on an unsettled add. No discovery or enrichment intent is opened for it |
| `personal-facts.js`, `personal-guards.js`, `personal-control.js`, `personal-diary.js`, `personal-stage-a-route.js`, `personal-stage-b-route.js`, `personal-stage-c-route.js`, `letterboxd-facts.js`, `letterboxd-archive-job.js`, `letterboxd-diary-feed.js`, `letterboxd-sync-ratings.js`, `ratings-d1.js` | W | Keep (see «Personal facts that arrive after a removal»). The archive job reports the removed Films; it does not restore |
| `personal-aggregate.js`, `personal-consumer-route.js`, `personal-rating-history.js`, `ratings-film-labels.js`, `started-d1.js`, `started-events-d1.js`, `started-finished-d1.js` | R | Omit from owner lists and counts. Automatic clearing of an existing started mark continues |

### Background derivation

| Files | R/W | With a removed Film |
| --- | --- | --- |
| `catalog-enrichment-store.js`, `catalog-enrichment-drain.js`, `catalog-enrichment-producer.js`, `catalog-enrichment-plan.js`, `catalog-enrichment-activation.js`, `catalog-enrichment-discovery.js`, `catalog-enrichment-dead-tmdb.js`, `catalog-enrichment-episode-d1.js`, `catalog-enrichment-availability.js`, `catalog-enrichment-bootstrap.js`, `catalog-enrichment-episode.js`, `catalog-enrichment-units.js`, `catalog-enrichment-workflow.js` | R/W | Stop: a removed Film justifies no signal, seed, selection, retry or stopped row. Existing state rows stay, so restore continues where it was |
| `film-localization-reconciler.js`, `film-localization-projection.js`, `localization-sources.js`, `film-dimension-retirement.js`, `metadata-cache.js`, `canonical-poster-verdict.js` | W | Stop. Stored values stay |
| `film-prediction-admission-provider.js`, `film-prediction-availability-provider.js`, `film-prediction-work-providers.js`, `film-prediction-selection.js`, `film-prediction-repository.js`, `film-prediction-runner.js`, `film-prediction-runtime.js`, `prediction-synopsis-change.js`, `prediction-model-input.js`, `prediction-recovery-intent.js`, `prediction-lid-only-exclusion.js`, `prediction-d1.js`, `prediction-aux-d1.js` | R/W | Stop: not selected, not in a manifest, a recovery intent is refused, and a submit for a Film removed after the manifest is rejected for that item only. Stored versions stay |
| `film-prediction-serving.js`, `film-prediction-read-facade.js`, `film-prediction-computed-diagnostics.js`, `prediction-diagnostics.js`, `film-prediction-baseline.js`, `film-readiness-reader.js`, `monitor.js` | R | Omit from queue counts and per-Film answers |
| `ratings-orchestration.js`, `person-enrichment-priority.js`, `person-name-check.js`, `person-enrichment-producer.js` | R/W | A removed Film gives no Film or credit work and no priority or billing rank to a Person. Person work justified by other Films is unchanged |
| `canonical-person-adapters.js`, `canonical-person-membership.js`, `canonical-person-name-link.js`, `canonical-person-evidence-writer.js`, `canonical-person-key.js`, `canonical-person-state.js`, `canonical-person-store.js`, `domain/canonical-person-parity.js`, `domain/canonical-person-reconciliation.js`, `person-enrichment-store.js`, `person-footer-counts.js` | R/W | Keep: they maintain Person identity and credit rows, and the footer counts people, not Films |
| `discovery-authority.js`, `epg-checkpoint-d1.js`, `epg-repository.js`, `generation-stage.js`, `canonical-receipts.js`, `receipt-operation-key.js`, `event-record-store.js`, `event-history-import.js`, `events-owed-census.js` | R/W | Keep: observations, staging, receipts and the append-only journal. Publication of **new** Film Events (find, prediction, Watchlist change) is stopped at the producer |
| `prediction-repository.js`, `prediction-legacy-holder-loader.js`, `prediction-shadow-operator.js`, `prediction-shadow-backfill.js`, `prediction-change-capture.js`, `prediction-migration-control.js`, `prediction-identity-reader.js`, `canonical-producer-chain.js`, `canonical-producer-fence.js`, `canonical-producer-store.js`, `canonical-receipt-measure.js`, `person-enrichment-activation.js`, `person-enrichment-executor.js`, `person-enrichment-status.js`, `person-search-index-operator.js`, `started-window-d1.js`, `admin/channels.js` | R/W | Keep: offline, dormant or control-plane; none presents a Film. Each activation must be checked against this record |

Operator scripts under `scripts/` run in owner-gated windows and are not part of this matrix; one that selects Films for new work must ask the view.

## Alternatives considered

- **Delete the record.** Rejected: many references, history lost, and the next admission creates it again.
- **Reuse `catalog_policy_exclude`, the code list of ADR 0172 or `tmdb_retirement_decision`.** See Context.
- **A nullable column on `film`.** Keeps no history of remove and restore.
- **Restore automatically on a later Watchlist add or rating.** Rejected by the owner.

## Consequences

- Every listed reader and writer gains a condition. A new one that forgets it shows the Film again; tests must cover each surface.
- The set is small and the view is read by key, so the cost is an index seek per candidate Film. Production D1 cost is not measured.
- Restore is by a new decision. Film surfaces return at once, programme cards after the next programme publication, search when the unit is written.
- Because of decision 4 the card of a removed Film cannot be opened, so restore is offered in «Убранные» and in the state shown right after the removal.

## Recovery and migration boundary

This record applies and implements nothing. The owner assigned migration number 0113 (contract 112 to 113) on 26 December 2026; the file is delivered separately. The production apply needs its own owner GO. A code revert shows removed Films again; the decision rows stay. Removing the objects is a forward migration.

Delivery order: schema; then all readers and writers (the table is empty, behaviour unchanged); only then the action. The action is not released before every row of the matrix holds.

### Schema

```sql
INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 112)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'film_removed' OR substr(name, 1, 29) = 'film_catalog_removal_decision')
);

CREATE TABLE film_catalog_removal_decision (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 request_id TEXT NOT NULL UNIQUE CHECK (length(request_id) BETWEEN 1 AND 200),
 film_id TEXT NOT NULL CHECK (film_id GLOB 'film:?*'),
 kind TEXT NOT NULL CHECK (kind IN ('remove', 'restore')),
 supersedes_seq INTEGER UNIQUE REFERENCES film_catalog_removal_decision (seq),
 origin TEXT NOT NULL CHECK (origin IN ('site', 'mcp')),
 recorded_at TEXT NOT NULL CHECK (length(recorded_at) = 24),
 CHECK ((kind = 'remove' AND supersedes_seq IS NULL) OR (kind = 'restore' AND supersedes_seq IS NOT NULL))
) STRICT;

CREATE INDEX film_catalog_removal_decision_by_film ON film_catalog_removal_decision (film_id, seq);

CREATE VIEW film_removed AS
SELECT r.film_id AS film_id, r.seq AS seq, r.recorded_at AS removed_at
FROM film_catalog_removal_decision r
WHERE r.kind = 'remove'
 AND NOT EXISTS (SELECT 1 FROM film_catalog_removal_decision s WHERE s.supersedes_seq = r.seq);

CREATE TRIGGER film_catalog_removal_decision_no_update
BEFORE UPDATE ON film_catalog_removal_decision
BEGIN
 SELECT RAISE(ABORT, 'film_catalog_removal_append_only');
END;

CREATE TRIGGER film_catalog_removal_decision_no_delete
BEFORE DELETE ON film_catalog_removal_decision
BEGIN
 SELECT RAISE(ABORT, 'film_catalog_removal_append_only');
END;

CREATE TRIGGER film_catalog_removal_decision_no_replace
BEFORE INSERT ON film_catalog_removal_decision
WHEN EXISTS (SELECT 1 FROM film_catalog_removal_decision d
 WHERE d.seq = NEW.seq OR d.request_id = NEW.request_id OR d.supersedes_seq = NEW.supersedes_seq)
BEGIN
 SELECT RAISE(ABORT, 'film_catalog_removal_append_only');
END;

CREATE TRIGGER film_catalog_removal_decision_remove
BEFORE INSERT ON film_catalog_removal_decision
WHEN NEW.kind = 'remove' AND EXISTS (SELECT 1 FROM film_removed x WHERE x.film_id = NEW.film_id)
BEGIN
 SELECT RAISE(ABORT, 'film_catalog_removal_active');
END;

CREATE TRIGGER film_catalog_removal_decision_restore
BEFORE INSERT ON film_catalog_removal_decision
WHEN NEW.kind = 'restore' AND NOT EXISTS (SELECT 1 FROM film_removed x WHERE x.film_id = NEW.film_id AND x.seq = NEW.supersedes_seq)
BEGIN
 SELECT RAISE(ABORT, 'film_catalog_removal_not_active');
END;

UPDATE schema_contract
SET version = 113,
    note = 'Schema v113: owner removal of a Film from the catalogue. Follows a complete version 112.'
WHERE id = 1 AND version = 112;
```

No foreign key to `film`: a merge deletes `film` rows, and append-only rows cannot move.

## Amendment 1 (2026-12-27): the owner removes the retired recordings from a reviewed list

**Status:** Accepted (owner). **Approval source:** [owner decision record](https://github.com/vladimino/iptv-watchlist/pull/2423#issuecomment-8116685720). The owner chose «Да, после одиночного» (26 December 2026) and then «Да, делаем» (27 December 2026).

The documentaries and concert recordings retired by [ADR 0172](0172-retired-films-are-not-re-admitted.md) are still in the catalogue. Removing them one card at a time is not workable.

- **Candidates** are computed, not stored: an id of `OWNER_POLICY_EXCLUDED_TMDB_IDS` held by a live Film (not redirected, not removed) with no current Discovery admission. No decision history is read; every Film table is reached by key.
- **The owner reviews and confirms.** Each Film can be left out; the choice is not stored. A Film that was restored before starts unticked.
- **One Film per request** from the owner's browser, through the existing removal writer with every refusal of decision 9. The candidate conditions are read again for the Film. There is no batch writer, background job, MCP action or migration.
- **Marking.** The decision's `request_id` is `bulk-policy:<uuid>:<film id>`. «Вернуть все» restores the active removals so marked, again one Film per request.
- Authority (decision 11) is unchanged: only the owner removes or restores.

## Amendment 2 (2026-12-30): «Лимб» does not ask about a removed Film

**Status:** Accepted (owner). **Approval source:** [owner decision of 30 December 2026](https://github.com/vladimino/iptv-watchlist/pull/2537#issuecomment-8207857758). The owner chose «Не спрашивать вовсе»: «Если название, год и длина совпали с убранным фильмом, в разбор она не попадает; вернёшь фильм, и она снова появится».

**Decided by the owner** (the linked comment):

- **Queue.** A «Лимб» record whose title, year and length agree with a removed Film is not in the unresolved list, and restoring the Film brings it back.

**Engineering choices, not confirmed by the owner:**

- **Derived.** The rule is applied at each read; no decision is written.
- **Elsewhere in «Лимб».** A removed movie that still comes up (the owner's own search, a record that is still asked about) is named as removed, never as missing from the catalogue, with «Вернуть в каталог» beside it.
- **A live id.** A record whose confirmed or held TMDB id is a Film still in the catalogue is asked about, whatever agrees.
- **Trade-off.** Decision 6 is unchanged: admissions and identity are still keyed by claims, never by title. This rule only decides what the owner is asked. A live Film with the same title, year and length as a removed one, on a record that holds no id of it, would not be asked about.
- **What «agree» means.** The title equals the Film's original title, stored localization or a title alias after folding, a format suffix such as «(HD)» aside; the years differ by at most one; a programme length is within the larger of 8 minutes and 8%. An unstated year or length agrees with nothing. The card's title, year and length marks use the same year and length limits but compare only the TMDB title. The contract is in [the admin API](../reference/api/admin.md).

## Evidence

- **Original decision:** [owner decision record](https://github.com/vladimino/iptv-watchlist/pull/2372#issuecomment-8099967293).
- **Implementation:** not in the pull request that adds this record.
- **Dated verification:** the DDL was run on a local SQLite database holding only `schema_contract`, with the insert, replace, update, delete, remove and restore cases. Not run on D1 or on the full migration chain.
- **Uncertainty:** production D1 cost; the matrix is static.

## Follow-ups

Schema delivery; readers and writers; the action with «Убранные»; «Это не фильм» in «Лимб» using the same action when a Film already exists.
