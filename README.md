[![Non-functional tests](https://github.com/vladimino/iptv-watchlist/actions/workflows/nonfunctional-tests.yml/badge.svg)](https://github.com/vladimino/iptv-watchlist/actions/workflows/nonfunctional-tests.yml)

# IPTV Watchlist — «В эфире»

A private film guide built from a public [Letterboxd](https://letterboxd.com/) watchlist and an XMLTV/IPTV programme. It combines films on the watchlist with recently aired and upcoming broadcasts, adds discovered catalog films and metadata, and displays personal film-taste predictions when available.

**Production:** [Cloudflare Worker `iptv`](https://iptv.vladimino.workers.dev/) behind Cloudflare Access. GitHub `main` is canonical code. **Storage authority is per domain**, not universally R2 or D1: D1 owns published programme, metadata cache, mutable prediction/rating state, owner reviews and activated discovery state as described by the current [persistence architecture](docs/architecture/persistence-and-migration.md); R2 retains Film/Person sources outside D1-owned cache and immutable bodies, events, archives and compatibility mirrors. These are **contracts**, not an assertion that every producer/activation is currently healthy. Verify live authority markers, schemas and deployment before operational claims. The historical ChatGPT Site remains a reserve, never a parallel writer. See [deployment](docs/runbooks/deployment.md), [system context](docs/architecture/system-context.md), [migration evidence](docs/evidence/d1-migration/air-319-production-cutover-2026-11-03.md) and [authorization policy](docs/process/authorization-and-escalation.md).

## What the site does

- **Programme and availability.** Displays a rolling 72-hour catch-up archive and upcoming programme, including on-air and last-chance showings. The current published EPG generation determines which broadcasts are known. The interface also supports films without a current showing.
- **Finding films.** Search by title and optionally people and plot; filter by genre, year, runtime, channels, film characteristics and availability. Saved filters, sorting and list navigation work with the film detail view.
- **Film details.** A film page includes available poster, synopsis, localized/original title, cast, director, broadcasts and saved predictions. Users can mark a film as started and compare saved characteristics with another loaded film by its canonical id. Shared mechanics and moods sit beside a two-column table of short execution values. The other film's name opens its film page, and Back returns to this comparison. A difference is not a ranking unless that dimension's own vocabulary is a quality scale. Unknown, missing, and not-applicable values are not low scores, and the comparison does not recommend similar films.
- **Personal predictions.** A versioned taste profile and film fingerprints support predicted ratings and explanations. Prediction freshness is separate from broadcast times. Actual Letterboxd ratings remain a different data source; a missing prediction or rating is not fabricated.
- **Owner data page.** `/admin` searches the films and people of the published programme and lists quality queues (missing or provisional localization, unresolved identity, missing or stale metadata), reading one pinned snapshot; some underlying GET routes can repair compatibility mirrors as documented below. Its data health view at `/admin/health` ranks the problems the bounded read-only sources can prove (stuck or waiting retries, stale metadata, missing posters, a stale programme) and names what it cannot read as unknown; it offers no action buttons. `/admin?view=health` is replaced in the browser by `/admin/health`. `/admin/posters` shows poster coverage (restorable by a verified TMDB id or not) and lets the owner run one confirmed, bounded restoration through the existing poster maintenance route. `/admin/limb` asks the owner which film one stuck discovery record is, and lists past answers («Мои ответы») for revoke. `GET /admin/limbo`, `/admin/limb/all` and `/admin/identity/revoke` redirect to `/admin/limb`. `/admin/letterboxd` lets the owner upload a Letterboxd account export and see, without any write, how fresh and complete it is and what an import would change; the archive is read in memory within that one request and stored nowhere. See the [admin read API](docs/reference/api/admin.md).
- **Status and history.** The dashboard shows coverage/freshness and processing status. An Events page presents recorded additions, removals and other lifecycle events; inferred watches are not confirmed viewing history.

Features operate on stored snapshots: opening the page does **not** run model inference or trigger an EPG sync. No audited GET or read tool writes persisted state: repairs belong to named writers (the EPG hourly ensure, `POST /api/enrichment/batch/start`). See [read side effects](docs/reference/api/read-side-effects.md) and [safe operational boundaries](docs/runbooks/deployment.md).

## Data and operations

```text
Public Letterboxd watchlist + configured XMLTV programme
                         |
                  authorized EPG sync
                         |
                Cloudflare Worker iptv
                         |
            published EPG generation in D1
                         |
                browser programme and film views
           (R2 published JSON is a mirror)

D1 discovery ledger/decisions --> verified catalog Film records
R2 immutable discovery observation segments --> D1 discovery workflow
D1 profile and Film facts --> Worker prediction executor (Workers AI, when switched on)
Prediction executor --> D1 fingerprints, versions and current pointers
D1 metadata working cache --> R2 compatibility mirror
D1 mutable ratings/viewing state --> R2 immutable ratings events
D1 owner reviews --> R2 compatibility mirror
```

The Worker publishes a coherent EPG generation in D1 before switching the D1 published pointer. While D1 is the active EPG authority, published R2 JSON is a compatibility mirror, not a fallback source of truth. Candidate scoring and TMDB detail verification are separate: an ambiguous match does not automatically become a canonical film. Discovery continues in bounded chunks **only after explicit requests**.

Scheduling and orchestration are **domain-specific**: Cloudflare Cron/Workflows own each activated domain independently, and the former external ChatGPT Scheduled Tasks are retired. Check the live producer mode, Task registry and Worker read model; deploy alone neither invokes external Tasks nor proves a production data job succeeded. Fenced writer transitions, cron guards and recovery are documented in [scheduling](docs/architecture/scheduling-and-orchestration.md), [deployment](docs/runbooks/deployment.md), and [MCP contract](docs/reference/api/mcp.md).

Letterboxd ratings refresh is a distinct, gated operation. HTTP 403 must not be bypassed; previously successful rating generations are retained when a new fetch cannot complete. See the [ratings contract](docs/reference/integrations/letterboxd-ratings.md).

## Local development

Requires Node.js 20 or later. `npm test` additionally needs the `sqlite3` command-line tool, because the D1 schema and repository tests shell out to it; `npm run dev` does not. GitHub Actions' Ubuntu runner ships it, and Claude Code cloud sessions install it through `.claude/hooks/session-start.sh`. The runner checks the shell before the first test and, on macOS, prefers Homebrew's `sqlite` (`brew install sqlite`) over the one Apple ships, which fails the check; see [the sqlite3 shell of the test suite](docs/runbooks/local-setup.md#the-sqlite3-shell-of-the-test-suite). The non-functional suite (`npm run test:nonfunctional`) needs Node 22.5 or later for its production-size memory scenarios. Local development uses fixture data in a local R2 bucket and a local D1 database (both Miniflare, never remote); a private production snapshot is not needed.

```bash
npm ci
npm test
npm run build
npm run dev
```

`npm test` runs the core suite: each self-contained test file in its own Node process, at most `min(6, ceil(1.5 × CPUs))` at a time, and names every failing file with its exit code or signal and its output. `npm test -- --suite non-functional` (or `npm run test:nonfunctional`) runs mutant-kill checks, measurements and extended rehearsals. `--kind mutation|performance|rehearsal` selects one group. `npm test -- --suite all` (or `npm run test:all`) runs core and then that suite; a full pass on an unchanged working tree may record optional local diagnostic provenance ([local setup](docs/runbooks/local-setup.md)). Local pushes run no tests; required GitHub core CI and independent review gate merge, and the nightly non-functional workflow continues independently. `npm test -- --serial` runs one file at a time in name order, `--jobs N` (or `TEST_JOBS`) sets the number of workers and `--timeout-ms N` (or `TEST_TIMEOUT_MS`) the per-file limit, 300000 ms by default. A failed file and that per-file timeout fail the run. Each run (and each stage of `--suite all`, and each shard) creates one private temporary root `iptv-run-XXXXXX` inside the OS temp directory and gives it to every test file as `TMPDIR`, `TMP`, `TEMP` and `IPTV_TEST_RUN_ROOT`, so `os.tmpdir()` directories and SQLite/Miniflare/workerd files land there. As its last step, after the child processes are stopped, the runner deletes exactly that directory, also after a failure, a timeout and a handled SIGINT/SIGTERM, keeps the exit code and the output, and prints how many files and bytes it removed (also in `IPTV_TEST_REPORT` and the CI step summary). It never deletes by glob, prefix or age, never follows a symlink and never touches a directory it did not create; a cleanup error is logged and does not change the result. SIGKILL, power loss or a crash cannot be handled and leave the root behind. Set `IPTV_TEST_KEEP_TMP=1` to keep the root for debugging (its path is printed) and remove it yourself. A wall-clock or percentile bound does not, because those checks are outside the core suite. See the [test runner evidence](docs/evidence/ci/test-runner-air-378-2026-11-07.md) and the [suite classification](docs/evidence/ci/air-490-nonfunctional-suite-2026-11-15.md).

The development server starts at `http://127.0.0.1:8787`. For fixture behavior, watch mode, private snapshot isolation and safe reset instructions, follow [local setup](docs/runbooks/local-setup.md). Keep credentials in the appropriate local or Cloudflare environment; never commit them.

## Repository and documentation

| Entry point | Purpose |
| --- | --- |
| [Documentation home](docs/README.md) | Map of maintained docs and historical evidence |
| [Architecture diagrams](docs/architecture/README.md) | Thirteen implemented pages covering system context, runtime, security, EPG, identity, predictions, data, UI and failures |
| [ADR register](docs/adr/README.md) | Accepted architectural decisions and their evidence |
| [Technical reference](docs/reference/README.md) | API, domain, data and integration contracts |
| [Runbooks](docs/runbooks/README.md) | Deployment, safe operations and recovery |
| [Process](docs/process/README.md) | Delivery, review and Trello conventions |
| [Evidence registry](docs/evidence/README.md) | Dated experiments, parity and verification reports |
| [Agent guide](AGENTS.md) · [Contributing](CONTRIBUTING.md) | Repository rules and contributor workflow |

Code lives in `src/`, the browser interface in `public/`, reviewed public localization data in `data/`, tests in `tests/`, and reproducible build logic in `build.mjs`. GitHub Actions in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs the core suite and the build for PRs and publishes a tested artifact on `main`. [`.github/workflows/affected-tests.yml`](.github/workflows/affected-tests.yml) adds the non-functional tests a PR can affect. [`.github/workflows/nonfunctional-tests.yml`](.github/workflows/nonfunctional-tests.yml) runs the non-functional suite every 4 hours and on demand; it does not deploy and it does not gate the deploy. [`wrangler.jsonc`](wrangler.jsonc) declares the Worker and production R2 binding.

**Safety:** [authorization levels L0–L3](docs/process/authorization-and-escalation.md) permit verified side-effect-free observations and approved routine delivery without repeated owner prompts; new production remediation requires an explicit bounded contract and high-impact writes/migrations/security changes require an owner-approved plan. This documentation change grants no new writer or Access capability. A successful deploy does not authorize unrelated data operations. Code rollback does not revert R2/D1 data, D1 authority markers or external Scheduled Tasks; each authority revert requires its own fenced approval.
