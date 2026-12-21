# Person dictionary retirement (S9) and O5 demotion operator

[AIR-766](https://trello.com/c/cocZEyqV) / [AIR-767](https://trello.com/c/Gd9DPm5m) / [ADR 0236](../adr/0236-canonical-person-lifecycle-and-person-enrichment.md) §10 and §11.9. **Delivering this code deletes nothing and authorizes nothing.** Deploying S9 or the O5 operator writes no live D1 rows, does not drop the O3 compatibility projection, does not re-arm enrichment, and does not delete R2 `people.json`. The production demotion is a separate L3 operation under an exact owner GO that names the allowlist digest.

## What S9 already removed (code; this deploy)

- `data/person-names.json` is gone from the repository. `build.mjs` no longer embeds `PERSON_NAME_DICTIONARY`. Film titles keep `FILM_TITLE_DICTIONARY`.
- `src/sources.js` no longer builds a Person overlay map and no longer hardcodes `actor/chris-pratt`. Programme, watchlist and EPG Person names are owner overlay plus the provisional Wikidata/Letterboxd cache.
- Admin `personView` no longer elevates a dictionary or a `people.json` cache row to reviewed. `people.json` remains a frozen provisional cache.
- `withVerifiedNames` is removed from the production Canonical Person module.
- Person reviewed writes (`reviewedWrite`, localization upsert, HOLD) accept **owner** only. Incoming dictionary does not stamp a new reviewed `person_dimension` row.
- Offline snapshot load no longer reads the dictionary file or parses a Chris Pratt override.
- Tests use `tests/fixtures/person-names-sample.json`. A retirement test forbids reimport of the live file.

Former dictionary **names** remain as a temporary historical display bridge (name policy rank 50, `sufficient=false`). Owner reviews, external provenance and identity are unchanged.

## What AIR-980 removed (code only, 21 Dec 2026)

Owner intent 21 Dec: no return to the dictionary is planned (an intent decision, not a production GO). Removed as proven-dead: the static Person-name input channel of the lifecycle contract (`personNames`, `personNameIndex`, `personOverrides`, `facts.dictionary`, dictionary alias seeds, `personOverridesFromSource`) and the `--retire-projection` command. Nothing here touches D1, R2, flags or Tasks. The stored historical bridge (name policy rank 50, `sufficient=false`), the owner-only write fences and the O3 projection are unchanged. A removal of the bridge or the projection needs a replacement of the live readers first; see the evidence page.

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
| `person_dimension` rows with `authority`/`source` `dictionary` | Stored until the O5 operator demotes them under a later owner GO. Reads map them to the historical bridge. |
| O3 compatibility projection (`person` / `person_alias` / credits beside `person_record*`) | Kept: `person` is the identity row for enrichment bootstrap and `PERSON_LIVE`, and `film_person_credit` is read by the producer, prediction input and catalog reads (inventory: [AIR-980 evidence](../evidence/film-person/air-980-person-dictionary-retirement-inventory-2026-12-21.md)). |

## O5 operator (inert until owner GO)

| Part | Path | Role |
| --- | --- | --- |
| Demotion | `src/person-dictionary-demotion.js` | `demotionPreflight`, `dryRunDemotion`, `applyDemotion`. Dormant: nothing in `src`, `scripts` (except this operator) or the build imports it |
| Production | `scripts/person-dictionary-demotion-production.mjs` | Thin REST wrapper. `--status` / `--dry-run` are read-only. `--demote` is the one write |
| Tests | `tests/person-dictionary-demotion.mjs`, `tests/person-dictionary-demotion-production.mjs` | sqlite D1 stand-in; no production database |

```
set -a; . ~/.config/iptv/d1-backfill.env; set +a; NODE_USE_ENV_PROXY=1 node scripts/person-dictionary-demotion-production.mjs --status --target iptv
set -a; . ~/.config/iptv/d1-backfill.env; set +a; NODE_USE_ENV_PROXY=1 node scripts/person-dictionary-demotion-production.mjs --dry-run --target iptv
```

`--demote` (later owner GO only):

```
set -a; . ~/.config/iptv/d1-backfill.env; set +a; NODE_USE_ENV_PROXY=1 node scripts/person-dictionary-demotion-production.mjs --demote --target iptv --by <operator id> --go <HTTPS link of the recorded owner GO> --confirm demote --operator-sha256 <digest printed by --status> --allowlist-digest <digest printed by --dry-run> --allowlist-file <json>
```

What `--demote` does, when that GO exists:

1. **Preflight.** Schema ≥ 79, Film/Person `open`, Canonical Person `canonical`, Person scope enabled with bootstrap `done`, control `active`.
2. **Exact allowlist.** `[{id, dimension, rowDigest}]` from the dry run. A GO for another digest is `demote_go_mismatch` and writes nothing.
3. **Demote, do not delete.** Eligible `person_dimension` localization rows become `provisional` / `source: dictionary` / provenance `demotedFrom: dictionary`. Values and aliases stay. Owner, identity, external `person_localization_source`, `person_record`, redirects and the merge ledger are not rewritten.
4. **Re-arm.** `person_changed` with cause `dictionary_demotion` only when the Person has no Wikidata/TMDB localization source. Owner-sufficient Persons are not in the allowlist.
5. **Paging.** `--after` the printed cursor continues the same allowlist and GO. Never retry a `refused` / `uncertain` / lost answer blindly.

The former `--retire-projection` command (a stub that only ever refused with `projection_consumers_unreplaced`) was removed by [AIR-980](https://trello.com/c/hWC41MdJ). `person` remains the identity row for enrichment bootstrap and `PERSON_LIVE`; dropping `canonical-person-shadow.js` would drop `person_record` writes, not the compatibility mirror. Live `people.json` is not deleted.

A code revert of S9 or O5 does not restore `data/person-names.json` as a live authority and does not undo an O5 write. Restoration after a demotion needs a forward correction, not a deploy rollback.

## Holdpoint of the separate O5 operation

Proved from live evidence before the owner GO, not by this runbook:

- S9 is merged and deployed; retirement tests green on that HEAD.
- O3 membership is authoritative; O4 Person scope is enabled (`activated=1`, `enabled=1`, `bootstrapState=done`).
- `--status` / `--dry-run` counts and allowlist digest recorded on the exact operator SHA.
- No concurrent Person writer that still treats dictionary as reviewed.
- The GO names that allowlist digest. No widening, no `people.json` delete, no shadow drop.
