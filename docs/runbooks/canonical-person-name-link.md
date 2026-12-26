# Canonical Person name link over already enriched Films (AIR-1013)

Operator: [`scripts/canonical-person-name-link-production.mjs`](../../scripts/canonical-person-name-link-production.mjs). Rule: [ADR 0276](../adr/0276-same-film-original-name-links-letterboxd-and-tmdb-person.md), and for a Film admitted as TMDB TV [ADR 0283](../adr/0283-a-tmdb-tv-film-links-letterboxd-and-tmdb-persons.md) (Accepted). New Films link inside Catalog Enrichment; this run covers the Films enriched before that.

**Dormant.** Merging it authorizes nothing. `--apply` needs the owner's operation-specific GO. A dry run is a production read plus Letterboxd and TMDB requests; it needs the owner's agreement to those requests.

**Blocked from the cloud container.** On 23 Dec 2026, in two attempts, Letterboxd answered this operator's page requests with a bot challenge; nothing was written. Do not try to get around it. Use the re-arm below, where the deployed Worker does the fetching.

## Re-arm through Catalog Enrichment

Operator: [`scripts/canonical-person-name-link-rearm-production.mjs`](../../scripts/canonical-person-name-link-rearm-production.mjs). **Dormant:** `--apply` and `--withdraw` need the owner's operation-specific GO; a dry run is a production read. It makes no Letterboxd or TMDB request.

