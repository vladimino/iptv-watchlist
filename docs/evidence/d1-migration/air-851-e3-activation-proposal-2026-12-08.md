# AIR-851 (E3): activation proposal — live readiness verification, flag not set

**Date:** 2026-12-08 (verification reads at 11:02:49 UTC, proposal prepared same day).
**Card:** [AIR-851 Canonical Availability E3](https://trello.com/c/qQWKb04u), latest scope comment 08.12 11:45 Madrid: prepare only the exact E3 activation proposal (ADR 0248 decision 12); confirm the serving Worker and the setting-and-columns predicate in the actual runtime; propose concrete generation/references/binding readbacks; **do not enable the flag** — a separate explicit owner GO is required. This file is that verification record. The plan itself is the [E3 activation runbook](../../runbooks/availability-source-refs-activation.md); nothing here was executed against production beyond the read-only L0 observations below (no writes, no SELECTs against D1 payloads, no flag/Task/Access changes).

## Prerequisites (native checklist, verified live)

All five checklist-linked cards are `complete: true` in list `Готово` (read fresh from Trello at preparation time, not from checklist ticks alone):

| Card | Title (short) | State |
| --- | --- | --- |
| [AIR-846](https://trello.com/c/W8bNBEmt) | E1a inert schema, typed source refs, rollout setting | complete, `Готово` |
| [AIR-847](https://trello.com/c/sScxLPiP) | E1v shared AIR-624 veto in resolver, coherent read-set | complete, `Готово` |
| [AIR-848](https://trello.com/c/eDTVqEDh) | E1b resolver-based binding, Discovery late attachment (inert) | complete, `Готово` |
| [AIR-849](https://trello.com/c/vgS5Xhee) | E1c coherent by-film reader, correction boundary (inert) | complete, `Готово` |
| [AIR-850](https://trello.com/c/s1l6mDEw) | E2 additive schema apply (migration 0069) | complete, `Готово` |

Upstream delivery pins (from those cards' acceptance comments): E1a merge `0d5e9121` ([#1308](https://github.com/vladimino/iptv-watchlist/pull/1308)); E1v merge `acf29b89` ([#1309](https://github.com/vladimino/iptv-watchlist/pull/1309)); E1b merge `8792f721` ([#1318](https://github.com/vladimino/iptv-watchlist/pull/1318)), deployed 2026-12-07T11:52:08Z (`8cd9c6b1-548b-4c64-8d1b-f312eb74ce20`); E1c merge `f508d92d` ([#1335](https://github.com/vladimino/iptv-watchlist/pull/1335)), deployed 2026-12-07T18:54:43Z (`20ffc0cb-b9bc-43db-840a-c9ecdf9525d2` 100%, verified 18:55:05Z); E2 migration 0069 applied ~09:40Z 8 Dec under the exact owner L3 GO, independent production acceptance PASS 10:04:03Z (v69, 702/702 definitions with only the previously approved alternate, generation 532 and counts preserved, zero non-NULL references, flag off — [apply evidence](air-850-0069-apply-2026-12-08.md)).

## Predicate in the actual runtime (code trace at `origin/main` `11f3180b`)

The one rollout predicate is `AVAILABILITY_SOURCE_REFS === 'on'` **and** the 0069 columns present on both tables (`SOURCE_REFS_PROBE_SQL` = 2), implemented identically in the separately bundled modules:

- `src/published-epg.js`: `sourceRefsRequested(env)` + `sourceRefsPresent`; stage mode pinned by the creating call (a resumed stage publishes reference-less); publish copy attachment planned after validation, before commit (`planAttachment`).
- `src/discovery-authority.js`: `sourceRefsActive(env, db)` gates the refs slot insert, the guarded binding insert (eligibility = resolver verdict; attachment = in-statement `CASE WHEN guard THEN survivor ELSE NULL`), replay, and the binder entry.
- `src/availability-binding.js`: the single binder; resolves tuples via `resolveFilmIdentityBatch(..., {pairVeto: true})` (line 59) — the AIR-847 shared predicate with the effective AIR-624 veto in the same coherent read-set — and writes only under the captured-read-set guard. Header contract: inert unless setting `on` and columns present; never creates a Film, never guesses, never unbinds.
- `src/discovery.js`: binder runs in the existing Discovery cheap pass only when `env.AVAILABILITY_SOURCE_REFS === 'on'`; cursor/lap carried in the existing cheap-pass context.
- `src/admin/discovery-recovery.js`: the E1c correction runs only behind the same predicate after the owner-gated fenced batch; inert (`null`) while off.
- `src/feature-flags.js`: registry entry `AVAILABILITY_SOURCE_REFS` (modes `off`/`on`, default `off`; absent or any other value is off and reported invalid).
- Bundle: `AvailabilityBinding` is scoped into the Worker bundle after `DiscoveryAuthority` (`scripts/bundle-scope.mjs:135`), late-bound — present in the serving build, reached only under the predicate.
- Applicability without Admission activation: `pairVeto: true` is passed only by `src/availability-binding.js` (grep over `src/` at `11f3180b`); the resolver default remains off and no Admission caller opts in. The predicate is therefore live-applicable through the E3 writers alone, satisfying ADR 0248 decision 12's gate (“after delivered E1a, E1b and E1c, E2 and the applicable live shared predicate”) without coupling E3 to any Admission cutover.

## Live L0 observation (2026-12-08T11:02:49Z, read-only MCP + wrangler deployments list)

- `probe_read`: `status ok`, `authorization: cloudflare-access-jwt-verified`, `storage: not_accessed`, `sideEffects: none`.
- `feature_flags` (registry v1): `AVAILABILITY_SOURCE_REFS` → `state: absent`, `effective: off`, `valid: true`. No other registered flag changed by this preparation.
- `epg_status`: published run `bc11a1c5-1a16-4be7-a60d-b8b5387f0021`, `phase: done`, `stage: complete`, remaining 0, failure total 0; next due `2026-12-08T16:00:00Z` (17:00 Madrid). No stage is active — the between-publications window the runbook prefers (P3) holds at proposal time; it is re-checked fresh at execution.
- Serving Worker: `0934560b-5c71-4a25-8367-ecba61c777b3` at 100% from 2026-12-08T10:44:26Z (deploy message: AIR-877 S4 (#1354), merge on `11f3180b`). This matches the AIR-850 final-acceptance pin (same version, 100%, flag absent/off at 10:44:48Z). Its ancestry contains the E1b/E1c merges above; the execution-time ancestry check is procedure P1 in the runbook.

Schema presence at proposal time rests on the AIR-850 independent acceptance (v69, columns + four indexes, zero references, 10:04:03Z today) rather than a new D1 SELECT: the MCP read surface used here exposes no arbitrary SELECT, and re-proving the columns is an execution precondition (runbook P4, SELECT-only probe), not a proposal blocker.

## Proposal decision

**Ready to propose.** Every upstream gate is delivered and serving; the predicate is in the deployed bundle; the setting is absent/off; the exact operation is one settings-only Worker variable with a settings-only rollback. The single remaining gate is the owner's explicit GO on the exact text in the runbook §5. Until then: flag untouched, no backfill, no forced publication, no consumer switch. After a GO, acceptance is natural only — first generation whose stage is created after the flip, with the runbook's bounded readbacks (complete references, closed attached/unattached partition, slot invariants, pre-flip generations untouched). E4 parity, E5 consumer cutovers and the setting's own retirement (E6d) remain separate decisions.
