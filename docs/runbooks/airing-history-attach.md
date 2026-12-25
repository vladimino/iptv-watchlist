# Airing history: attach unattached rows (AIR-1132 follow-up, one-off)

**Status: run once on 25 December 2026 under the owner approval** ([evidence](../evidence/d1-migration/air-1132-attach-2026-12-25.md)): 124,324 rows attached with `--include-other-titles`, 6,379 left NULL. Another run is a new production write under its own owner operation approval. A merge or a deploy does not run it.

## What it does

The backfill left rows with `canonical_film_id` NULL: generations published before early December 2026 carried no typed references. [`scripts/airing-history-attach.mjs`](../../scripts/airing-history-attach.mjs) sets the column on such a row to the Film that other rows of the same `film_id` already name. `film_id` is the published document's storage key (a member's Letterboxd lid or `tmdb_<n>`), not a programme id assigned by the EPG provider. A row is attached only when all of this holds; otherwise it stays NULL and is counted under `skipped`:

| Counter | The row is skipped because |
| --- | --- |
| `noAttachedRow` | no row of its key is attached |
| `ambiguousKey` | the attached rows of the key name more than one Film after `film_redirect` |
| `brokenRedirect` | its redirect chain is a cycle or too long |
| `sourceRefConflict` | `source_lid` or `source_tmdb` differs from the key or from the attached rows |
| `resolverUnattached` | the shared resolver leaves the row's references NULL (reasons in `resolverReasons`) |
| `resolverOtherFilm` | the resolver names another Film than the attached rows |
| `otherTitle` | its `epg_title` (case and punctuation ignored) is empty or on no attached row of the key |

The references given to the resolver are the row's `source_lid` and `source_tmdb`, completed by the key (a lid key is a lid, `tmdb_<n>` a TMDB id). `--include-other-titles` lifts only the title check; `otherTitle` counts those rows in both modes.

## Relation to ADR 0298

[ADR 0298](../adr/0298-airing-history-is-one-compact-row-per-broadcast-slot.md) says attaching the NULL rows needs the shared identity resolver and is part of the backfill plan. The script calls it: `resolveAttachments` of `src/availability-binding.js` (with the pair veto) over the operator's D1 binding, and attaches only when its survivor equals the single Film of the attached rows. A resolver that cannot read, or runs out of its statement budget, stops the run before any write. The resolver's capture guard is not put into the update: an identity change between planning and writing (minutes) is not detected, so do not run it during an identity correction. Owner approval: chat picker, 25 December 2026 (attach only unambiguous matches; after the dry run, all 124,324 rows with `--include-other-titles`).

## Run

```sh
node scripts/airing-history-attach.mjs                                   # dry run, reads only
npx wrangler d1 time-travel info iptv                                    # record the bookmark
node scripts/airing-history-attach.mjs --apply --confirm attach-airing-history --manifest ~/air-1132-attach.jsonl --limit 500   # canary
node scripts/airing-history-attach.mjs --apply --confirm attach-airing-history --manifest ~/air-1132-attach.jsonl
```

Credentials are `D1_BACKFILL_ACCOUNT_ID` and `D1_BACKFILL_API_TOKEN`. Statements carry 500 rows (`--batch`, at most 1,000) and stay under 90 KB. `verified` must equal `selected` (the exit code is 1 otherwise) and, after the full run, `after.attachable` should be 0. Record the dry run, the bookmark, the apply report and the manifest's line count as dated evidence; keep the manifest outside the repository.

## Dry run: go / no-go

This is the rule as written before the run. The estimate the owner approved was 130,703 NULL rows, of which 124,324 share a key with exactly one Film; it applies neither the resolver nor the title rule, so it is an upper bound for `attachable`. Rule:

- **Go** when `unattached` is at most about 130,703, the skip counters plus `attachable` add up to it, and `attachable` + `skipped.otherTitle` is between about 110,000 and 124,324.
- **No-go** otherwise (also on `resolver_unavailable`): keep the report, read `skipped` and `resolverReasons`, and take the difference to the owner. A large `otherTitle` is the owner's choice about `--include-other-titles`.

The rule assumed that unattached rows normally carry a title. In production 119,992 of the 130,703 had no `epg_title`: without the flag only 9,517 were attachable (`otherTitle` 114,807), and the owner chose `--include-other-titles` ([evidence](../evidence/d1-migration/air-1132-attach-2026-12-25.md)). A later run judges the title check against how many of its NULL rows have a title.

## Stop and recovery

A write with an unknown outcome is not retried: run the same command again with the same manifest. Only NULL rows are written, so a repeat is safe.

Undo: `--revert --confirm revert-airing-history-attach --manifest <file>` sets back to NULL exactly the manifest's rows that still hold the Film it names; the manifest is written before each statement. A live capture that later attached the same Film to one of those rows is indistinguishable, so revert NULLs it too. A last manifest line cut by an interruption is ignored (its statement was never sent). Without the manifest the changed rows cannot be told apart from others. Time Travel restores the **whole database**, including every later write, so it is the last resort only.

Offline proof: `tests/airing-history-attach.mjs`.
