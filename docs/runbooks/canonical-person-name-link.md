# Canonical Person name link over already enriched Films (AIR-1013)

Operator: [`scripts/canonical-person-name-link-production.mjs`](../../scripts/canonical-person-name-link-production.mjs). Rule: [ADR 0276](../adr/0276-same-film-original-name-links-letterboxd-and-tmdb-person.md). New Films link inside Catalog Enrichment; this run covers the Films enriched before that.

**Dormant.** Merging it authorizes nothing. `--apply` needs the owner's operation-specific GO. A dry run is a production read plus Letterboxd and TMDB requests; it needs the owner's agreement to those requests.

## What it does

It walks the Films that have Letterboxd credit records, by Film id. Per Film it takes the complete Letterboxd credit names (from D1 when the Film's Letterboxd credits rows are all `complete` and every record holds exactly one name, otherwise from the Film page) and the live TMDB response, and calls `linkFilmCreditNames`. It has no matching or merge logic of its own, and no migration, queue, flag or Task. It stores no names: the writer does not need them.

Films skipped with a reason: `no_trusted_tmdb`, `no_letterboxd_anchor`, `unanchored`, `letterboxd_<reason>` (not found, disagreement, unreadable), `tmdb_<reason>`.

## Run

Requirements: Person authority `canonical`, the production D1 environment of the other operators, and `TMDB_API_READ_ACCESS_TOKEN`.

```sh
node scripts/canonical-person-name-link-production.mjs --target iptv --dry-run [--after <filmId>] [--limit N] > dry-run.log
sha256sum scripts/canonical-person-name-link-production.mjs
node scripts/canonical-person-name-link-production.mjs --target iptv --apply --confirm apply --at <ISO UTC> --operator-sha256 <sha> --limit <1..200> [--after <next>]
```

The report is the last line of standard output (the shared cooldown may log lines before it). It holds `films` (per-Film `writable`, `linked`, `claimed`, `already`, `skipped`, `conflicts`, `ambiguous`, `failed`), `totals`, `next`, `complete` and `stopped`. Keep it outside the repository: it names people.

- The dry run writes nothing, so it cannot record a challenge in the shared cooldown: after a Letterboxd stop, wait before any further Letterboxd work. `writable` means the writer would attempt the pair; `merge_unproven` shows only at apply.
- Apply one bounded window at a time and pass `next` as `--after`. A replay writes nothing.
- Requests are sequential: at least 2 s between Letterboxd requests and 250 ms between TMDB requests. An active Letterboxd cooldown stops before the request.

## Stops

Exit 3 with `stopped`: a transport answer (`challenge`, `forbidden`, `rate_limited`, `upstream_cooldown`, 5xx, timeout), `link_write_failed` or `readback_mismatch`. Exit 3 with `reason`: authority, token, pin or D1 failures; `writeState` says whether anything may have been written. No automatic retry. On a challenge, do not rerun until the cooldown has passed and the owner agrees (AIR-951). After a D1 stop, read back first; a rerun from the same `--after` is safe.

## Readback

Apply reads each written Film back with a no-write pass (`readback: ok`). The stored forms are `person_record_external_id` rows with `scheme='tmdb_person'`, `obtained='bridge'` and provenance rule `film_original_name`, and `person_merge` rows whose `merge_id` starts with `film_original_name:`.

## Rollback

Per wrong link, through the owner's Person commands (ADR 0242, ADR 0270), which use the append-only ledger:

1. Detach the TMDB record from the merged Person (`splitPerson`), when two Persons were merged.
2. Reject the `tmdb_person` assertion on the Letterboxd record (`rejectKeyRow`). A claim without a merge needs only this step.

Neither is redone by this operator or by Catalog Enrichment. A code rollback does not revert D1; a return to legacy Person authority shows the two Persons as before.
