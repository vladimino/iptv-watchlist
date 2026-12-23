# AIR-868: Admin read inventory (22 December 2026)

Dated evidence for [ADR 0273](../../adr/0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md). Code and documentation inspection of `main` `50e9b7e3`, rechecked against `3af9f58e` for `src/admin/` and `public/admin.js` (unchanged). No production read or write, no tests run. It records what was true then; it is not a current contract.

## Findings

1. The five queues named in ADR 0273 are fed hardcoded empty inputs (`adminFilmRecord` passes `failure:null`, `conflictingTmdbIds:null`, `decision:null`; Person external ids are `conflicting:false`).
2. Metadata and identity queues judge the programme's copy of a Film.
3. In a queue view the Person card was the snapshot record with the old name form, whose POST answers 409 `name_review_snapshot_retired` under canonical Person authority. Read from code; a separate fix was being prepared.
4. In D1 mode every request reads and hashes the whole programme document before comparing versions, so the warm cache saves only the projection.
5. Admin Person name search needs migration `0092`, which was not applied by the repository's evidence: probably `person_search_index_unbuilt` in production. Later the same day, 22:10Z, the coordinator reported `0092` applied (schema 92) with the search marker closed, so name search stays unavailable until the marker opens.
6. Health and Limbo link `film:<stored key>`, looked up as a canonical `film.id`. A Film minted as `film:tmdb:<n>` that carries a Letterboxd id would answer 404. Hypothesis, not measured.

## Surfaces
Legend: SNAP = `adminLoadSnapshot` (read.js:275: D1 published pointer + whole programme document, titles/people from D1 for all programme ids, owner reviews). D1 = native. MIX = both.

