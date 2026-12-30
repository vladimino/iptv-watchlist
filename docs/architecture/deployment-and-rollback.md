# Deployment and rollback boundaries

**Scope:** normal GitHub Actions code delivery, not production data recovery. Verified from [workflow source](../../.github/workflows/ci.yml), [Wrangler configuration](../../wrangler.jsonc), [deployment runbook](../runbooks/deployment.md) and [ADR-0003](../adr/0003-github-ci-deployment.md).

```mermaid
flowchart TD
    change["Pull request to main"]
    checks["Test and build: npm ci, tests, build"]
    review["Review and merge approval"]
    main["Push / merge to main"]
    verify["Test and build on main"]
    artifact["Verified dist artifact"]
    fresh{"Is SHA still main HEAD?"}
    creds["Cloudflare Prod: token/settings preflight"]
    deploy["Wrangler: deploy Worker iptv"]
    skip["Skip stale deployment"]
    codeRollback["Separate approved code rollback"]
    data["R2 data / external Tasks / Access policy"]
    change --> checks --> review --> main --> verify --> artifact --> fresh
    fresh -->|no| skip
    fresh -->|yes| creds --> deploy
    deploy -.->|if authorized recovery needed| codeRollback
    codeRollback -.->|does not revert| data
    classDef warning fill:#fff3e6,stroke:#b68036,color:#633b0d
    class data warning
```

The tests of the `Test and build` box run as four shards in four jobs: `Test and build` (shard 1, also the build and the artifact), `Test shard 2 of 3`, `Test shard 3 of 3` and `Test shard 4 of 4`. Two names keep "of 3" because they are required checks of the ruleset on `main`; the split itself is four. The deploy job needs all four. A pull request also runs the affected non-functional tests in a separate workflow, which no deploy needs. Removing a required shard job has a fixed [order](../runbooks/deployment.md#removing-a-required-test-job). The diagram shows them as one step: the gate before the artifact is unchanged.

PR checks do **not** publish to Cloudflare. A successful `main` run builds and uploads a verified artifact; the deploy job consumes that artifact, checks freshness, performs credentials/settings preflight and deploys only on `main`. The freshness check limits stale publishes but is not atomic with publication.

A successful deploy proves **code publication**, not EPG completion, prediction execution, scheduled-task state, OAuth configuration changes or any R2/D1 migration. Rollback of the Worker version cannot undo persisted R2 or D1 data, D1 authority markers, restore external ChatGPT Tasks or alter Cloudflare Access policies. Production recovery remains governed by the [rollback runbook](../runbooks/recovery/cloudflare-worker-rollback.md) and separate owner approval.

**Boundary:** per-domain D1 authority cutovers are done and are not part of this diagram; a deploy or code rollback changes none of them, and an authority revert needs its own fenced, owner-approved procedure ([authority per domain](persistence-and-migration.md#authority-per-domain), [recovery](../runbooks/recovery/d1-authority-and-time-travel.md)). See [migration ADR](../adr/0017-staged-d1-migration.md).
