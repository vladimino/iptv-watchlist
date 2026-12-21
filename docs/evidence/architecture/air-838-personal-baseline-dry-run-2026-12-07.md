# AIR-838: manifest-bound baseline dry run and reconciliation, offline (ADR 0246 node I3)

Date: 7 Dec 2026 (UTC). Scope: L0 offline. No production read or write, no schema apply, no marker flip, no import or seed executed. The deliverable is the dormant planner `src/personal-baseline.js`, its offline CLI `scripts/personal-baseline-dry-run.mjs`, and the frozen-export contract in the [Letterboxd user facts reference](../../reference/integrations/letterboxd-user-facts.md#baseline-dry-run-over-a-frozen-export-air-838-dormant). No production export was produced: the bundle format is defined by the planner and its fixtures, and freezing a real export stays with the owner-gated G2/G3 work.

## Method

`tests/personal-baseline.mjs` builds synthetic frozen bundles in memory, pins every section with the planner's own `sectionDigest`, and runs the planner and the CLI against them. Observation ids in fixtures are produced by the retained legacy `observation()` through the I1 module, so floor derivation and duplicate collapse exercise the real hashing. The comparator is loaded unchanged from the legacy store via I1; the planner adds classification, accounting and planning only.

## Scenario matrix and where it is proven

| Area | Test section |
| --- | --- |
| Manifest refusal: incomplete flag, unpinned section, pinned-but-absent section, digest mismatch, scan total mismatch, duplicate fact key | A |
| Identity by claims only: attributed, pending (no claim), conflict (competing/conflicting claims); title/slug never attributes; S9/S10 proof consumed when present as claim rows | B, S9/S10 |
| Duplicate collapse record/floor; Diary correction ordered by read time incl. known-vs-missing in both orders; archive-row and no-read-time contradictions held as conflict with no guessed winner | B |
| Full floors: floor-only Film materialized, pending floors for unattributed lids, parity recomputed (missing/older = 0), floor provenance kept | B |
| History: `first_observed`/`changed` occurrence identity, `rolled_back` kept verbatim, identical entry across converged records counted duplicate | D |
| Aliases/lineage: alias without record and alias/record mismatch excluded with reason, lineage planned per attributed record | B, S9/S10 |
| Watchlist seed: ADR 7.1 order and first-witness-wins, real witness time beats ledger `null`, ledger-only unknown time, TMDB-only legacy key, unresolved current member seeded with no Film, change without retained snapshot excluded, unobserved prehistory not counted | C |
| Viewings inventory attributed/pending/excluded; reassignment classification `would_restore` / kept survivor write / `needs_owner` / orphan items and displaced rows; per-Film planned coverage incl. a conflict-only Film | E |
| Digest/replay: shuffled inputs give the identical plan and digest; a changed fact changes the digest; CLI exits 0/1 correctly and modifies no file | F |
| Dormancy: real Worker bundle and build wiring hold none of the planner tokens; the module text holds no database, fetch or env surface | F |

Rich-fixture accounting as measured by the test run: personal `input 24 = attributed 13 + duplicate 2 + pending 3 + conflict 5 + excluded 1`; floors `planned 6, missingFact 0, olderThanFloor 0, floorOnlyKinds 2`; history `planned 3, duplicate 1`; watchlist `occurrences 20 = seeded 8 + duplicate 11 + excluded 1`, `unresolvedKeys 6`, `unknownTimeKeys 1`; viewings `entries 4 = attributed 1 + pending 2 + conflict 0 + excluded 1`; reassignment items `total 7 = wouldRestore 4 + keptSurvivorWrite 1 + needsOwner 1 + excluded 1`, displaced `accounted 1, orphan 1`.

## Re-review round (Controller HOLD on `7a0ec411`, six P1 findings addressed)

The first independent review returned HOLD with six material findings; the fixes below stay inside the I3 planner (no production exporter/importer, no capture/seal, no schema apply, no resolver, no second reassignment writer):

- P1.1 (inferred linkage): a legacy inferred pair — `identity` on the record or an `inferredPairs` entry naming the exact pair, unreadable provenance failing closed as the claim planner reads it — no longer bridges attribution to the other id, and neither does an id supplied only by the alias index rather than stated on the record. Attribution by a claim on the observation's own source scheme stands (including a later-verified lid), scan floors inherit the same rule through their linked record, and pending lineage keeps its evidence with the reason.
- P1.2 (provenance): `effectiveOn` is preserved in every planned fact and disposition payload; deduplication uses the storage identity `(source_key, kind, observation_id)`; every input occurrence emits a disposition (attributed effective/older, duplicate with canonical pointer, pending/conflict/excluded with reason and full payload), so the I1 source-observation and lineage rows are reproducible from the plan alone. Diary entries and held history entries keep their full payloads. Fixtures prove older observations, one observation id under distinct source keys, exact duplicates and non-null `effectiveOn`.
- P1.3 (coverage parity): planned coverage is recomputed from the planned open evidence through the same trusted-claim lookup the I1 reader uses, including conflict-only Films with no facts; the test builds the staged schema, writes the planned facts and source observations, and asserts coverage/consumed/firstWatchCandidate equality with the real `readFilms` reader for every planned Film.
- P1.4 (manifest completeness): every section key must be declared (known-absent optional sections are pinned `null`), required sections may not be null, Watchlist inventories and the pointer must be present, malformed record documents (non-object payload, links or ratingHistory of the wrong shape) refuse the run, and the Diary entries bound is enforced. Refusal tests use recomputed valid pins.
- P1.5 (Watchlist bound and parity): the seed is bounded by the pinned pointer version (the pointer must name its retained snapshot at its own version and an explicit member list must agree; newer snapshots are excluded out of bound), and an independent keyed parity recomputes the known-key inventory from the witnesses with `missingKeys` and `unseededKnownKeys` (with reasons) reported.
- P1.6 (split classification): the proposed classification now evaluates every merge (not only reversed ones) with the I1 writer's rules — all current fact/floor kinds of the survivor checked even when the merge moved none of that kind, moved source-observation identity evidence included, occupied restore slots refusing — while executed splits are audited separately for item mirroring and displaced rows must match a ledger item key exactly.

Updated rich-fixture accounting after the fixes: personal `input 27 = attributed 13 + duplicate 2 + pending 6 + conflict 5 + excluded 1` (the inferred-pair record and its floor are the additional pending occurrences); watchlist `occurrences 22 = seeded 8 + duplicate 11 + excluded 3`, `knownKeys 10`, `pinnedPointerVersion 2`; reassignment proposed `total 11 = wouldRestore 3 + keptSurvivorWrite 4 + needsOwner 3 + excluded 1`, displaced `accounted 1, orphan 1`.

## Second re-review round (residual HOLD on `e88d15ea`, P1.1/P1.4/P1.5/P1.6 addressed)

P1.2 and P1.3 were closed by the re-review. The four residuals are fixed within the planner:

- Residual P1.1: a retained bridge now requires actual agreement — the record states both ids **and** both alias-index entries name that record, with no inferred mark; the missing-index case is pending (`bridge_index_disagreement`), an alias-only source id is never a direct source identity, and the agreeing verified-link case is attributed.
- Residual P1.4: a non-null `diaryHistory` must carry an entries object and a non-null `reassignments` must declare its four collections; both refuse with typed errors (no more untyped TypeError or silent empty inventories).
- Residual P1.5: the seed inventory now mirrors the delivered I7 seeder exactly — I7's own legacy normalizer (malformed timestamps keep their key with an unknown time), snapshot-time usability by the I7 length rule, timed-first class order, retained changes witnessing as `retained_member`, ledger bounded by `first_seen_version` with the I7 source reference — proven by a same-inventory parity test that runs the real `seedListingEvidence` on a scratch database built from the same frozen witnesses (including a malformed-time legacy key, a timed retained witness beating it, and an after-pointer ledger row) and deep-compares the evidence rows.
- Residual P1.6: proposed classification is restricted to genuinely applied, unreversed merges; reversed merges appear only in the executed-split audit (which now also requires the merge state to be `reversed`), an applied merge with a committed reversing split is flagged inconsistent, and the rich fixture now represents a real I1 state (reversed merge, fully mirrored split) while the absent-kind and occupied-slot regressions stay on a genuinely applied merge.

Updated rich-fixture accounting after this round: personal unchanged `input 27 = attributed 13 + duplicate 2 + pending 6 + conflict 5 + excluded 1`; watchlist `occurrences 25 = seeded 9 + duplicate 12 + excluded 4`, `knownKeys 12`, `unresolvedKeys 7`, `unknownTimeKeys 2`; reassignment proposed `total 5 = wouldRestore 0 + keptSurvivorWrite 2 + needsOwner 2 + excluded 1` (the reversed merge contributes only to the executed audit).

Third re-review round: the last residual (P1.5 on `9ebb0869`) was a lexicographic retained-change version sort (`'10' < '9'`) diverging from the I7 SQL numeric order. Retained changes now sort by numeric snapshot version, and the same-inventory I7 parity fixture is extended with two-digit versions (a change-only LID repeated in versions 9 and 10 resolves to the version-9 witness) and a malformed retained snapshot time (empty, hence untimed) beaten by a later timed retained witness — both deep-compared against the real I7 seed.

## Measured offline limits

- Scale smoke in the suite: a synthetic bundle of 2,000 attributed records (one rating observation each, 2,000 claims) plans in about 1–3 s on the development machine (1.2 s in the first delivery run and 2.9 s in the re-review run, timer including section pinning, excluding fixture construction; Node 20). These are local wall-time observations of the test, not production sizes or D1 limits.
- The planner is one in-memory pass and refuses above 250,000 records, scan or Diary entries and 2,000,000 observation occurrences (`input_too_large`); a larger real export must be frozen and planned in bounded manifests, which the G2 operator design still has to define.
- Plan output lists are unbounded (the full planned rows and per-occurrence exclusions); chunking them for a D1 batch is the future importer's work, and D1 statement/parameter limits were not measured here.

## Limits

Offline synthetic fixtures only. No production cardinality, D1 batch cost, export fidelity or S9/S10 population was measured or is claimed. Witness-kind mapping for retained change rows uses the ADR 7.1 kind `publication` in the inventory (the source field keeps the true origin as `retained_change`); the I7 evidence table may still choose its own enum. The planner classifies an already-converted reassignment ledger read-only; executing merge and split stays with the I1 writer. G1 schema apply, G2 create-only import, G3 catch-up/drain/flip and Stage A activation are separate owner-gated operations.