| Surface (screen -> route) | file:line | Source | Needs | Cost driver | D1 authority available / gap (owner) |
|---|---|---|---|---|---|
| Catalogue Film search/browse `/admin` -> GET `film-search` | read.js:325 | D1 | shared reader | bounded by ADR 0243 | Done (AIR-936/940) |
| Film card -> GET `film-id/<seg>` verdict, aliases | read.js:379 | D1 | identity, title, metadata, credits | point | Done |
| Film card review overlay (same route) | read.js:338 | **SNAP** + resolver proofs | snapshot record, title review state, pin | whole programme per card open | film claims, `owner_review_entry` keyed read, published membership. Gap: title review is keyed by stored id and defined over programme fields (no film.id contract) |
| Film card scores/people/shows (browser -> `/api/catalog/film/<tmdb>`) | client.js (adminCatalogFilm) | catalog route | not Admin's | audit F4 | Catalog / AIR-649 / ADR 0248. Out of scope |
| Queue overview (every first catalogue load) -> GET `overview` | read.js:478 | **SNAP** | 10 film + 4 person counts | whole projection | Partial: `film_dimension` localization, `film_external_id` conflicting, `catalog_enrichment_state` needs_attention/identity_disagreement, `film_metadata`. Gaps: "provisional" is not a canonical title state (ADR 0243); typed external-id state INV-2 only partly delivered (ADR 0241); fingerprint/prediction (ADR 0245) |
| Queue list and queue-scoped search -> GET `films`, `people` | read.js:416-505 | **SNAP** + AdminQuery in memory | filter, rank, 25-item page, pinned cursor | whole projection per page | As above; no indexed queue read exists. Person: canonical reader/status (ADR 0236/0270); no queue index |
| Queue-view detail -> GET `films/<id>`, `people/<id>` | read.js:484 | **SNAP** | one record | whole projection for one record | Film: canonical detail exists. Person: canonical detail exists and accepts roleId |
| Person search/card/filmography -> `person-search`, `person-id/…` | read.js:405-414 | D1 | canonical reader | bounded | Done (AIR-982). Name search needs index 0092 + backfill (AIR-982) |
| Person owner editor/merge/undo -> POST `people/<id>/name-review` (ownerPreview/Confirm/Ledger/Decision) | person-name-route.js:70 | D1 | digest-bound commands | point | Done (AIR-982 S6); behind Person scope |
| Legacy Person name review (same route) | person-name-route.js:97-140 | **SNAP** + R2/D1 overlay | subjects roster | 2 snapshot builds | Dead in canonical mode (409). Retire with legacy mode (ADR 0270 / AIR-980) |
| Film title review -> POST `films/<storedId>/title-review` | film-title-route.js:40-90 | **SNAP** (precondition) + overlay whole-document write | film record, `expectedVersion`, readback | up to 2 snapshot builds; whole overlay rewrite (audit P3) | Keyed row exists in `owner_review_entry`; no keyed writer. Localization owner (Film/Person, ADR 0214/0224); preserve CAS/requestId |
| Film metadata panel GET/POST `films/<id>/metadata` | film-metadata-route.js:300 | D1 | provenance, locks, revision | point | Done (AIR-634, ADR 0214) |
| Health `/admin/health` -> GET `health` | health.js:102 | **MIX**: SNAP + view index (derived from D1) + profile + prediction queue + Discovery records + D1 posters | per-film dimensions of programme films; subsystem counts, groups | programme + whole view index (table scans) | Posters done (AIR-816 #1911). Discovery done (AIR-598). Predictions: film_id route wired dormant (AIR-921), live only after ADR 0245 P11. Films: ids, genres, metadata times available in D1 |
| Limbo `/admin/limb` -> GET `limbo` | limbo.js:139, 283 | **MIX**: SNAP + queue + view index + R2 observation index + coordination objects | all films' stuck state, observations, owner-action eligibility | programme + view index + index shards; full evaluation per page | Films as for health. Observation index is genuinely generation-pinned R2 (Discovery, ADR 0061/0092 line). Queue: ADR 0245 |
| Identity `/admin/identity` -> GET `identity-work` | identity-work.js:125 | **MIX**: via limbo loader + D1 admissions + R2/D1 candidate docs + Diary doc | 4+ typed lanes | inherits limbo cost | Admission lane D1. Film lane depends on limbo. ADR 0170/0186/0207/0222 |
| POST `identity-work/owner-action` | identity-owner-action.js:49 | D1/documents | CAS versions | point | No snapshot |
| POST `letterboxd/lid-recheck` | lid-recheck.js:51 | D1 + bounded source check | lid | point | No snapshot (dormant, AIR-675) |
| Observation reconsider/identity confirm/revoke/policy exclude `discovery-recovery/*` | discovery-recovery.js:252 | D1 Discovery + R2 observation index | own pin, fences | index shards | Generation-pinned by design; no SNAP. Keep |
| Group assign `/admin/identity/group` | identity-group.js:247 | D1 Discovery | observe pin, group receipt | bounded to 10 | No SNAP. Keep |
| Archive `/admin/letterboxd` -> preview/apply | letterboxd-archive.js:148-175 | **MIX**: SNAP (programme used only to build the match index) + metadata + ratings + facts | lid/tmdb matching for export ids | whole programme | Claims in `film_external_id`/`film_redirect`; title/year in canonical. Owners AIR-623, AIR-996 |
| Posters `/admin/posters` -> GET | posters.js:16 | D1 | coverage + 25 samples | aggregate | Done (AIR-816). Unbundled run driver posters-run.js retires with the route |
| Channels `/admin/channels` | channels.js:182 | D1 | revision CAS; show counts per channel from `published_epg_show` | bounded | Done; no change |
| Settings `/admin/settings` | settings.js:207 | D1 | control revision | bounded | Done |
| Prediction recovery panel -> GET `prediction-recovery` | prediction-recovery.js:39 | R2/D1 per-object + whole programme/catalog for one film | film membership | programme per film | Predictions (ADR 0245; AIR-857 assigns this read to the E5b bridge). Do not take |
| Recovery intent preview/confirm | prediction-recovery-intent.js:161 | D1/R2 | ADR 0165 fences | cohort | Predictions. Do not take |
| `/admin/actions` page | build.mjs:16 | static fixture page | none | none | Not a data surface |

Preconditions: Cloudflare Access only; Origin + `X-IPTV-Admin-Action` + JSON on writes (title also requires the Access assertion header); `expectedVersion`/`requestId`/CAS/digest confirmations; readback before success; GETs write nothing; typed 503 when Film/Person is held/moved; no R2 dictionary fallback.

Pins and cursors today: snapshot pin v2 (6 version parts, read.js ~100-120), 409 `stale_pin`, 400 `stale_cursor`; limbo pin L2/L3 adds queue, index, observation and coordination versions; identity-work I1; recovery R1 digest; Film/Person search use authority-bound keyset cursors. Only the observation index, discovery recovery/group pins, recovery pins and channel revision are pins over a truly versioned object. Film identity, titles, metadata and owner reviews are current domain facts that the snapshot pin only makes look frozen.

## Movable, blocked, done
**Done:** Film search and canonical detail; Person search/detail/filmography/editor; film metadata API; posters; health poster section; channels; settings; group assign; discovery recovery reads (no SNAP).

**Movable now** (contracts delivered): queue-view Person card -> canonical card; health/limbo/identity-work deep links; honest `unknown`/unavailable for the five zero queues; queue-view Film detail -> `film-id`; programme *membership and identity* by point/list reads instead of document decode (`published_epg_member`, claims); external-id-conflict and needs-attention queues from D1; review overlay membership check (not the title-review write).

**Blocked on an undelivered contract:**
- Health/limbo/identity-work prediction and fingerprint facts, prediction queues: ADR 0245 P11/P17 (AIR-921 seam dormant).
- Admin show-field/loader line: AIR-857 + AIR-1005.
- Identity ambiguous or rejected queues with typed states: ADR 0241 delivery (INV-2). `identity-unresolved` does not wait for it: ADR 0273 keeps today's meaning from claims and removes the two empty queues.
- Title review by film.id for any Film: no contract (owner-review keyed writer; Film localization owner).
- Person name search, then Person queues and retirement of `/people`: AIR-982 index apply/backfill.
- Archive matching: AIR-623/AIR-996 own the surface.

## Read-only production measurements (not run; D1 `iptv`, owner authorization needed)
- M1 sizes: `SELECT (SELECT COUNT(*) FROM film) films, (SELECT COUNT(*) FROM person_record) person_records, (SELECT COUNT(*) FROM published_epg_member m JOIN published_epg_authority a ON a.programme_run_id=m.programme_run_id WHERE m.kind='programme') programme_films, (SELECT COUNT(*) FROM owner_review_entry) reviews;`
- M2 localization states: `SELECT status,authority,COUNT(*) FROM film_dimension WHERE dimension='localization' GROUP BY 1,2;` and `SELECT unnamed,COUNT(*) FROM film_search_sort GROUP BY 1;`
- M3 film_dimension coverage: `SELECT dimension,status,COUNT(*) FROM film_dimension GROUP BY 1,2;`
- M4 conflicts/failures: `SELECT scheme,COUNT(DISTINCT film_id) FROM film_external_id WHERE conflicting=1 GROUP BY 1;` and `SELECT part,status,COUNT(DISTINCT film_id) FROM catalog_enrichment_state GROUP BY 1,2;`
- M5 routes: `SELECT * FROM canonical_person_authority;` `SELECT name FROM sqlite_master WHERE name LIKE 'person_search%';` `SELECT * FROM prediction_domain_authority;` `SELECT version FROM schema_contract WHERE id=1;`
- M6 deep-link mismatch: `SELECT COUNT(*) FROM published_epg_member m JOIN published_epg_authority a ON a.programme_run_id=m.programme_run_id WHERE m.kind='programme' AND NOT EXISTS (SELECT 1 FROM film f WHERE f.id = CASE WHEN m.film_id GLOB 'tmdb_[0-9]*' THEN 'film:tmdb:'||substr(m.film_id,6) ELSE 'film:'||m.film_id END);`
- M7 real cost: Workers Observability, 7 days, invocations with path `/api/admin/{overview,films,people,health,limbo,identity-work,film-id/*}`: count, p50/p95 wall and CPU time, errors by status (409/503). One owner-browser Network capture of `/admin`, a queue, `/admin/health`, `/admin/limb` gives sizes. There is no request-level rows_read unless logged; for D1 use `meta.rows_read` of the statements above.
- M8 query plans for the queue queries (`EXPLAIN QUERY PLAN`), written with the reader.

## Overlap with other work

AIR-936/940 (canonical Film search and card), AIR-982 (Person search, card, editor) and AIR-816 (posters) delivered parts of the Admin move. AIR-857 (PR 1930, merged) prepared, but did not switch, the Admin programme read without show fields. Open on 22 December: PR 1910 and 1912 (Person search index), PR 1857 (name dictionary retirement). Other open PRs were screened by title only.
