# Published EPG stage row cleanup (one-off, AIR-1133)

Removes the rows of `published_epg_stage_row` that belong to stages already `published`. The publisher now deletes them in its commit batch; these are the ones the earlier code left ([census](../evidence/d1-migration/air-1133-epg-stage-rows-census-2026-12-25.md)). The page authorizes nothing: the apply needs an owner approval of this operation.

## What it touches

[`scripts/published-epg-stage-cleanup.mjs`](../../scripts/published-epg-stage-cleanup.mjs) deletes staging rows only. Stage headers, `published_epg_stage_chunk`, the generation, show, member and document tables and the authority marker are unchanged. No reader uses the rows of a published stage. There is no migration.

What is lost: the rows of a stage superseded by a later same-run replacement are also the only copies of that run's earlier programme documents and members, and possibly of earlier shows. `showRowsNotLive` measures the shows only; documents and members are not counted. Export them first if they must be kept: the delete is not reversible by the script.

## Preconditions

1. The publisher that deletes its own rows is deployed.
2. `D1_BACKFILL_ACCOUNT_ID` and `D1_BACKFILL_API_TOKEN` are loaded in the environment.
3. Note the D1 size and the current Time Travel bookmark.

## Procedure

1. Dry run (reads only): `node scripts/published-epg-stage-cleanup.mjs`. Record `stagesWithRows`, `publishedRows`, `liveClaims`, `totals` and `showRowsNotLive`.
   - `showRowsNotLive` counts the distinct slots (channel, start) whose staged Film the live rows of its run no longer hold, computed with one bounded read per stage. Above zero, the staging rows are the only copy of those scheduled slots. [ADR 0298](../adr/0298-airing-history-is-one-compact-row-per-broadcast-slot.md) keeps airing history, so put the number to the owner before the apply. The apply refuses (`history_loss_not_acknowledged`) unless it carries `--acknowledge-history-loss`, which is added only after the owner accepted that loss.
2. After the owner approval: `node scripts/published-epg-stage-cleanup.mjs --apply --confirm-go --expect-stages N --expect-rows M`, with N and M from step 1. `--max-stages K` bounds one run.
3. Each stage is one batch that first asserts no live claim on any stage and that the stage is `published`, then deletes its rows; the script reads back zero rows for it before the next one.
4. Dry run again: `publishedRows` is 0, `headers`, `publishedHeaders` and `chunks` did not fall. Record the D1 size.

## Stops and resume

- `stopped: live_claim`, or a `CHECK constraint failed` error: a publication is in progress. Nothing of that batch was applied. Wait and start again at step 1.
- `pins_moved`: the cohort changed since the dry run. Start again at step 1.
- A write with an unknown outcome is never retried by the script. Start again at step 1; the dry run shows what is left, and repeating a delete is harmless.

## Retirement

After the final dry run answers zero, delete the script, `tests/published-epg-stage-cleanup.mjs` with its classification entry and this page in one pull request, and keep the dated evidence with the before and after figures.
