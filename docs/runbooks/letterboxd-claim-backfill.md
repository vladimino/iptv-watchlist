# Letterboxd claim backfill: read-only preflight, L3 plan and readback (owner approval required)

> **MCP location ([AIR-1093](https://trello.com/c/NECmexXs)):** `ratings_sync_status`, `feature_flags` are on [`/mcp/ops`](../reference/api/mcp.md#mcpops-operators-and-diagnostics) (connector `IPTV MCP Ops`), not on `/mcp`.

> **Retired operator (owner decision 20 December 2026, [AIR-971](https://trello.com/c/z5CFPMnS)).** The one-off backfill was applied once on 21 November 2026 ([evidence](../evidence/d1-migration/air-559-letterboxd-claim-backfill-2026-11-21.md)); the producer path stays active. The MCP tool `letterboxd_claim_backfill` named below was removed from the registry, so the `dry_run`, `apply` and readback steps here can no longer be called. The cohort derivation `src/letterboxd-claim-backfill.js` and the AIR-652/653 preflight and historical operators were removed by AIR-1039. The sections are kept as the historical record and as the plan to reuse if a new, separately approved delivery is ever made.

Applies to the module `src/canonical-letterboxd-claim.js`, whose producer is active from the AIR-559 activation PR on ([ADR 0184](../adr/0184-ratings-confirmed-letterboxd-claim-on-existing-film.md), Accepted). Nothing here authorizes a production write: the backfill is an L3 operation under [authorization and escalation](../process/authorization-and-escalation.md) and needs an owner-approved plan before it runs, even for a handful of rows.

## Activation of the producer path

The Ratings flows offer their durable links to the claim module. The module acts only while the constant `LETTERBOXD_CLAIM_ACTIVATED` in `src/canonical-letterboxd-claim.js` is `true`; the activation PR sets it to `true`. While inactive, the flows write nothing for claims and store nothing. While active:
- an unproved id keeps a bounded `claim_pending` entry in the Diary identity document; after six attempts it stays visible and is no longer served. Since AIR-599 the document never evicts a `claim_pending` entry to make room (only `owner_dismissed` entries are evictable; a new id waits in the backlog instead), the entry keeps its queue position, and it is listed in the `diary_identity` lane of `/admin/identity` ([contract](../reference/integrations/letterboxd-ratings.md#one-retry-contract-for-both-callers-air-599-adr-0207-decision-4b));
- the baseline import offers verified entries only, and a replay of a committed chunk re-offers it;
- reverting the line stops new claims, but claims already written stay (see Rollback).

A zero cohort in the backfill `dry_run` does not by itself show that the producer path is active.

### Activation plan (owner GO required; the gate stays `false` until then)

1. **Scope.** The producer claims **verified pairs only**:
   - a pair the Diary identity step verified itself (Letterboxd page and TMDB check), an existing trusted bridge, or a confirmed `link_failed` repair, plus their `claim_pending` retries for the same movie. The step runs from the Letterboxd Sync Workflow's ratings (Diary) phase and its Watchlist admission step, inside the Sync's epoch fence;
   - verified items of an owner-driven archive baseline commit.

   A lid that the link index alone ties to a movie is not offered. An inferred link is never offered and is refused by the planner (`identity` or `inferredPairs`). The rated-candidate step is not wired. No backfill is part of the activation.
2. **The change.** Exactly three lines in one reviewed PR, each marked `ACTIVATION DIFF` where it is a test:
   - `src/canonical-letterboxd-claim.js`: `export const LETTERBOXD_CLAIM_ACTIVATED=true;`;
   - `tests/canonical-letterboxd-claim.mjs`: the "ships off" assertion becomes `true` / "ships on";
   - `tests/canonical-film-external-ids-producer.mjs`: the literal check becomes `=true;` / "the activation gate is on".

   Everything else follows the constant or passes `enabled` explicitly, so the explicit disabled coverage stays. The activation PR also carries one small fix of the read-only status tool: a bare, empty or malformed `--since` (missing value, an option in its place, a non-calendar date such as 2026-02-30) is refused before any connection instead of degrading to a baseline. `tests/letterboxd-claim-activation-rehearsal.mjs` already runs the whole producer with the gate on, from a private copy of `src/`. The full suite and the build were also run on the exact gate-on candidate (these three lines on top of this plan's commit): core and non-functional all passed, build passed. The activation PR repeats that on its own HEAD. It is merged only after the owner's GO; the ordinary deploy then activates it.
3. **Preflight, read-only, immediately before the GO:**
   - `feature_flags` (no flag gates this producer; it is the constant);
   - `ratings_sync_status`: Letterboxd Sync mode `cloudflare` and healthy, the next slot due;
   - the backfill `dry_run`: `already_current`, no blockers;
   - `node scripts/letterboxd-claim-producer-status.mjs --baseline`. It reports both authorities, the claim unit's receipts by state, the `letterboxd` claims by provenance and the `claim_pending` queue. The tool requires `--baseline` or `--since`; it never silently reports a baseline for a readback.
   - Record `T` as the **start** of the activation deploy window, in UTC (the merge time, at the latest the start of the `Deploy to Cloudflare` job), so that an early active write cannot fall before it.
4. **Natural producer pass (no artificial trigger).** The first natural event is either a new Letterboxd id that the Watchlist admission step verifies, or a Diary id without a Ratings TMDB link that the Diary step verifies. Each needs a Film the admission creates. The Sync runs four slots a day.
5. **Independent authoritative readback**, measured on the claim writer alone and not through the Ratings workflow: `node scripts/letterboxd-claim-producer-status.mjs --since T`.
   - **Accept** only on a settled natural pass with open authorities: the tool's `acceptance.accepted` is `true`. That requires `authoritiesOpen`, `settled` (every receipt since T `applied`), `natural` (`films ≥ 1`), `allProved` (`claimed = proofHolds = startedFound = films`, no `problems`) and `pendingAtBoundZero`. In addition, `claims.bySource.ratings_alias_bridge` must have grown by exactly `films` against the baseline.
   - Then run the backfill `dry_run` again and confirm it is still `already_current`.
   - The tool re-proves each claim with the planner and resolves it with `catalogStartedFilm`. It prints no identifier and sends no write.
   - **No natural event within the observation window** is not a failure and not an acceptance. The card goes to `Верификация` with this criterion and the readback command.
6. **Stop and rollback.** Revert the constant in a reviewed PR and deploy if any of these appears:
   - a receipt in `failed`, `unknown` or `abandoned` state;
   - any `producerWritesSince.problems` entry, a claim that does not re-prove, or a lid the Started reader does not find;
   - growth of `claim_pending` at the attempt bound;
   - a claim on a pair outside the verified scope.

   The revert stops new offers. Written claims stay and are repaired case by case after a separate owner decision ([ADR 0192](../adr/0192-retire-view-index-selector-and-raw-object.md)). No Started mark, Event, alias or Film is written by the producer, so none needs rollback.
7. **Limits carried into activation.**
   - The legacy audit is a reconstruction of the current state under the historical writer invariant, not a replay of the deleted import receipts. Its one detected pair is marked and refused.
   - An undetected legacy inferred pair would pass the planner, but no producer offers it, because index-only pairs are not offered. It can gain a claim only after a verified flow proves the same pair independently.

**Legacy inferred pairs (owner decision before activation and before any further backfill).** The production import of 8 to 9 November 2026 ([AIR-388 evidence](../evidence/letterboxd/air-388-full-import-2026-11-10.md)) linked `inferred` pairs before the pair mark existed. A pair it linked on a Diary-first record (facts and lid, no TMDB id) carries no mark, and the planner cannot tell it from a verified pair. The import's chunk receipts were deleted by the AIR-528 cleanup, so the [read-only audit of 23 November 2026](../evidence/d1-migration/air-559-legacy-inferred-pair-audit-2026-11-23.md) reconstructed the current cohort from the fact records, the mutable `letterboxd/admissions/verified-films.json` (`identity: "inferred"` per retained admission), D1 `film_rated_admission` and the canonical claims, under the historical writer invariant. It detected **one** such pair and no claim on it or on any inferred-marked record; this is not a replay of the deleted receipts. The owner chose on 24 November 2026 to mark that one record with the one-record repair below, and it was [applied and read back the same day](../evidence/d1-migration/air-559-inferred-pair-repair-apply-2026-11-24.md): the planner now refuses that pair. A pair's presence in the link index or on its record is still not evidence that it was verified. Activation and any further backfill keep their own plan and owner GO.

## One-record repair of the legacy inferred pair (AIR-559)

The repair was [applied and read back](../evidence/d1-migration/air-559-inferred-pair-repair-apply-2026-11-24.md) on 24 November 2026. Its single-purpose script was removed by AIR-1039; it lives only in git history and is not to be run again.

## Removed operators

AIR-1039 removed every operator of this runbook together with the reads of the empty `ratings_view` and `ratings_document` tables. Their operations are complete; the text and the code live in git history and are not to be run again.

- The AIR-559 one-off backfill (MCP tool `letterboxd_claim_backfill`, retired by AIR-971, and its cohort module): [applied on 21 November 2026](../evidence/d1-migration/air-559-letterboxd-claim-backfill-2026-11-21.md).
- The AIR-652 cohort preflight and its AIR-653 production wrapper: [dated capture](../evidence/film-person/air-653-cohort-preflight-2026-11-28.md).
- The AIR-653 historical cohort operator: the owner's L3 apply wrote all 15 claims and repeated dry runs answered `already_current` ([AIR-653](https://trello.com/c/YSPVkb1M), technical acceptance of 28 November 2026). A claim written by mistake is still corrected case by case after a separate owner decision ([ADR 0192](../adr/0192-retire-view-index-selector-and-raw-object.md)).

The production binding, private-output and error helpers that other operators used are now in `scripts/production-operator-support.mjs`.

## Nine pairs named only by the frozen link index (ADR 0274)

The one-off operator of the rule `frozen_index_pair_v1` ([ADR 0274](../adr/0274-pinned-frozen-index-pair-claims-then-lid-only-fence-on-film-claims.md)) was removed by AIR-1039: its input, `letterboxd/facts/links.json`, was [deleted on 23 December 2026](../evidence/d1-migration/air-996-personal-fact-records-deletion-2026-12-23.md). The claims it wrote are ordinary `film_external_id` rows; a wrong one needs a separate owner decision (ADR 0192).

## When this applies

A published programme lid has no trusted `letterboxd` claim in `film_external_id`, so `POST /api/started` answers `404 Unknown film`, while Personal lineage and the identity evidence ledger tie that lid to one TMDB movie whose canonical Film exists. The live planner (`planLetterboxdClaim`) proves a pair only over flipped Personal Stage A: there is no Ratings-store proof. A new batch of such claims needs its own approved delivery; no operator for it exists.

## 1. Read-only preflight (no writes, owner-private output)

1. Read the Film/Person marker (`d1`/`open`, generation) and the Personal Stage A state (`open` at its recorded flip generation) and record both.
2. For each candidate run `planLetterboxdClaim` (or `applyLetterboxdClaims` with `dryRun: true`). The verdict is `pass`, `conflict` or `not_proved` with a typed reason:

| Reason | Verdict | Meaning |
| --- | --- | --- |
| `proved` / `already` | pass | write is allowed / the Film already holds the claim (no-op) |
| `stage_a_unavailable`, `lineage_absent`, `lid_pair_unverified`, `film_absent`, `invalid_input` | not_proved | not enough provenance; stop this item |
| `identity_evidence_restricted`, `identity_evidence_unresolved` | not_proved | the evidence ledger vetoes the pair; stop this item |
| `identity_evidence_refuted`, `lineage_conflict`, `lineage_claim_mismatch`, `canonical_identity_mismatch`, `tmdb_claim_not_unique_trusted`, `film_row_missing`, `film_redirected`, `tmdb_retired`, `lid_claimed_elsewhere`, `film_has_untrusted_claim`, `film_has_other_tmdb_claim`, `film_has_other_lid` | conflict | competing evidence; stop this item, never overwrite, route to owner review |

3. Keep the exact lid-to-movie mapping owner-private. Public records carry only aggregates (counts per verdict and reason).

## 2. L3 plan (owner approval, before any write)

The plan names: the frozen cohort (private list, count and a digest), the preflight timestamp, the authority generation and the Stage A flip generation, the writer identity (`applyLetterboxdClaims` through the existing fenced `film_external_ids` unit, origin `letterboxd_claim`, event = the plan's cohort id, at most 12 per call), the fences (marker generation, Film revision CAS, applied receipt), stop rules (any `conflict`, `not_proved`, `unknown` or `deferred` outcome stops the run for that item and is reported, a typed infrastructure failure stops the run), the expected row changes (per item: one `film_external_id` row, one Film revision increment, one applied receipt; nothing else), the event boundary (no Started mark, no Event, no rating or alias is written), and the rollback limits (below).

## 3. Execution and readback

Run only after the owner's exact GO. Re-run the preflight immediately before: a cohort that differs from the frozen one needs a new plan. Replaying the same event with the same cohort adds no rows, revisions or receipts; an item reported `unknown` (for example an applied receipt whose claim is no longer stored) is never a success and needs a new event after a fresh preflight. Read back: every `pass` item now has exactly one trusted, non-conflicting `letterboxd` claim with provenance `ratings_alias_bridge`; `catalogStartedFilm` answers `found`; unrelated Film and Person rows are unchanged. Record aggregates as dated evidence.

## Bridge evidence row (AIR-618, [ADR 0215](../adr/0215-identity-evidence-full-model.md) choice 0215-8b = C)

The backfill hands over **no page-check root**, so a claim it writes never has a `claim_alias_bridge` evidence row, whatever the writer's state: it is ineligible for bridge evidence by definition, which is neither a refutation nor a coverage failure. The nine historical claims are reported as `bridge_root_unavailable` by the later reconstruction card, not written here. Only the live Diary or Watchlist step that has just page-checked and linked a pair can hand a root over; see the [writer activation runbook](identity-evidence-writer-activation.md). Receipts, request ids and the cohort digest of the backfill are unchanged.

## Rollback and recovery

Code rollback does not remove written claims. A claim written by mistake is corrected case by case after a separate owner decision (the baseline `unlink` route is retired, [ADR 0192](../adr/0192-retire-view-index-selector-and-raw-object.md)); the receipt and the fixed provenance are the audit trail. Do not delete rows by hand.

## Ledger veto activation plan (AIR-624, superseded)

> The relational planner the live module now routes to reads the veto itself and asserts the pair proof in the claim batch; this plan is kept as the historical record and is not to be executed.

[ADR 0184](../adr/0184-ratings-confirmed-letterboxd-claim-on-existing-film.md) amendment, option B: the identity evidence ledger may only **refuse** a new `pass` for `same_work(letterboxd_lid, tmdb_movie)`; Ratings marks stay the positive proof, `already` and every stored claim are unchanged, and a missing ledger row refuses nothing. The reduction (`src/claim-ledger-veto.js`) is delivered and inert: the planner does not call it and the Worker bundle does not include it. Its measured cost and the behaviour of its guard in the real fenced batch are in the [dated evidence](../evidence/film-person/air-624-claim-ledger-veto-cost-2026-12-02.md). This section is a plan, not a permission: activation needs the owner's activation GO and grants no production write, flag, Task, import or migration.

**Preconditions before the GO is requested (read-only):**

1. The A2 interval, the drain state and the family (a) import state read back from a named read-only source. At the time of writing no read-only MCP tool exposes them (see the evidence, "Not done and why"), so this is an open blocker, not an assumption that they hold.
2. The rows per `same_work(letterboxd_lid, tmdb_movie)` proposition and per TMDB movie in production, from the same source, to confirm the measured fast-path cost (linear VM steps, superlinear byte work) applies at real size and that no production proposition needs the cubic closure fallback.
3. A green exact-head CI of the activation PR.

**Minimal activation diff (one reviewed PR):**

- `src/canonical-letterboxd-claim.js`: in `planLetterboxdClaim`, after the `already` return and before the guards are built, `const veto=await readClaimLedgerVeto(db,{lid:l,tmdb:t}); if(veto)return await done(out(veto.verdict,veto.reason,{filmId:owner}));`. The planner **must** read the veto here: the fenced guard alone makes a vetoed pair a failed receipt and a typed `film_person_precondition` (one burnt event id per pair, evidenced offline), whereas this read makes it a verdict with no receipt.
- The same file: fold `claimLedgerGuard(l,t).sql` into the last existing guard (`AND`), with its parameters appended, so the planner keeps nine guards and the 12-guard limit of `canonical-film-writers.js` is not eaten into; the guard then only covers a ledger row that lands between the read and the batch.
- `build.mjs`: bundle `src/claim-ledger-veto.js`. The three tests that assert it is not bundled or imported (`tests/claim-ledger-veto.mjs`, `tests/identity-evidence.mjs`, `tests/identity-evidence-claim-bridge.mjs`) change to assert the planner and the batch use exactly this module.
- Documentation: the `film-person.md` and `d1-schema.md` paragraphs, this section (status) and `film-person-lifecycle.md` if its diagram names the claim planner's reads.

**Rollback:** revert that PR. The veto stops refusing; claims already written stay and the ledger is untouched. Code rollback does not undo any data; no claim is ever deleted by the ledger or by this rollback.

**Natural readback after the GO:** a bounded read-only `letterboxd_claim_backfill` dry run (the real planner) over the frozen cohort reports `identity_evidence_*` reasons only for pairs that have a restricting, refuting or unresolved row, and the same counts of `would_write` / `already` as before for the rest; then the next natural Diary or Watchlist link step is observed: a pair with no ledger row still ends `written`, and a pair with a `restricts` row ends `not_proved` with no receipt. A natural run is observed, not triggered, and no producer run is started to clear this check.
