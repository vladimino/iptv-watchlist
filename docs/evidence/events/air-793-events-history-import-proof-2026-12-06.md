# AIR-793: offline proof of the Events history import tool

6 December 2026 (UTC). [AIR-793](https://trello.com/c/0otIw9S9), [ADR 0240](../../adr/0240-events-are-d1-owned-relational-facts.md) decision 8 (H1 and H2), follow-up 5. **Offline only:** fixtures, an in-memory stand-in for the read-only R2 listing and conditional read, and scratch sqlite over every real migration behind the D1 stand-in that refuses more than 100 bound parameters per statement. No production R2 or D1 read or write, no apply, no switch, no flag, no Scheduled Task. Nothing below describes the production corpus beyond what [AIR-792](air-792-events-items-inventory-2026-12-05.md) measured.

## What was proven, and by which test

| Question | Result | Test |
| --- | --- | --- |
| Is the manifest schema additive and inert, and does it refuse a wrong predecessor? | Yes: four empty STRICT tables, four indexes, eight triggers; every `0054`, `0057`, `0059` and `0062` object byte-identical; writes no `schema_contract` row and is outside the active chain; refuses a database without the Event tables and the marker, any partial presence of its objects, and a second apply. The open-work and by-pass lookups are range reads (no scan, no temporary b-tree). | `tests/event-history-import-schema.mjs` |
| Does every legacy shape round-trip? | Yes, for `discovery` (hour, provisional, `report_failed`, other kinds), `epg`, `watchlist` (slot and EPG families), `ratings` (groups, empty group, null and dropped details), `started` / `unstarted` (object and string `film`), `enrichment`, `catalog_enrichment`, `canonical_producer`, `catalog_posters`: the Event reconstructed from the mapped body equals the stored object after three named normalizations. | `tests/event-history-import-mapper.mjs` |
| Does anything go silently wrong? | No: an unknown film field, a reserved top-level field (`seq`, `rev`, `occurredAt`, `phase`, `refs`, `refsMore`, `origin`, `__proto__`), an `explainedBy` that is not a list, a tmdb the served text could not reproduce, a key outside the grammar, an id above 160, invalid UTF-8 or JSON, a body id or time that disagrees with the key, more than 1,000 references, details above 90,000 B, a field above 80,000 B are each an **exception with evidence** (field names, counts, digests; never a value). | same |
| Complete, resumable passes; writes on both sides of the listing cursor | A pass resumes at the page after the last committed one; a write ahead of the cursor is listed by the same pass, a write behind it only by the next complete pass; a change behind the cursor is `changed`, a removed key is reported absent and never dropped; a lost page answer abandons the pass and the next pass is idempotent. | `tests/event-history-import.mjs` §1, §2, §8 |
| Etag race and the actual body | A 412, a 404, a contradicting etag or size are recorded as nothing and re-listed; the digest and size of the bytes actually read are bound to the response etag; the apply re-reads and refuses bytes that do not reproduce the digest. | §3 |
| Equal time and order | Equal-millisecond Events follow the legacy order; the one edge (`a-1` against `a`) is a hard `feed_order` mismatch flagged `tieOnly`, never waived or repaired. | §4 |
| Duplicate and conflicting keys | Never guessed: each key is a `conflict_multi_key` exception; a decision for one key does not decide the group; a decision for another etag is refused; a `canonical` key plus `evidence` keys with an explicit alias flag import exactly as decided and a changed evidence key needs a new decision. | §5 |
| Ids above 120 and above 160 | 121 and 160 characters import as archive identities (live stays within 120); 161 is `id_over_bound`. | §6 |
| A changed archive Event | A lawful revision (rating fill-once, `report_failed` to `final`) bumps `rev` only: same `seq`, order, times and origin, no live row, no announcement; a changed rating or any other rewrite is refused and nothing is overwritten. | §7 |
| Lost acknowledgement, a pre-issued key, a switch in the middle | A committed batch whose answer is lost is found imported by the re-run (the manifest update is in the batch); a legacy key already registered for another id aborts the whole batch (no parent, child or alias) and raises an exception; a switch landing before the batch aborts it with `event_authority_stale` and every pass then refuses (`import_authority_not_r2`). | §8 |
| An exception or an obligation stops the switch | `switchReadiness` is not ready on any open exception, unread or held object, absent key, open listing, unassessed or open legacy link; a disposition for the exact version clears an exception and a new version raises a new one. | §1, §2, §9 |
| Open tab before the import, no new toast; an unseen pre-switch Event still announced; the first live Event exactly once | Over the real client code and the real D1 reader: the import and the switch announce nothing to a tab that has seen the history; an Event written before the switch which the tab never saw is announced once (an archive row, by id and time, with no `seq`); the first live Event after the switch is announced exactly once however often the tab refreshes, its `seq` is above every archive `seq`, `head.seq` is over live rows only, and a tab opened later baselines silently. | `tests/event-history-import-client.mjs` |
| D1 transport per inventory class | Imported through the real fenced batch for 7 references (the observed maximum), 200 (a slot watchlist), 1,000 (the inline bound), one 79,000-byte field, 89,000-byte details, a 160-character id and a ratings Event with 80 references: every statement within 100 bound parameters and 100,000 bytes, exactly three D1 batches per applied object, reconstructed body equal. `limit` bounds an invocation. | `tests/event-history-import-transport.mjs` |
| Legacy `linkLegacyRemovalRefs` obligations | Decided before the apply from existing facts: the candidate predicate and reference grammar are pinned to `src/enrichment.js`; a candidate no imported removal Event lists is `no_match`; one with imported removal Events is `match` and blocks the switch with the Event ids and keys; an id outside the legacy grammar never matches. **No index and no DDL**: `event_ref` keeps its primary key and `event_ref_by_film`, and the lookup is one statement per 90 candidates. | same |
| The measurement CLI | `map` prints aggregates only (never a key, id, etag or body), reads through a read-only source (conditional reads, prefix `events/items/`, a 412 is a changed object, a 404 a gone one) and has no apply, import or write command. | `tests/events-history-map.mjs` |

## What this does not show (limits)

- **The real corpus is not measured.** Normalized references, sources, details and field sizes of the actual 2,102 objects, the named normalizations and the exception and conflict counts come only from `scripts/events-history-map.mjs map --r2` under the L3 plan ([AIR-794](https://trello.com/c/LJzpZTIT)); AIR-792 measured raw bytes. The mapper adds no source (the measured source count of every legacy shape is 0), so `INLINE_MAX_SOURCES` is not approached; the references of the largest known shape are far below 1,000.
- **A source reference's kind is a classification of its spelling** (`tmdb_<n>` is `tmdb`, ratings and the slot watchlist family are `letterboxd`, anything else is `other`), not an identity proof; `film_id` stays NULL and resolution is another writer's.
- **Duplicate JSON keys inside one object** are not detectable after `JSON.parse`; the digest of the bytes read is recorded, and the R2 writers use `JSON.stringify`, which never produces them.
- **The tie edge** above is documented, not repaired; whether any pair of the real corpus has it is a parity result.
- **The three conflict candidates** of AIR-792 await owner dispositions; none was invented.
- The final fenced pass, the writers' quiescence and the switch are later L3 operations; this tool only provides the comparison.
- One list moment never proves stability: only a complete pass that finds nothing new, changed or absent does, and only for the moment it ran.

## Reproduce

```bash
node tests/event-history-import-schema.mjs
node tests/event-history-import-mapper.mjs
node tests/event-history-import.mjs
node tests/event-history-import-transport.mjs
node tests/event-history-import-client.mjs
node tests/events-history-map.mjs
```

Verdict: the tool, schema and proofs are complete and inert; the production run, its owner dispositions and the real-corpus measurements are the next, separately authorized step.

## Review round (independent review of 0edd42a)

Four findings were fixed and proven offline in `tests/event-history-import.mjs` §10-13: conflict groups resume from owner dispositions (discovery, decisions, retry, parity; imported canonical plus a later sibling, changed etag, restart after the canonical apply, an owner choice the immutable Event refuses); bounded passes advance with `after`/`next` and the sweeps end in an explicit verdict (404, 412 and same-etag digest moves at the head with `limit` 1); `switchReadiness` separates readiness from acceptance and `verifyParity` proves one disposition per manifest object; every manifest write batch carries the legacy fence (listing pages, observations, exceptions, dispositions). No production operation was run.

### Second re-review residuals

Three narrow residuals were fixed: an alias already issued for a key is never claimed evidence-only (`evidence_registered` in parity; an incompatible decision is the named blocker `alias_already_registered`, a retained alias is idempotent); `applySweep`/`readSweep` carry their verdict inputs across a `maxRows` continuation (`carry`), so a changed key is `relist` and a same-etag digest move stays `stop`; acceptance binds to the latest attempted pass (a failed later final attempt voids it). Proven in `tests/event-history-import.mjs` §2, §10(c2), §11, §13.