**Since 2026-12-24** ([ADR 0269 amendment](../adr/0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md#amendment-2026-12-24-tmdb-is-the-primary-credits-source)) a re-armed Film with a TMDB movie id may get TMDB credits; it is still linked if it stores Letterboxd credits, since the step then asks both sources.

Per selected Film it writes one `enrichment_signal` row: `kind=source_changed`, `subject=<filmId>`, `source=letterboxd`, `part=credits`, `cause_ref=air_1013_name_link`. The drain consumes a signal of a finished Film under its usual guards: the Film's `letterboxd` credits rows become `due` (`refresh_epoch`+1, persisted expected set dropped, `nameLink` cleared, `plan_epoch`+1), the producer fetches the Letterboxd page and the TMDB answer, links the Persons and settles the rows. Stored credits are not removed and stay displayed; a new Letterboxd credit of the live page is added, as in any refresh.

Selected: Person authority `canonical` and control `active` (else the run stops); a Film with a `letterboxd` credits row, all of them `complete`, `complete_with_gaps`, `due` or `deferred_repair` (not `credits_other_namespace` or `owner_blocked`), one trusted `letterboxd` id and either one trusted `tmdb` movie id or, with no trusted movie id, the lone trusted `tmdb_tv` id (reported as `tmdbTv`), not held, redirected or in identity disagreement, justified by the universal flag or an enabled scope, and never armed by this operator. Films with Letterboxd credit records but no C1 credits row are not reachable this way.

```sh
node scripts/canonical-person-name-link-rearm-production.mjs --target iptv --dry-run [--films id,id | --after <filmId>] [--limit N] > dry-run.log
sha256sum scripts/canonical-person-name-link-rearm-production.mjs
node scripts/canonical-person-name-link-rearm-production.mjs --target iptv --apply --confirm apply --at <ISO UTC> --operator-sha256 <sha> --limit <1..2000> [--films id,id | --after <next>]
node scripts/canonical-person-name-link-rearm-production.mjs --target iptv --withdraw --confirm withdraw --operator-sha256 <sha>
```

- **Priority and pace ([ADR 0291](../adr/0291-name-link-films-go-to-the-front-of-the-film-queue.md)).** Armed and marked Films go to the front of the Film queue, behind only addressed obligations and Films without core. All of them may be armed at once (`--limit` up to 2000). The pace is not measured; watch the tick counter `front` and the list below. A Film's priority ends when the credits rows the link needs settle, `tmdb` rows included ([ADR 0308](../adr/0308-a-name-link-film-stays-at-the-front-while-any-needed-credits-row-runs.md)), but the marker persists, so a later reopening of those rows puts it at the front again. When the run is done, use `--withdraw` to remove the priority.
- **Marked Films.** A Film whose `letterboxd` credits rows are already `due` or `deferred_repair` is not re-armed: apply writes a `consumed` signal (`totals.marked`, `readback: consumed`), and its rows are not touched.
- **Duration and resume.** A full pass makes several D1 requests per Film, about a thousand Films: expect some tens of minutes (estimate). If it is cut, run again with `--after <next>` or from the start; armed and marked Films are skipped.
- **Cooldown.** `--apply` arms nothing while the Letterboxd cooldown is active. A challenge met by the Worker records the shared cooldown (it affects other Letterboxd traffic too); the rows stay `due` with the ordinary backoff and leave the front until their retry.
- **Publication hold.** The producer's own hold applies; a held step resumes later.
- **Stop or undo.** `--withdraw` deletes the signals not yet consumed (those Films can be armed again) and sets `cause_ref=air_1013_withdrawn` on the others, which lifts the priority. A consumed signal is not undone: its rows settle by themselves. Pausing Catalog Enrichment stops all of its work, not only this.
- **Readback.** Apply reads each signal back (`pending`, or `consumed` if the drain was faster). Films still waiting: `SELECT COUNT(*) FROM enrichment_signal g WHERE g.kind='source_changed' AND g.cause_ref='air_1013_name_link' AND EXISTS (SELECT 1 FROM catalog_enrichment_state s WHERE s.film_id=g.subject AND s.part='credits' AND s.status IN ('due','deferred_repair'))` (both sources; it may also count a `tmdb` row the link does not need). Later: the Film's `letterboxd` credits rows are `complete` again, and the merges and claims show as under [Readback](#readback). A signal does not prove a link.
- Exit 3 with `stopped`: `letterboxd_cooldown`, `readback_mismatch` or a D1 error; `next` does not pass an unfinished Film. A replay writes nothing.

## What the external operator does

It walks the Films that have Letterboxd credit records, by Film id. Per Film it takes the Letterboxd credit list from the live Film page and the live TMDB response, and calls `linkFilmCreditNames`. It never takes the list from D1: a stored `complete` credits row can still carry a `name_only_credit` gap, and a missing namesake would break the one-candidate rule. So each Film costs one Letterboxd page read, on every run including a replay. It covers movies only: a TMDB TV Film is `no_trusted_tmdb` here and is reached through the re-arm above. It has no matching or merge logic of its own, and no migration, queue, flag or Task. It stores no names: the writer does not need them.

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
- Run outside the EPG publication windows: this operator takes no publication hold.
- Apply one bounded window at a time and pass `next` as `--after`. A replay writes nothing.
- Requests are sequential: at least 2 s between Letterboxd requests and 250 ms between TMDB requests. An active Letterboxd cooldown stops before the request.

## Stops

Exit 3 with `stopped`: a transport answer (`challenge`, `forbidden`, `rate_limited`, `upstream_cooldown`, 5xx, timeout), `link_write_failed`, `readback_mismatch` or a thrown error (D1, token); the report of the Films already done is kept and `next` does not pass the stopped Film. Exit 3 with `reason`: failures before the walk (authority, token, pin, target); `writeState` says whether anything may have been written. No automatic retry. On a challenge, do not rerun until the cooldown has passed and the owner agrees (AIR-951). After a D1 stop, read back first; a rerun from the same `--after` is safe.

## Readback

Apply reads each written Film back with a no-write pass (`readback: ok`). The stored forms are `person_record_external_id` rows with `scheme='tmdb_person'`, `obtained='bridge'` and provenance rule `film_original_name`, and `person_merge` rows whose `merge_id` starts with `film_original_name:`.

## Rollback

Per wrong link, through the owner's Person commands (ADR 0242, ADR 0270), which use the append-only ledger:

1. Detach the TMDB record from the merged Person (`splitPerson`), when two Persons were merged.
2. Reject the `tmdb_person` assertion on the Letterboxd record (`rejectKeyRow`). A claim without a merge needs only this step.

Neither is redone by this operator or by Catalog Enrichment. A code rollback does not revert D1; a return to legacy Person authority shows the two Persons as before.
