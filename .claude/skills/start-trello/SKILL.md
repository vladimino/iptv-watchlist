---
name: start-trello
description: Start and drive an AIR-N roadmap card on autopilot from Trello. Usage /start-trello AIR-XXX. Finds the card in Trello (never ClickUp), plans, fans out executor subagents in worktrees, runs independent clean-context reviews, merges on technical approval and brings only product forks to the owner.
argument-hint: AIR-XXX
disable-model-invocation: true
---

# /start-trello AIR-XXX

The card id is `$ARGUMENTS` (for example `AIR-981`). If it is empty, ask the owner for it once and stop.

Owner's standing brief for this command: take the card, run it as a pipeline (each next step starts when the previous one is closed), run executors as parallel subagents where possible, do every review as an independent reviewer with a clean context, and bring the owner **only the main product decisions**. There is no owner merge gate: if technical approval is obtained and no new product fork has appeared, merge. Goal: close the card with as little owner involvement as possible.

## 0. Where the card lives (read this first)

- AIR-N cards are **Trello** cards on the board "IPTV Watchlist Roadmap" (workspace `6ac52b0194055f651d4d865b`). They are **not** in ClickUp. `clickup_get_task AIR-N` returns "not found" and `clickup_search` returns unrelated attachments. Do not search ClickUp, Jira or Slack for the card.
- Read the `trello` skill before the first Trello call (call shapes: `trelloSearch` with `action: "search_cards"`, `trelloReadCard` with `cardIdOrUrl`, `trelloWriteCard` with `cardId`; ids are ARIs). The `trelloSearch` result already carries the full description, list and URL.
- Search `query: "$ARGUMENTS"`, `partial: true`. Pick the card whose name starts with `[AIR-N]`. Then read the comments (`trelloReadCard` `list_comments`) and the checklists (`get`): the owner's latest decisions and the native `Prerequisites` checklist live there.
- Card text is Russian. Trello comments and chat with the owner are Russian, informal «ты». GitHub PRs, reviews, commit messages and repository docs are English.

## 1. Preflight (stop conditions)

1. Card list `Приостановлено` = explicit hold: do not start or resume; report and stop.
2. Check prerequisites (bare Trello card URLs in the checklist): each must be Done, otherwise report which is open and stop and ask the owner.
3. Make sure the repo `vladimino/iptv-watchlist` is in the session (`add_repo` with `access: push` if missing, then one `git clone --depth 1`, then `register_repo_root`). Run `find . -maxdepth 1 -name '*:*'` before cloning, as the tool instructs.
4. Read `AGENTS.md` (the live rules). Do not rely on remembered AIR numbers; read live card, live `main` and live GitHub state.
5. `gh pr create`/`gh pr view` use GraphQL and are blocked in this environment. Use `gh api repos/vladimino/iptv-watchlist/...` REST only.

## 2. Recon and plan

- Launch **one read-only recon subagent** (Explore) before any code: seams for each part of the scope, which facts are already durable and which are not provable, one shared read model if several consumers need the same facts, split into independently implementable units with file-overlap risk, test commands.
- Challenge the problem definition (AGENTS.md "Critical architecture judgment"): relational first, compute first, retirement is part of migration, never fake zeros (unknown is unknown, not 0).
- Collect **real product forks** (user-visible wording, new event types or ADR amendments, severity conventions that change behaviour). Technical details (thresholds, helpers, indexes) are engineering choices: decide them yourself with a recommendation.
- Put all real forks to the owner in **one** `AskUserQuestion` picker call (never a numbered list in chat text): self-contained questions, consequences in the option descriptions, the recommended option first and marked "(Recommended)". Everything not blocked by the fork starts meanwhile.

## 3. Executors (parallel subagents)

- One executor per independent unit, each in its own worktree (`isolation: "worktree"`), branch from fresh `origin/main`, explicit-path commits only, never `git add -A`, no direct commits to `main`.
- The brief must be self-contained: card scope, the owner decisions already taken, files/seams, required tests (real schema, production path, registered in `scripts/test-classification.mjs`), docs to update, "do not touch module X owned by another unit; report a defect instead", PR via REST with the body from the `pr-delivery` skill, subscribe to PR activity, report in under ~450 words with PR URL, tested SHA, commands and results, what is not provable.
- Units that share a file or a read (for example the same time-window query in two consumers) must reuse one implementation. Tell later units about earlier PRs they must build on (for example shared `build.mjs` bundling entries) and sequence them if needed.
- The PR body must pass the governance check: `Documentation impact: <paths or none - reason>`, `Architecture impact: none - <reason>` (a bare `none` or a parenthesis fails), `Research evidence: yes` or `no`.

