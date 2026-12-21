# Person dictionary retirement (S9) and O5 demotion plan

[AIR-766](https://trello.com/c/cocZEyqV) / [ADR 0236](../adr/0236-canonical-person-lifecycle-and-person-enrichment.md) §10 and §11.9. **This page is not an executable production operation.** Deploying S9 deletes no live D1 rows, does not drop the O3 compatibility projection, and does not re-arm enrichment. O5 ([AIR-767](https://trello.com/c/Gd9DPm5m)) is a separate owner-gated cutover.

## What S9 already removed (code; this deploy)

- `data/person-names.json` is gone from the repository. `build.mjs` no longer embeds `PERSON_NAME_DICTIONARY`. Film titles keep `FILM_TITLE_DICTIONARY`.
- `src/sources.js` no longer builds a Person overlay map and no longer hardcodes `actor/chris-pratt`. Programme, watchlist and EPG Person names are owner overlay plus the provisional Wikidata/Letterboxd cache.
- Admin `personView` no longer elevates a dictionary or a `people.json` cache row to reviewed. `people.json` remains a frozen provisional cache.
- `withVerifiedNames` is removed from the production Canonical Person module.
- Person reviewed writes (`reviewedWrite`, localization upsert, HOLD) accept **owner** only. Incoming dictionary does not stamp a new reviewed `person_dimension` row.
- Offline snapshot load no longer reads the dictionary file or parses a Chris Pratt override.
- Tests use `tests/fixtures/person-names-sample.json`. A retirement test forbids reimport of the live file.

Former dictionary **names** remain as a temporary historical display bridge (name policy rank 50, `sufficient=false`). Owner reviews, external provenance and identity are unchanged.

## What S9 must not do

- Mass UPDATE or DELETE of `person_dimension` (or aliases/conflicts) on deploy.
- Emit bulk `person_changed` / enrichment re-arm.
- Drop `src/canonical-person-shadow.js` dual-write of the legacy `person` compatibility projection.
- Delete live R2 `people.json` contents.
- Touch the Film-title dictionary (`data/film-titles.json`, `canonical-dictionary-producer.js`).

## people.json and mirror inventory (S9 inspection)

| Path | Role after S9 |
| --- | --- |
| R2 `people.json` | Frozen provisional Wikidata/Letterboxd name cache. Not a Person authority. Not deleted here. |
| Owner-review overlay (`admin/owner-reviews.json` / D1 owner-review rows) | Owner decisions. Unchanged. |
| `person_dimension` rows with `authority`/`source` `dictionary` | Stored until O5. Reads map them to the historical bridge. |
| O3 compatibility projection (`person` / `person_alias` / credits beside `person_record*`) | Kept until O5. |

## O5 demotion plan (inert; owner GO required)

Separate card [AIR-767](https://trello.com/c/Gd9DPm5m). Suggested bounded steps, none of which this deploy runs:

1. **Preflight (read-only).** Count `person_dimension` localization rows with `authority='dictionary'` or `source='dictionary'`, by status. Confirm no live writer still stamps dictionary (S9 tests). Confirm Person enrichment scope is on (O4).
2. **Allowlist.** Exact row set (person_id, dimension, row digest). No unbounded `UPDATE … WHERE authority='dictionary'` from a Worker deploy.
3. **Demote, do not delete.** Rewrite those rows to the historical-bridge shape the name policy already understands (provisional, source dictionary, no reviewed privilege). Keep values and aliases. Do not fabricate owner or external proof.
4. **Re-arm.** Emit `person_changed` (or the existing enrichment signal) only for Persons whose effective name after demotion is insufficient, so AI/external lookup may run. Do not re-arm owner-sufficient Persons.
5. **Projection.** After demotion is accepted, retire the legacy `person` compatibility projection as authority under its own holdpoint. Dropping it is not a rollback of S9.
6. **Evidence.** Dated readback of counts, a sample of demoted rows, and enrichment re-arm volume. Code revert is not a data rollback.

A code revert of S9 does not restore `data/person-names.json` as a live authority and does not undo an O5 write that has not happened.

## Holdpoint of the separate O5 operation

Proved from live evidence before the owner GO, not by this runbook:

- S9 is merged and deployed; retirement tests green on that HEAD.
- O3 membership is authoritative; O4 Person scope is enabled.
- Preflight counts and allowlist digest recorded.
- No concurrent Person writer that still treats dictionary as reviewed.
