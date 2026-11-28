# AIR-622: staged L3 activation package of the three identity evidence writers (preparation), 28 Nov 2026

> **HISTORICAL, NON-EXECUTABLE EVIDENCE.** This report records dated read-only observations and the preparation reasoning of 28 Nov 2026. It is **not** an executable activation plan and no later gate may be bypassed on it. Its drain-gate proofs (gates 3, 4 and 5 below) are **withdrawn or unproved** as marked. The owner approved concept direction A (a database-enforced commit-time fence) on [29 Nov 2026](https://github.com/vladimino/iptv-watchlist/pull/1108#issuecomment-7247501279); the detailed contract is the **Proposed, not accepted** [ADR 0227](https://github.com/vladimino/iptv-watchlist/pull/1118), see also the [concept brief](air-622-commit-time-fence-concept-2026-11-28.md). Activation needs that ADR's disposition, delivery and a new owner L3 GO.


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
| Transport (historical, 16:10 UTC) | **no operator existed**: no script, route or MCP tool called `changeWriter`; the module is called by no Worker code. Delivered later by [#1103](https://github.com/vladimino/iptv-watchlist/pull/1103), see "The operator" below | repository search |

## Can the absence of incompatible versions be proven without a pause?

**Conditional: no pause and no schedule change is requested, and none is needed provided the five fresh gates below pass for each stage; this report does not prove a drain duration.** The dated observation is the plan's basis, not the drain: the compatibility boundary is 2 days old and every version since is compatible; the four-status listing of 16:08 UTC showed no instance created before the boundary (creation time alone is not attribution, gate 2) and the one running instance was created after the then-current deployment; no `discovery_intent` was open. Whether a request of an older version can still be in flight is gate 3: it needs version or invocation evidence, or a documented supported request-lifetime bound together with the complete compatible deployment history, which this report does not assert. Current EPG and Discovery activity is therefore not itself a reason to stop anything, and not itself proof of compatibility. The drain evidence is a **fresh** read taken **after** the `activate` commit of that stage (an earlier read, or elapsed time, is not evidence); how long it takes is whatever the gates need. The Diary/Watchlist/Ratings import steps of E2b are Letterboxd Sync Workflow instances: none ran at the observation and the next slot was due 21:30 UTC. Owner-run operators (the historical claim backfill) are rootless and outside coverage by design.

If the listing at GO time shows an instance whose creation precedes the boundary, or a deployment older than the boundary at any percentage, the stage stops: the minimal alternative is to wait for that single instance to end (it is named by id), not to pause EPG Sync or Discovery.

## Mandatory drain gates of the actual L3 operation (review of #1097)

The four-status listing above (`running`, `queued`, `waiting`, `paused`) is a dated observation, **not the completed drain**. The drain evidence recorded with each `drain_complete` must contain all of:

1. **Every page of every nonterminal Workflow status**, including `waitingForPause` and `rollingBack`, for all six Workflows; an unknown status or an unreadable page fails closed.
2. **Instance version attribution.** An instance's creation time alone is not enough unless its relation to the creating and executing version is established (creating version versus the version that runs its steps); otherwise the instance counts as unattributed and blocks.
3. **Older in-flight HTTP and admin invocations** covered by version or invocation evidence, or by a documented supported bound of a request's lifetime together with the complete compatible deployment history; elapsed time or the absence of open intents alone is not evidence.
4. **Deployed contents, not ancestry alone:** the 100% version's integration ancestry verified, and no intervening deployment of an incompatible version or rollback in the interval.
5. **A pinned compatible deployment interval:** no deployment and no rollback between `activate`, the drain read and `drain_complete` of a stage (a merge to `main` in that interval stops the stage; it is not re-pinned silently).

**Recovery transitions** (none automatic; the final GO package names the permitted ones and does not infer them from this report):
- A **rollback to a version without the writer**, whether the writer was `pending` or `on`, requires `break` with `breakFrom` = the real deployment timestamp of that version from the deployment history. `deactivate` is **not** the recovery of a compatibility break.
- `deactivate` is for an orderly shutdown, an interrupted `pending`, or a failed acceptance **without** a compatibility break.
- An **unknown write result** is reconciled first, by the complete change history and the exact attempted transition (writer, generation, reason, version, link, time); one read that does not show the change is not proof that nothing committed. No blind repeat, and no recovery before the reconciliation.
- Any retry or re-activation is a separate decision.

**Holdpoints per stage:** H1 after the `activate` readback, H2 the drain evidence above reviewed, H3 after the `drain_complete` readback; no silent re-pin or retry between them.

## Staged plan (one L3 GO, serial per-writer stages, holdpoints H1-H3)

The transport is the delivered operator (see below): one command at a time, one writer at a time. Control tables are never written directly. Before each stage run `--status` (it prints the full history, the digest and the checkout) and read the 100% deployment; the operator's own pins (`--expected-generation`, `--expected-schema`, `--deployed-version`, `--go`, `--operator-sha256`, `--checkout-commit`) are taken from those reads.

**Each stage is complete before the next begins, and no other control transition happens during a stage** (the operator also checks that no other writer changed across its call). A short **no-deploy / no-schema-change / no-other-control-transition hold** covers each stage from its `activate` to its `drain_complete` readback. This is a merge hold on the deployment path, **not a pause of any producer**; E2b must not hold up family (b).

| Stage | writer | steps in order | expectedGeneration | result |
| --- | --- | --- | --- | --- |
| 1 (family b prerequisite) | `discovery_decision` (E2a) | `--activate`, H1 readback, fresh drain read (all five gates) = H2, `--drain-complete`, H3 readback | 0, then 1 | generation 1, then 2 with `coverage_from` = the flip time |
| 2 (family b prerequisite) | `discovery_owner` (E2c) | the same, only after stage 1 is complete | 0, then 1 | generation 1, then 2 |
| 3 (independent) | `claim_alias_bridge` (E2b) | the same, when eligible, with its own drain read (the Letterboxd Workflow); never between the steps of another stage | 0, then 1 | generation 1, then 2 |

Fields for every call: `reason` (one line naming the stage and the GO), `deployedVersion` (the 100% version id read at that moment; a supplied evidence pin, not a Cloudflare check by the operator), `go` (the Trello comment of the GO, stored as the evidence link), `drainEvidence` (the read times and ids of the inventory) for `--drain-complete` only.

**STOP rules.** A stale generation, a failed or mismatching readback, an unexpected `pending` found at the start, or an incompatible instance in the drain read stops the affected stage only. Recovery is only the transition the GO names (see the recovery transitions above); history stays; a re-activation or an unplanned retry is a separate decision. No code rollback to a version without the writers while `pending` or `on`.

**Natural acceptance after `on` (bounded, never forced).** Per [runbook](../../runbooks/identity-evidence-writer-activation.md): a later eligible check or owner step writes its row; no eligible event leaves acceptance **unproven**, not failed. Do not run Discovery, EPG or Letterboxd to create evidence.

## Family (b) after both writers are `on`

The gap relative to the frozen cohort 13:31:25.951 UTC is **not empty** (18 `verified` rows already, growing), so the existing candidate (digest `0aafbffce38f68371779c4d92859ecda81565e7c805c88dcb23c8f8b7f960050`, run `family-b-replay-20261128133125`) cannot be kept silently. After both writers are `on` the owner decides a **new separate read-only capture GO** whose cohort is **not earlier than the later of the two verified readback upper bounds** (`bounds.readbackAt` of the operator result of each successful `drain_complete`, not merely the client `coverage_from` timestamp) with a new digest; the old digest stays historical. Late arrivals relative to the new cohort and the scoped reconciliation follow the replay evidence. The import itself stays a separate decision after [#1094](https://github.com/vladimino/iptv-watchlist/pull/1094) is delivered and a digest-specific L3 GO.

## The operator

The gap observed at 16:10 UTC (no operator) is closed by [#1103](https://github.com/vladimino/iptv-watchlist/pull/1103), reviewed at `b848e4a1`, merged as `c7dbf5c7186395b4bd4f712615128f6e3138df02` and deployed at 18:48:54 UTC as version `5f99a907-a95d-4bdc-9c7d-f9f472a1e5b5` (100%). It is a dormant, owner-run, thin transport of `changeWriter` (no raw INSERT, zero retries, exact reads, independent readback; runbook section "Production operator"). Dated pins at 28 Nov 2026 18:50 UTC, to be **re-read at GO time**: operator digest `e5b10e5cc8a5fedef00072ef647718ff9208f11fc57a8a97ac75ddd2a8eb755d` (the digest of the pinned files at that commit; not a dependency closure), the exact clean checkout commit is the one the GO names and `--status` prints, schema 55, control and change history empty (all three writers `off`, generation 0). A later merge changes the deployment and, if it touches a pinned file, the digest.

## Production permissions the GO must name

Stage 1: `activate` and `drain_complete` of E2a; stage 2: the same for E2c; stage 3: the same for E2b; each serial, one command at a time, with its holdpoints and its no-deploy/no-schema/no-other-control hold, and only the recovery transitions the GO names. Read-only: the Workflow listing, deployments, D1 SELECT. **Not covered:** any pause or hold, a schedule or Task change, a flag, a manual Discovery/EPG/Letterboxd run, a lease reset, the new capture, the import, AIR-648 route activation.

## Refreshed pins and drain-gate evidence method (read-only, 28 Nov 2026 about 20:15-20:25 UTC)

Still **preparation only (L0 reads), no GO**. Every value below is a dated observation to be re-read at GO time; none replaces the fresh reads of each stage.

| Item | Observation | Source and limit |
| --- | --- | --- |
| Checkout | `origin/main` = `fff17d0a` (#1105, AIR-697). The operator digest of the pinned files at this commit is unchanged: `e5b10e5cc8a5fedef00072ef647718ff9208f11fc57a8a97ac75ddd2a8eb755d` | `operatorSha256()` on the clean checkout; a later merge can change it |
| Deployed | one deployment at 100%: `fca808a6-d048-492f-be41-3bff2539684c`, 19:45:48 UTC, version `020d3e6e-0312-4d47-bf5d-09d9af0c4669` (no. 1124), message "#1105". Previous: `cdf48d5a` (no. 1123, #1099 at 19:16:10), `a1456371` (1122), `69624977` (1121), `5f99a907` (1120, the operator #1103, 18:48:54) | Cloudflare deployments and versions GET. The id changes with every merge |
| Compatible boundary | commit `1fb69e4` (E2b merge); its Cloudflare version is `506105e8-f141-463a-9921-bf58c867e636` (no. 1052, 26 Nov 2026 07:46:08 UTC). Version-number order is not the proof, see gate 4 | versions GET, `main` history |
| Schema and control | schema 55; `identity_evidence_writer` 0 rows, `identity_evidence_writer_change` 0 rows: all three writers `off`, generation 0 | D1 SELECT, `rows_written` 0 |
| Authority | Discovery `d1`/`open`, generation 346,025 (was 339,980 at 16:10 UTC: it advances while Discovery runs) | D1 SELECT |
| Workflows | all six (`iptv-catalog-enrichment`, `iptv-letterboxd`, `iptv-prediction-start`, `iptv-producer`, `iptv-epg`, `iptv-discovery`): no instance in `running`, `queued`, `waiting`, `paused`, `waitingForPause` or `rollingBack` (every page read, no error) | instances listing GET at one instant |
| Owner intents | 2 in total, both `receipt`, none `approved` or `running` | D1 SELECT |
| Gap after the family (b) cohort | 3,970 `discovery_decision_history` rows written after 13:31:25.951 UTC, about 200 with payload status `verified` (approximate, from a JSON extraction); latest `written_at` 18:00:57 UTC. The 16:10 figure (57 and 18) is obsolete | D1 SELECT. The old candidate digest stays historical |

### How each mandatory drain gate is evidenced (revised after the review of #1108)

**Gate 1, every nonterminal status (verified contract).** `GET /accounts/{id}/workflows/{name}/instances?status=<s>&per_page=100&cursor=<opaque>` per Workflow and status; `page` is deprecated, so the cursor from `result_info` is followed until it is absent or a page is empty. The statuses of the API enum that can still run or resume are read for all six Workflows: `queued`, `running`, `waiting`, `waitingForPause`, `paused`, `rollingBack` **and `errored`** (an errored instance may be restarted; `complete` and `terminated` are terminal). A status outside the enum, an error or an unreadable page is a STOP. Read at about 20:59 UTC: all six empty except `iptv-producer`, **43 `errored` instances** (the sampled one created 23 Nov 14:00 UTC, bound to version `c14c4a79`, older than the boundary below). Whether an errored instance is resumable and whether the Producer Workflow can commit any of the three writers' domains is **not established here** (`runProducerWorkflow` is behind `PRODUCER_DELIVERY_HOLD` and touches no Discovery decision, owner intent or claim in the code read, to be confirmed by the reviewer); at GO time every such instance must be classified by id or the stage stops.

**Gate 2, attribution.** The instance list and detail expose `version_id`, but **this report does not establish that it is the version that executes later steps** (it is the version bound at creation as observed). Therefore the rule is conservative and needs no mapping: **no nonterminal instance may exist that is not independently attributed to a compatible version, including any that appears after `activate`**; an unattributed instance blocks and the stage waits for that instance by id (no pause, no termination). `created_on` is never the proof.

**Gate 3, older in-flight HTTP/admin invocations: not provable from the available evidence; the stage STOPs before `activate` unless the capability below exists.**
- Telemetry (`view: invocations`, `$workers.scriptVersion.id`, `eventType`, `outcome`, `wallTimeMs`) is **written at completion**. It shows only finished invocations, so a maximum observed `wallTimeMs` is a measurement, **not an upper bound**, and absence of incompatible completed events after `activate` does not exclude an old request still running (the documented HTTP duration is unlimited while the client is connected; the cron limit is separate; CPU limits do not bound it). The previous revision of this section proposing that bound is withdrawn.
- Application guarantees checked in code (`src/discovery-authority.js`): a Discovery decision or owner commit is one atomic D1 batch fenced on the authority generation **read at commit** and on a live Discovery lease whose `expires_at>now` is evaluated inside the statement (`LEASE_TTL_MS` = 90 s, renewed only by the holder). This bounds *when a commit can succeed* (only while holding the live lease, and a lease row names its `lease_id`), but the lease and the batch record **no executing version**, and the generation is re-read at commit, so a very old request that acquires or renews the lease is not excluded by it. It narrows the window; it does not prove it empty.
- **Narrow missing capability:** an attribution of the version that holds the Discovery lease or runs an owner-intent request. **Alternatives proposed here and withdrawn:** executing-version tagging and a request timeout. Neither fences code that predates it, and a timeout introduced today cannot bound an already running request; logging is not enforcement. The direction that replaced them is the Proposed ADR 0227 (database fence), not accepted. Until one of them exists, writer `pending` is **not** left in place on an optimistic assumption: the GO does not include `activate`.

**Gate 4, deployed contents, not ancestry alone.** The compatibility boundary is a **commit**, not a Cloudflare id: the E2b merge `1fb69e4187ce5a9626c0b25674e6eb4d01c6ddc8` (26 Nov 2026 08:42 +01:00), the latest of the three writer merges (`git merge-base --is-ancestor` for `7d05515`, `1fb69e4`, `11e7a7d` against `origin/main`: all true at 20:50 UTC). `506105e8-f141-463a-9921-bf58c867e636` is only the Cloudflare **version id** that deploy produced. Method, read-only:
1. Versions: `GET .../workers/scripts/iptv/versions?per_page=100` (paged, `total_count` 1,125 at 20:50 UTC) for `number`, `created_on` and `annotations.workers/message`; `GET .../versions/{id}` adds `resources.script.etag`, `handlers` and `last_deployed_from`.
2. Deployments (**withdrawn as a completeness claim**; the CI sequence below is an inference, not the account's deployment history): `GET .../deployments` **retains only the 10 latest** (oldest retained 16:04:54 UTC on 28 Nov), so it **cannot be the complete history**. The CI/CD runs of `main` were proposed as the sequence for the interval, **but a dashboard or API rollback can redeploy an existing version without any upload or CI run, so they are not complete** (`gh run list --workflow CI/CD --branch main`): each run has an exact `headSha` and a `Deploy to Cloudflare` job completion time; a cancelled run (observed: `7e0196d5`, 19:39 UTC) is **not** shown to be side-effect-free: that it deployed nothing is **unproved**. Each version is joined to its commit by that run (message PR number and time must agree) and the commit must be a descendant of `1fb69e4`.
3. Content equivalence: ancestry of the commit is necessary, not sufficient. The current 100% version's `script.etag` is recorded and compared with the etag of a bundle built from the same `headSha` where Cloudflare exposes the same hash; **whether a local build reproduces the etag is not established here**, so until it is shown the claim is limited to "built by the CI run of that commit".
4. Any gradual deployment (a percentage below 100) or rollback in the interval, visible in the retained deployments and in any version whose upload has no matching CI deploy, is a STOP.
Current 100% at 20:59 UTC: `e42e27ea-f207-40de-9088-d9aba1792484`, 20:15:15 UTC, "#1107" (the deployment moved again after the observations above: `020d3e6e` was replaced). Every earlier row in this report is a dated observation.

**Gate 5, pinned interval and the stage hold (unproved: it relied on the CI sequence above, which is withdrawn).** At `activate`, at the drain read (H2) and at `drain_complete`/H3 the executor records the 100% deployment id **and** reads the full deployment history over the interval (retained deployments plus the CI/CD deploy sequence above) and the schema contract and control rows: no deployment or rollback, schema unchanged, no other control transition. Three matching snapshots are not enough; any change stops the stage and is not re-pinned silently.

**Operator path.** The delivered operator (`scripts/identity-evidence-writer-production.mjs`, runbook "Production operator") runs from the owner's checkout with the owner's local credentials (see the iptv-credentials skill); no credential is requested in chat. `--status` is read-only and must be run by the owner or an authorized session at GO time; this session ran the equivalent reads through the Cloudflare connector and did not run the operator.

### Permitted recovery transitions the owner is asked to name

Per stage and writer: `deactivate` only for an orderly shutdown, an interrupted `pending` or a failed acceptance without a compatibility break; `break` with `breakFrom` = the real deployment timestamp of the rolled-back-to version only for a rollback to a version without the writer. Unknown write result: reconcile first from the complete change history and the exact attempted transition; no blind repeat. A retry or re-activation is a separate decision. No other transition (including `activate` of another writer inside a stage) is requested.

### Request to the owner (conditional on gate 3)

An L3 GO naming this staged plan (stage 1 E2a, stage 2 E2c, stage 3 E2b independent, holdpoints H1-H3, the merge hold per stage, the recovery transitions above) on the fresh pins of that moment. Not requested here: any pause, schedule or Task change, flag, manual run, lease reset, the fresh family (b) capture (separate Read GO after both Discovery writers are `on`, cohort not earlier than the later `bounds.readbackAt`), the import (separate digest-specific L3 GO).

### Probes that were not reconciled, and errored instances (added after review)

- The Cloudflare account audit log (`GET /accounts/{id}/logs/audit`) and the current-script endpoint (`GET /workers/scripts/iptv/content/v2`) were **probed, not reconciled**: no deploy or rollback was matched against the serving versions and no content was hashed or compared. They are candidate sources, not proof.
- The 43 `errored` `iptv-producer` instances are **terminal end events, not nonterminal execution**. Whether any can be restarted, and whether a restart path could reach a writer domain, is **not established**; no restart or termination was done or authorized. They are separate from the nonterminal-status census, and no conclusion about them is drawn here.
