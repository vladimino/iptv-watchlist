# AIR-622: staged L3 activation package of the three identity evidence writers (preparation), 28 Nov 2026

**Status:** preparation only (L0 reads). **Nothing here is a GO, an activation, a pause, a capture or an import**; every transition below needs the owner's L3 GO naming this staged plan. Every value is a dated observation and must be re-read at GO time. Rules and rollback: [activation runbook](../../runbooks/identity-evidence-writer-activation.md), ADR 0215 decision 4.

## Live observations (read-only, 28 Nov 2026 16:01-16:10 UTC)

| Item | Observation | Source and limit |
| --- | --- | --- |
| Code | E2a `7d05515` (#1024), E2b `1fb69e4` (#1022), E2c `11e7a7d` (#1023) are ancestors of `origin/main` (`c5b58ddc`, PR #1095) | `git merge-base --is-ancestor` on a full (unshallowed) clone |
| Deployed | one deployment at 100%: version `28fe7d00-ead3-456b-98a1-fb502cc1a274`, 16:04:54 UTC, message "PR #1095" | Cloudflare deployments GET. Each merge to `main` redeploys, so this id changes before a GO |
| Compatible boundary | the first deployed version containing all three writers is `506105e8-f141-463a-9921-bf58c867e636` (version no. 1052, 26 Nov 2026 07:46:08 UTC, the E2b merge, the latest of the three). Every later version (current no. 1116) descends from it | Cloudflare versions GET plus linear `main` history |
| Schema and control | schema 55; `identity_evidence_writer` 0 rows, `identity_evidence_writer_change` 0 rows: all three writers `off`, generation 0 (absent) | D1 SELECT, `rows_written` 0 |
| Authority | Discovery `d1`/`open`, generation 339,980 | D1 SELECT |
| Workflows | `running`/`queued`/`waiting`/`paused` instances of all six Workflows: none, except `discovery_65010616c16b4621b602d14a15cb4f46_2` created 16:08:23 UTC (after the 16:04:54 deployment, so a compatible version) | Cloudflare Workflows instance listing GET at about 16:08:50 UTC. A read at one instant, not proof of absence afterwards |
| Owner intents | 2 in total, 0 `approved` or `running` | D1 SELECT |
| Letterboxd Sync | slot `2026-11-28T1630` closed 15:32:47 UTC, lease not live, next slot due 21:30 UTC (22:30 Madrid) | `ratings_sync_status` (read) |
| Gap after the family (b) cohort | 57 `discovery_decision_history` rows written after 13:31:25.951 UTC (writer `resolver_chunk`, 16:04-16:09 UTC), of which **18 are `verified`** (10 `tmdb_detail`, 8 `known_epg_alias`) | D1 SELECT, still growing while Discovery runs |
| Transport | **no operator exists**: no script, route or MCP tool calls `changeWriter`; the module is called by no Worker code | repository search |

## Can the absence of incompatible versions be proven without a pause?

**Yes, at natural operation, no pause and no schedule change.** The compatibility boundary is 2 days old and every version since is compatible, so an incompatible producer could only be (a) a Workflow instance created before 26 Nov 07:46 UTC or (b) a request of such a version. The Workflow listing (four statuses only, see the mandatory gates below) shows no such instance (the one running instance was created after the current deployment), no `discovery_intent` is open, and a Worker request does not live for days. Current EPG and Discovery activity is therefore not a reason to stop anything. The drain evidence is a **fresh** listing and intent read taken **after** the `activate` commit (an earlier read, or elapsed time, is not evidence), so the real drain duration is one inventory read, not hours. The Diary/Watchlist/Ratings import steps of E2b are Letterboxd Sync Workflow instances: none runs now and the next slot is due 21:30 UTC, and any such instance would be of a compatible version. Owner-run operators (the historical claim backfill) are rootless and outside coverage by design.

If the listing at GO time shows an instance whose creation precedes the boundary, or a deployment older than the boundary at any percentage, the stage stops: the minimal alternative is to wait for that single instance to end (it is named by id), not to pause EPG Sync or Discovery.

## Mandatory drain gates of the actual L3 operation (review of #1097)

The four-status listing above (`running`, `queued`, `waiting`, `paused`) is a dated observation, **not the completed drain**. The drain evidence recorded with each `drain_complete` must contain all of:

1. **Every page of every nonterminal Workflow status**, including `waitingForPause` and `rollingBack`, for all six Workflows; an unknown status or an unreadable page fails closed.
2. **Instance version attribution.** An instance's creation time alone is not enough unless its relation to the creating and executing version is established (creating version versus the version that runs its steps); otherwise the instance counts as unattributed and blocks.
3. **Older in-flight HTTP and admin invocations** covered by version or invocation evidence, or by a documented supported bound of a request's lifetime together with the complete compatible deployment history; elapsed time or the absence of open intents alone is not evidence.
4. **Deployed contents, not ancestry alone:** the 100% version's integration ancestry verified, and no intervening deployment of an incompatible version or rollback in the interval.
5. **A pinned compatible deployment interval:** no deployment and no rollback between `activate`, the drain read and `drain_complete` of a stage (a merge to `main` in that interval stops the stage; it is not re-pinned silently).

**Recovery transitions** (one per state, none automatic): `pending` interrupted or mismatching: `deactivate` (back to `off`, history stays); `on` with a failed acceptance or a rollback to a version without the writer: `deactivate`, or `break` with `breakFrom` from the deployment history; any retry or re-activation is a separate decision. **Holdpoints per stage:** H1 after `activate` readback, H2 the drain evidence above reviewed, H3 after `drain_complete` readback; no silent re-pin or retry between them.

## Staged plan (one L3 GO, holdpoints H1-H3)

Re-read before each step: `readWriter` and `readWriterChanges` (or the equivalent D1 SELECT) for `expectedGeneration`; the 100% deployment for `deployedVersion`. Control tables are never written directly.

| Stage | writer | step | expectedGeneration | result |
| --- | --- | --- | --- | --- |
| 1 (family b prerequisite) | `discovery_decision` (E2a) | `activate` off to pending | 0 | generation 1 |
| 1 | `discovery_owner` (E2c) | `activate` | 0 | generation 1 |
| holdpoint H1 | | readback control and change rows of both (state `pending`, generation 1, reason, version, link) | | |
| H2 | | **drain gate**: fresh Workflow listing + intents + deployment read (above), recorded as `drainEvidence` | | |
| 1 | `discovery_decision` | `drain_complete` pending to on | 1 | generation 2, `coverage_from` = flip time |
| 1 | `discovery_owner` | `drain_complete` | 1 | generation 2 |
| H3 | | readback generation and `coverage_from` of both | | |
| 2 (independent of family b) | `claim_alias_bridge` (E2b) | `activate`, readback, own drain gate (fresh listing of the Letterboxd Workflow), `drain_complete`, readback | 0, then 1 | generation 1, then 2 |

Fields for every call: `reason` (one line naming the stage and the GO), `deployedVersion` (the 100% version id read at that moment), `evidenceLink` (the Trello comment of the GO), `drainEvidence` (the read times and ids of the inventory) for `drain_complete` only. Stage 2 may run before, after or in parallel with stage 1; its drain or acceptance never delays stage 1.

**STOP rules.** A stale generation, a failed or mismatching readback, an unexpected `pending` found at the start, or an incompatible instance in the drain read stops the affected stage only. Recovery is `deactivate` (also recovers an interrupted `pending`) or `break` by the agreed plan; history stays; a re-activation or an unplanned retry is a separate decision. No code rollback to a version without the writers while `pending` or `on`.

**Natural acceptance after `on` (bounded, never forced).** Per [runbook](../../runbooks/identity-evidence-writer-activation.md): a later eligible check or owner step writes its row; no eligible event leaves acceptance **unproven**, not failed. Do not run Discovery, EPG or Letterboxd to create evidence.

## Family (b) after both writers are `on`

The gap relative to the frozen cohort 13:31:25.951 UTC is **not empty** (18 `verified` rows already, growing), so the existing candidate (digest `0aafbffce38f68371779c4d92859ecda81565e7c805c88dcb23c8f8b7f960050`, run `family-b-replay-20261128133125`) cannot be kept silently. After both writers are `on` the owner decides a **new separate read-only capture GO** (cohort not earlier than the later `coverage_from`) with a new digest; the old digest stays historical. Late arrivals relative to the new cohort and the scoped reconciliation follow the replay evidence. The import itself stays a separate decision after [#1094](https://github.com/vladimino/iptv-watchlist/pull/1094) is delivered and a digest-specific L3 GO.

## Gap: the operator

`changeWriter` needs `env` with a D1 binding (`prepare().bind()` and `batch`) and nothing delivers it against production. The recommended minimal step, before the GO, is a thin owner-run operator in the pattern of the existing production operators (status by default, `--apply` with pinned account and database ids, `expectedGeneration`, `deployedVersion`, `reason`, `evidenceLink`, readback), with an offline test over the real migration 0042 replay; it adds no runtime gate and no route. A raw `INSERT` of the change row through a generic D1 query tool would repeat the statement without the validation of `changeWriter` and is not proposed.

## Production permissions the GO must name

Stage 1: two `activate`, two `drain_complete` (E2a, E2c) with their holdpoints. Stage 2: the same for E2b. Read-only: the Workflow listing, deployments, D1 SELECT. **Not covered:** any pause or hold, a schedule or Task change, a flag, a manual Discovery/EPG/Letterboxd run, a lease reset, the new capture, the import, AIR-648 route activation.
