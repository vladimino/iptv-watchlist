# Canonical Person name link: the retired AIR-1013 backlog run

Rule: [ADR 0276](../adr/0276-same-film-original-name-links-letterboxd-and-tmdb-person.md), and for a Film admitted as TMDB TV [ADR 0283](../adr/0283-a-tmdb-tv-film-links-letterboxd-and-tmdb-persons.md) (Accepted). Catalog Enrichment links inside its credits step; that behaviour is permanent.

## Retired

The run over Films enriched before the rule is finished, and there is no operator to run. Both one-off operators (the direct backfill and the Catalog Enrichment re-arm) and the temporary queue priority of [ADR 0291](../adr/0291-name-link-films-go-to-the-front-of-the-film-queue.md) and [ADR 0308](../adr/0308-a-name-link-film-stays-at-the-front-while-any-needed-credits-row-runs.md) are removed from the code. `--withdraw` ran in production on 26 December 2026; as reported at retirement, 891 signals then carried `cause_ref=air_1013_withdrawn`, all consumed, and none was active. Those rows are inert history and no code reads that value. The removed code is in Git history; a new run needs a new operator and the owner's GO. AIR-1311 adds a different, default-off run for the English TMDB name ([contract](../reference/domain/canonical-person.md#the-english-name-and-its-backlog-air-1311)); the retired operators are not restored.

## Readback

The stored forms of a link are `person_record_external_id` rows with `scheme='tmdb_person'`, `obtained='bridge'` and provenance rule `film_original_name`, and `person_merge` rows whose `merge_id` starts with `film_original_name:`.

## Rollback

Per wrong link, through the owner's Person commands (ADR 0242, ADR 0270), which use the append-only ledger:

1. Detach the TMDB record from the merged Person (`splitPerson`), when two Persons were merged.
2. Reject the `tmdb_person` assertion on the Letterboxd record (`rejectKeyRow`). A claim without a merge needs only this step.

Catalog Enrichment does not redo either. A code rollback does not revert D1; a return to legacy Person authority shows the two Persons as before.
