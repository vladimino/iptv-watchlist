# Credits census (AIR-817 D8b)

**Status:** dormant production reader in the repository. Merging and deploying it authorizes **no** production census. The one production census is already on [AIR-897](https://trello.com/c/vdnOqIlv) as **O2 with gaps**, not pair-parity PASS. There is no second sweep. [ADR 0269](../adr/0269-c1-owns-automatic-film-credits-and-epg-credits-child-retires.md) (**Accepted**) retires the EPG `film_credits` child by C1 lifecycle transfer. Recovery step 2 is the `EPG_FILM_CREDITS_RETIRED=true` constant flip (owner GO 21 Dec 2026 ~18:26 Europe/Madrid), not a census GO. `claims.liveParity` / `claims.retirementReady` stay false.

Work item: [AIR-817](https://trello.com/c/Rqg2B3EJ). Contract: [ADR 0244](../adr/0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) D8b as amended by ADR 0269. Engine: [AIR-962](../evidence/catalog-enrichment/air-962-credits-parity-census-offline-2026-12-16.md). Envelope evidence: [AIR-817 D8b offline](../evidence/catalog-enrichment/air-817-d8b-production-envelope-offline-2026-12-21.md). Domain: [catalog enrichment](../reference/domain/catalog-enrichment.md#credits-parity-census-d8b-air-962-engine-and-air-817-production-envelope-not-runtime).

D6 ([AIR-814](https://trello.com/c/qW7SvUlp)) is Done. The production census expects a closed catch-up with `last_residual = 0`; `--run --catchup-expectation closed` stops if the live row is open, absent, or residual.

## Operators

The census engine is [`scripts/catalog-credits-census.mjs`](../../scripts/catalog-credits-census.mjs). It talks only to a reader it is given and sends only the pinned `READ_STATEMENTS` SELECT texts. The local CLI (`--sqlite FILE`) is a replica snapshot and may report `consistent`. `--status` on that file pins the engine bytes and the statement digest only.

The production reader is [`scripts/catalog-credits-census-production.mjs`](../../scripts/catalog-credits-census-production.mjs). It is a thin SELECT-only paced D1 REST wrapper over [`scripts/d1-adapter.mjs`](../../scripts/d1-adapter.mjs). It forces snapshot level `observed` (count-only membership, not proven) and refuses `consistent`. An `observed` report is not automatically retirement-ready. Nothing under `src/`, `wrangler.jsonc` or `build.mjs` imports either file.

Pinned files of the production operator (the `--operator-sha256` digest is the concatenation of their path:sha256 lines):

- `scripts/catalog-credits-census-production.mjs`
- `scripts/catalog-credits-census.mjs`
- `scripts/d1-adapter.mjs`
- `scripts/published-epg-production.mjs`

`--adapter-sha256` is the SHA-256 of `scripts/d1-adapter.mjs` alone. `--statements-digest` is the engine's `statementsDigest()`. Print all three with `--status`; the GO names the values printed on the deployed checkout, not this page.

Target: production D1 `iptv`. Transport: the existing D1 REST adapter, zero retries, `inspect()` SELECT-only, a transport guard that refuses anything that is not one SELECT / WITH…SELECT, and a 100 ms minimum interval between request starts. Writes reported by the provider stop the run.

## Commands

`--status` is local. It needs no credentials, no `--target`, and makes no network call. Exit 0 is an observation of the envelope, never an authorization.

```bash
node scripts/catalog-credits-census-production.mjs --status
```

`--estimate` is a bounded pre-read (marker, catch-up, high water, cohort, statement budget). It needs `--target iptv` and the owner's `D1_BACKFILL_*` credentials. It is not a census and does not need a GO. Load the credential file into the command only (see the credentials procedure of the repository skills) and add `NODE_USE_ENV_PROXY=1` behind a proxy.

```bash
set -a; . ~/.config/iptv/d1-backfill.env; set +a; NODE_USE_ENV_PROXY=1 node scripts/catalog-credits-census-production.mjs --estimate --target iptv
```

`--run` is the census. It is not authorized until the owner GO names this checkout and the pins `--status` printed.

```bash
set -a; . ~/.config/iptv/d1-backfill.env; set +a; NODE_USE_ENV_PROXY=1 node scripts/catalog-credits-census-production.mjs --run --target iptv \
  --by <operator id> --go <HTTPS link of the recorded owner GO> --confirm census \
  --operator-sha256 <digest> --adapter-sha256 <digest> --statements-digest <digest> \
  --max-statements <N from --estimate.budget.maxStatements, or lower> \
  --catchup-expectation closed --report-file /path/outside/repo/census.json
```

`--report-file` must be a new path (exclusive create, mode 600). The printed JSON is aggregate-only (no Film id, Person id, name or digest value) with `claims.liveParity:false` and `claims.retirementReady:false`. Copy that sanitized report onto AIR-897 before any retirement discussion.

Exit 0 is `verdict: observed` after a complete accounted walk. Exit 2 is any other verdict (`unknown` / `stop`). Exit 3 is a refusal (`usage`, digest mismatch, catch-up expectation mismatch, authority not open, write reported). After any non-zero exit, read `--status` / `--estimate` before anything else. Do not re-run `--run` as a blind retry.

## What the GO must name

Read live in the same session as the GO, never from this page:

1. D6 closed: `--estimate` shows `catchup.state=closed` and `lastResidual=0`.
2. Film/Person marker `d1` / `open`.
3. `operatorSha256`, `adapterSha256`, `statementsDigest` of the exact reviewed HEAD (`--status`).
4. Page size (default 100, cap 200), `--max-statements` (at or below the printed budget), `fieldBytes` 65536, `maxResponseBytes` 4 MiB.
5. Snapshot level `observed` (this adapter cannot claim `consistent`).
6. Catch-up expectation `closed`.
7. HTTPS GO link, `--confirm census`, `--by`, and a new report file outside the repository.

## After a successful observed report

1. Put the sanitized aggregate JSON on [AIR-897](https://trello.com/c/vdnOqIlv). That is not a second census.
2. EPG credits retirement is the AIR-817 Recovery step 2 constant flip (`EPG_FILM_CREDITS_RETIRED`), not a census GO. An `observed` report is not a retirement gate. `claims.liveParity` / `claims.retirementReady` stay false.

## Out of scope

No production census in this delivery. No second sweep. No schema, flag, Task, Access or Worker route. The EPG `film_credits` writer retirement is the separate Recovery step 2 code flip, not this census. No merge of this runbook is a census GO.

Offline proof: `tests/catalog-credits-census.mjs`, `tests/catalog-credits-census-production.mjs`.
