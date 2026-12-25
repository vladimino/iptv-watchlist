# Airing history: attach unattached rows (AIR-1132 follow-up, one-off)

**Status: not run.** A production write under its own owner operation approval. A merge or a deploy does not run it.

## What it does

The backfill left rows with `canonical_film_id` NULL: generations published before early December 2026 carried no typed references. [`scripts/airing-history-attach.mjs`](../../scripts/airing-history-attach.mjs) sets the column on such a row to the Film that other rows of the same `film_id` already name. `film_id` is the published document's storage key (a member's Letterboxd lid or `tmdb_<n>`), not a programme id assigned by the EPG provider. A row is attached only when all of this holds; otherwise it stays NULL and is counted under `skipped`:

| Counter | The row is skipped because |
| --- | --- |
| `noAttachedRow` | no row of its key is attached |
| `ambiguousKey` | the attached rows of the key name more than one Film after `film_redirect` |
| `brokenFilm` | that Film does not exist, or its redirect chain is a cycle or too long |
| `sourceRefConflict` | `source_lid` or `source_tmdb` differs from the key or from the attached rows |
| `claimConflict` | the key's claim in `film_external_id` is untrusted, conflicting or resolves to another Film |
| `otherTitle` | its `epg_title` (case and punctuation ignored) is on no attached row of the key |

A key with no claim at all is attached and counted in `attachableWithoutClaim`. `--include-other-titles` lifts only the title check; `otherTitle` counts those rows in both modes. The written value is the surviving Film id.

## Relation to ADR 0298

[ADR 0298](../adr/0298-airing-history-is-one-compact-row-per-broadcast-slot.md) says the record adds no automatic rewrite, allows a later explicit correction, and says attaching the NULL rows "would need the shared identity resolver". This is an explicit owner-approved one-off (Product Owner, chat choice picker, 25 December 2026: attach only unambiguous matches), but it **does not call the shared resolver**: it takes the Film from the history's own attached rows and vetoes on claim, redirect, reference and title disagreement. It does not read the resolver's pair-veto or retirement ledgers. It sets no rule for other writers.

## Run

```sh
node scripts/airing-history-attach.mjs                                   # dry run, reads only
npx wrangler d1 time-travel info iptv                                    # record the bookmark
node scripts/airing-history-attach.mjs --apply --confirm attach-airing-history --manifest ~/air-1132-attach.jsonl --limit 500   # canary
node scripts/airing-history-attach.mjs --apply --confirm attach-airing-history --manifest ~/air-1132-attach.jsonl
```

Credentials are `D1_BACKFILL_ACCOUNT_ID` and `D1_BACKFILL_API_TOKEN`. Statements carry 500 rows (`--batch`, at most 1,000) and stay under 90 KB. `verified` must equal `selected` (the exit code is 1 otherwise) and, after the full run, `after.attachable` should be 0. Record the dry run, the bookmark, the apply report and the manifest's line count as dated evidence; keep the manifest outside the repository.

## Stop and recovery

A write with an unknown outcome is not retried: run the same command again with the same manifest. Only NULL rows are written, so a repeat is safe.

Undo: `--revert --confirm revert-airing-history-attach --manifest <file>` sets back to NULL exactly the manifest's rows that still hold the Film it names; the manifest is written before each statement. Without the manifest the changed rows cannot be told apart from others. Time Travel restores the **whole database**, including every later write, so it is the last resort only.

Offline proof: `tests/airing-history-attach.mjs`.