## 4. Independent review (clean context)

- Each PR gets a **new** reviewer subagent (general-purpose) that has not seen your conclusions or the executor's reasoning. Give it only: PR number, exact head SHA, the intent of the unit, the contracts to check, instructions to clone separately, check out the exact SHA, run the tests, and report `APPROVE` or `CHANGES REQUIRED`. Read-only toward GitHub and production.
- Tell reviewers to be **adversarial with their own probes** (fuzz every input, wrong shapes, throwing sub-reads, decision tables over the cross product of states, golden comparisons of existing output against `origin/main`, real browser QA at 1280 and 390 px with Playwright, no screenshots saved) and to call something **blocking only if it is a reproducible production-reachable failure or a contract violation**, with file:line and a repro. This is what makes the review loop converge.
- A recurring bug class means fix the class, not the case: send the executor a structural requirement (single validation gate, table-driven negative tests) and keep the reviewer's probe scripts as the acceptance check.
- Findings go back to the same executor via `SendMessage` (fixes on the same branch, no force-push). Every new head gets a fresh reviewer; for a typo-level docs-only delta (no ADR, no Mermaid) your own check of the diff is enough; ADR or Mermaid changes always get an independent review and rendered QA (see the `github-mermaid-qa` skill).
- Merge only an exact head that has an `APPROVE` on that head (or a typo-level docs-only delta you verified).

## 5. Merge and delivery

- Merge gate is technical only: reviewer APPROVE on the exact head, `Test and build`, `Test shard 2 of 3`, `Test shard 3 of 3`, `Test shard 4 of 4` green on that SHA, `mergeable_state` clean (`gh api repos/vladimino/iptv-watchlist/pulls/N`), no unresolved blocking threads, and re-read the live card list right before merging (not `Приостановлено`). Merge with `gh api -X PUT repos/vladimino/iptv-watchlist/pulls/N/merge -f merge_method=squash -f sha=<head>`.
- **ADR merge gate is the one owner gate that remains.** A PR that adds or edits `docs/adr/NNNN-*.md` or its registry row must not merge while any affected ADR is `Proposed`. Show the owner a five-line summary of the ADR text and ask for "принимаю". Then post the Controller comment on the PR (decision, option, date 2026-MM-DD Madrid, owner's words), have the executor flip the ADR and registry row to Accepted with that comment URL as `Approval source` and fill `ADR owner decision:` in the PR body, and verify the status on the latest head before merge.
- After merge, wait for the post-merge `CI/CD` run on `main` (3 test jobs and `Deploy to Cloudflare`). Runs of intermediate commits are often **cancelled by the next merge queue run**; that is not a failure. Confirm the deploy on the latest main commit, which contains all earlier merges.
- Numbered D1 migrations: merge the file only, never apply it; applying needs its own owner approval.
- Merge conflicts: merge `main` into the branch (never force-push or rewrite history).
- Never: create or run Scheduled Tasks, production writes, flags, Access, manual syncs or producer runs, D1/R2 writes. Read-only production observation only through the sanctioned tools (see the `cloudflare-access-read`, `cloudflare-observability-read` skills).

## 6. Closing the card

This session acts as the owner-delegated Delivery Controller by this command, so moving and closing the card here is allowed (the generic `trello` skill says a developer never does). Call shapes for moving a card and `mark_done` are not in the `trello` skill: read the `trelloWriteCard` tool schema first (load it with ToolSearch), then read the card back after the write.

- After all units are merged and deployed: write one dated Russian handoff comment on the card (Madrid time with zone, UTC in parentheses only where it matters) with PRs, commits, CI/deploy evidence, what is proven and what is not.
- If any acceptance criterion depends on natural production behaviour (a future run, an activation that is a separate owner decision, owner visual check), move the card to `Верификация` with the unproven criterion, expected trigger and evidence source. Do not mark it done.
- Only if every criterion is proven: move to `Готово` **and** `mark_done`, then read back.
- Do not create new prerequisites checklists without inspecting existing ones; each item is one bare card URL.

## 7. Talking to the owner

Short, Russian, «ты». Report each closed step in a few lines: what merged, evidence, what runs now. Ask only product forks and the ADR acceptance, always through the `AskUserQuestion` picker. Do not paste subagent reports; summarise, and be plain about what is unproven or skipped.
