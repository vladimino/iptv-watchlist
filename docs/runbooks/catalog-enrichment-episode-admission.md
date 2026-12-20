# Catalog Enrichment episode admission (AIR-739)

**Status:** dormant operator in the repository. Merging and deploying it authorizes **no** production write. The first open `catalog_enrichment_episode` row is a separate owner L3 GO. This page does not invent that GO. Migration 0088 is already applied ([AIR-738](https://trello.com/c/Dcbdlf40), 20 Dec 2026); **do not re-apply it**.

Work item: [AIR-739](https://trello.com/c/xx13311j). Contract: [ADR 0247](../adr/0247-catalog-enrichment-episode-is-a-domain-entity-with-one-generation-counter.md) decision 7, [ADR 0268](../adr/0268-catalog-enrichment-hourly-episode-progress.md) (Accepted 2026-12-20). Schema: [0088 apply](catalog-enrichment-episode-0088-apply.md).

## What admission is

The gate is the first open episode row, not a Worker flag and not a cron. `openAdmission` inserts `lower_gen = COALESCE(attempt_gen, 0) + 1` in **one** statement, only while Events authority is `d1` and no open row exists. Runtime never calls it. After that row exists, the drain and reconcile `deliverOwed` path publishes warning, error, hourly progress of completed UTC hours with useful work, and residual-final. An empty hour publishes nothing. Code rollback does not delete the row or any Event. Stopping is `stopAdmission` under a **separate** GO.

## Operator

Thin CLI: `scripts/catalog-enrichment-episode-admission-production.mjs`. It adds no admission SQL. It runs `episodeAdmissionPreflight` and `admitEpisode` of `src/catalog-enrichment-episode-admission.js` (`openAdmission` in `src/catalog-enrichment-episode-d1.js`). The Worker does not import the admission module. Pinned files (the `--operator-sha256` digest):

- `scripts/catalog-enrichment-episode-admission-production.mjs`
- `src/catalog-enrichment-episode-admission.js`
- `src/catalog-enrichment-episode-d1.js`

Target: production D1 `iptv`, UUID `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. Transport is the same strict D1 REST adapter as the rated activation operator. `--status` writes nothing. `--admit` is the one write.

Load the owner's credential file into the command only (see the credentials procedure of the repository skills) and add `NODE_USE_ENV_PROXY=1` behind a proxy.

```bash
set -a; . ~/.config/iptv/d1-backfill.env; set +a; NODE_USE_ENV_PROXY=1 node scripts/catalog-enrichment-episode-admission-production.mjs --status --target iptv
```

`--status` is strictly read-only. Exit 0 is a successful observation, never an authorization to admit. It prints the operator digest, schema / episode-schema / Events route, open `lower_gen`, episode row count, `attempt_gen`, live lease and control, and `decision`: `ready`, `already_open` or `blocked` (`schema_not_applied`, `authority_not_d1`, `authority_unavailable`, `unavailable`).

```bash
set -a; . ~/.config/iptv/d1-backfill.env; set +a; NODE_USE_ENV_PROXY=1 node scripts/catalog-enrichment-episode-admission-production.mjs --admit --target iptv --by <operator id> --go <HTTPS link of the recorded owner GO> --confirm admit --operator-sha256 <digest printed by --status>
```

`--admit` is not authorized until the owner GO names this checkout, the printed `--operator-sha256`, `--target iptv`, and `--confirm admit`. Exit 0 is `opened` (including a replay that finds the row already open, `already: true`, `writes: false`). Exit 3 is a refusal; `retry: false`. After any non-zero exit, read `--status` before anything else. Do not re-run `--admit` as a blind retry.

Derive the digest on the deployed checkout:

```bash
node -e "import('./scripts/catalog-enrichment-episode-admission-production.mjs').then(o=>console.log(o.operatorSha256()))"
```

## Preflight the GO must name

Read live in the same session as the GO, never from this page:

1. Schema 0088 applied, `episodeSchema` `active`, episode table empty or already holding the one open row this GO intends (a second open row is refused by the insert).
2. Events authority `d1`. Any other marker, or an unreadable marker, is a stop.
3. Compatible Worker version serving (hourly path and episode writer deployed). A deploy never inserts the row.
4. Catalog Enrichment control and lease as observed: admission does not start a producer, reset a lease, or wait for idle. Concurrent ticks are a status fact.
5. Operator digest of the exact reviewed HEAD.

## After a successful insert

Natural acceptance is a later observation, not this command: a busy episode should show one progress card per completed UTC hour of useful work, silence on empty hours, at most one warning and one error, and one residual-final at a confirmed idle or control stop. Do not run a producer or invent ticks to clear the queue.

## Out of scope

No re-apply of 0088. No Worker flag. No new cron or Scheduled Task. No Access change. No `stopAdmission`. No merge of this PR is an admit GO.

Offline proof: `tests/catalog-enrichment-episode-admission.mjs`, hourly cases in `tests/catalog-enrichment-episode-d1.mjs`.
