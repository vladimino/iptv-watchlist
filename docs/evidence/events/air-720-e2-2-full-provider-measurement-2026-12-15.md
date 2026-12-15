# AIR-720 E2.2: full scratch provider measurement, 15 December 2026

Aggregates only: no keys, bodies, SQL or credentials. One complete provider measurement under the recorded owner GO-D of the [AIR-720 card](https://trello.com/c/yO6f8omz#comment-6b211d1866df80fa86b51cd3) for [events-c2-e2-e3-envelopes.md](../../runbooks/events-c2-e2-e3-envelopes.md), after the [first](air-720-e2-2-failed-measurement-2026-12-14.md) and [second](air-720-e2-2-second-stop-and-fix-2026-12-15.md) STOPs and the statement-limit fix. **Historical measurement, not runtime state; it grants nothing and is not a provider ceiling.**

## Links of the chain

| Step | Record |
| --- | --- |
| Fix delivered | [#1567](https://github.com/vladimino/iptv-watchlist/pull/1567), successor `main` `155428fa051860c95874ece2297c5b7ae6522763` (tree `80bcb162a3d8a5fa294435e5895de189206886a9`) |
| Focused provider proof, accepted source and Controller re-review | [source](https://trello.com/c/yO6f8omz#comment-6b210f7fd16a6133cbca14f7), [fix note](https://trello.com/c/yO6f8omz#comment-6b210f906764a3dceb8bbe77), [re-review PASS](https://trello.com/c/yO6f8omz#comment-6b2110aeac1be02406351fbd) |
| GO-A+B (create, then proof) | [owner GO](https://trello.com/c/yO6f8omz#comment-6b211181ab0144bb01abbe4d), [create receipt](https://trello.com/c/yO6f8omz#comment-6b211255c79311c41caf8ac8), [identity PASS](https://trello.com/c/yO6f8omz#comment-6b2112d3e15a937bed00784a) |
| GO-C (provisioning to v74) | [owner GO](https://trello.com/c/yO6f8omz#comment-6b2118fb6d8779e0669b7201), [receipt](https://trello.com/c/yO6f8omz#comment-6b211ac7f11f6f1bb145e268), [independent E2.1b PASS](https://trello.com/c/yO6f8omz#comment-6b211cd01f333ecc9015dd33) |
| GO-D (this measurement) | [owner GO](https://trello.com/c/yO6f8omz#comment-6b211d1866df80fa86b51cd3), [receipt](https://trello.com/c/yO6f8omz#comment-6b211e357aab8648f6da77ea), [Controller technical PASS](https://trello.com/c/yO6f8omz#comment-6b212481f1256499fa5fff33) |

## Focused provider proof (before the measurement)

Scratch `iptv-air703-scratch-3`, SELECT over constants only, no table, 5 requests (1 metadata, 4 queries): five `VALUES` rowsets of 18, 30, 18, 18 and 14 rows (synthetic bound values 90, 90, 90, 90 and 70) and a 5-term `UNION ALL` were accepted with explicit `rows_written` 0 and the exact results; a 6-term and the old 18-term `UNION ALL` (90 bound values) were each refused with HTTP 400, provider code 7500 and the diagnostic class `compound_terms`. Verdict `confirmed: true`, `PROOF_DONE`. This establishes that the tested compound forms are rejected and the `VALUES` form is accepted. It does **not** prove the historical failing statement byte for byte (the synthetic bound counts 90/90/70 are not the failing 92/92/72 update), a mutation, atomicity, or an absolute provider ceiling; only the 5, 6 and 18 term forms were probed.

## The measurement

| Item | Value |
| --- | --- |
| Target | fresh scratch D1 `iptv-air703-scratch-3` in the approved (shared) account, provisioned by the accepted E2.1a/E2.1b to schema 74, `d1` generation 1, empty (155 provisioning requests; the Controller independently read v74, 263 tables, 797/797 definitions, `event_record` 0 and `event_stage` 0) |
| Command | `node scripts/events-staging-measure.mjs --provider` with the confirmed scratch name, approved account and database id, `--expect-schema 74 --refs 1001,5000,20000 --fills 1,50,200,450 --max-requests 3000 --max-statements 45000 --max-bound-values 3700000 --max-request-bytes 75000000 --max-seconds 2700`, one attempt, no retry |
| Checkout and pins | `155428fa`, clean tree; `scripts/events-staging-measure.mjs` `d9340f71…36f9`, `scripts/events-d1-http-env.mjs` `a54bfd2b…de12`, `scripts/events-staging-offline-world.mjs` `6e3028f3…7bec`, `src/event-record-store.js` `836fd708…ed64` |
| Time | no timestamp is in the harness output. The retained output file was created at 10:58:33 UTC and last written at 11:01:47 UTC, so the run took about 194 s of wall clock (11:58 to 12:01 Madrid); these are file times, not process-internal times. The first receipt quoted "about 11:05 to 11:30 Madrid", which is wrong (it precedes the accepted provisioning at 11:47 Madrid): the file times above replace it. The sum of the 28 per-case times is 120.5 s and is **not** the full runtime |
| Result | exit 0, status `complete`, 28 of 28 cases complete |
| Totals | 1,462 requests (1,461 provider and 1 metadata), 21,404 statements, 1,835,316 bound values, 36,423,318 request bytes; provider `rows_read` / `rows_written` 3,039,829 / 392,297 (index writes included) |
| Budgets used | 1,462 of 3,000 requests, 21,404 of 45,000 statements, 1,835,316 of 3,700,000 bound values, 36,423,318 of 75,000,000 bytes, about 194 s of 2,700 s |
| Maxima | attempted equal acknowledged: 56 statements in a request, 98 bound values in a statement, 96,839 request bytes (observed maxima of the run, not provider ceilings; 56 comes from an atomic mutation, not from the staging chunk size) |
| Accounting | 1,461 acknowledged provider requests, 0 failed dispatches, 0 unknown accounting attempts, 21,404 confirmed and 0 unconfirmed accounting items, empty failure history |

### Reconciliation of the totals

The harness counts everything it sends. The 28 measured cases sum to 996 requests, 5,698 statements, 377,026 bound values, 7,745,146 request bytes and provider rows read / written 2,196,030 / 80,154. The remainder is the preflight (identity, schema, authority and empty-namespace reads) and the setup that the harness performs outside the measured cases (checkpoint setup, fill seeds, reaper seed): 466 requests, 15,706 statements, 1,458,290 bound values, 28,678,172 request bytes, rows read / written 843,799 / 312,143. This is a reconciliation of a measured-case sum against a run total, not an unexplained error.

## The 28 cases

All 28 cases `complete`; every case: 0 failed dispatches, 0 unconfirmed accounting items, attempted equal acknowledged. "Max" is statements in a request / bound values in a statement / request bytes. Cases 1, 10 and 19 interrupt on purpose (budget 8 calls) and the following case resumes without budget.

| # | Case | Seconds | Requests | Statements | Bound values | Request bytes | `rows_read` | `rows_written` | Max | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 1001 refs: interrupted by a small budget, then resumed (durable progress, no prefix replay) | 1.491 | 11 | 114 | 9,823 | 187,965 | 11,748 | 2,102 | 52 / 98 / 92,815 | owed, progress 700/1001 refs, 8 calls |
| 2 | 1001 refs: resumed and finalized with the checked checkpoint witness | 1.211 | 11 | 62 | 4,248 | 85,666 | 10,922 | 912 | 45 / 98 / 80,335 | published, seq 1, committed false |
| 3 | 1001 refs: visible replay (counter-based, no stored child read) | 0.952 | 9 | 13 | 10 | 3,605 | 8,800 | 0 | 5 / 2 / 1,121 | replayed, seq 1, committed false |
| 4 | 1001 refs: reader, first page | 0.588 | 6 | 9 | 3 | 4,053 | 10,714 | 0 | 3 / 2 / 2,581 | 250 refs, more true, rev 0 |
| 5 | 1001 refs: reader, every continuation page | 3.038 | 30 | 49 | 35 | 20,673 | 53,324 | 0 | 4 / 4 / 2,581 | 1001 refs over 5 pages |
| 6 | 1001 refs: 1 removed films rated in one atomic mutation (one revision) | 1.153 | 11 | 21 | 31 | 7,683 | 16,388 | 2 | 8 / 7 / 2,728 | mutated, rev 1 |
| 7 | 1001 refs: 50 removed films rated in one atomic mutation (one revision) | 1.237 | 11 | 25 | 282 | 11,901 | 16,487 | 51 | 12 / 92 / 6,206 | mutated, rev 1 |
| 8 | 1001 refs: 200 removed films rated in one atomic mutation (one revision) | 1.17 | 11 | 43 | 1,059 | 26,703 | 16,796 | 201 | 30 / 92 / 21,001 | mutated, rev 1 |
| 9 | 1001 refs: 450 removed films rated in one atomic mutation (one revision) | 1.196 | 11 | 69 | 2,348 | 50,193 | 17,309 | 451 | 56 / 92 / 44,491 | mutated, rev 1 |
| 10 | 5000 refs: interrupted by a small budget, then resumed (durable progress, no prefix replay) | 1.284 | 11 | 114 | 9,823 | 187,777 | 11,748 | 2,102 | 52 / 98 / 92,627 | owed, progress 700/5000 refs, 8 calls |
| 11 | 5000 refs: resumed and finalized with the checked checkpoint witness | 3.37 | 23 | 658 | 60,306 | 1,148,174 | 38,965 | 12,909 | 52 / 98 / 93,218 | published, seq 6, committed false |
| 12 | 5000 refs: visible replay (counter-based, no stored child read) | 0.99 | 9 | 13 | 10 | 3,605 | 8,800 | 0 | 5 / 2 / 1,121 | replayed, seq 6, committed false |
| 13 | 5000 refs: reader, first page | 0.679 | 6 | 19 | 18 | 6,014 | 11,979 | 0 | 12 / 2 / 2,581 | 250 refs, more true, rev 0 |
| 14 | 5000 refs: reader, every continuation page | 12.017 | 120 | 209 | 170 | 84,956 | 215,563 | 0 | 12 / 4 / 2,581 | 5000 refs over 20 pages |
| 15 | 5000 refs: 1 removed films rated in one atomic mutation (one revision) | 1.739 | 13 | 25 | 45 | 8,631 | 30,388 | 2 | 8 / 7 / 2,728 | mutated, rev 1 |
| 16 | 5000 refs: 50 removed films rated in one atomic mutation (one revision) | 1.77 | 13 | 29 | 296 | 12,853 | 30,487 | 51 | 12 / 92 / 6,206 | mutated, rev 1 |
| 17 | 5000 refs: 200 removed films rated in one atomic mutation (one revision) | 1.79 | 13 | 47 | 1,073 | 27,659 | 30,796 | 201 | 30 / 92 / 21,001 | mutated, rev 1 |
| 18 | 5000 refs: 450 removed films rated in one atomic mutation (one revision) | 1.679 | 13 | 73 | 2,362 | 51,149 | 31,309 | 451 | 56 / 92 / 44,491 | mutated, rev 1 |
| 19 | 20000 refs: interrupted by a small budget, then resumed (durable progress, no prefix replay) | 1.714 | 11 | 114 | 9,823 | 188,484 | 11,748 | 2,102 | 52 / 98 / 92,978 | owed, progress 700/20000 refs, 8 calls |
| 20 | 20000 refs: resumed and finalized with the checked checkpoint witness | 11.235 | 66 | 2,887 | 270,564 | 5,161,994 | 144,136 | 57,909 | 52 / 98 / 93,680 | published, seq 11, committed false |
| 21 | 20000 refs: visible replay (counter-based, no stored child read) | 1.486 | 9 | 13 | 10 | 3,611 | 8,800 | 0 | 5 / 2 / 1,125 | replayed, seq 11, committed false |
| 22 | 20000 refs: reader, first page | 0.753 | 6 | 29 | 33 | 7,977 | 13,244 | 0 | 22 / 2 / 4,314 | 250 refs, more true, rev 0 |
| 23 | 20000 refs: reader, every continuation page | 51.092 | 480 | 819 | 665 | 336,573 | 859,729 | 0 | 22 / 4 / 4,314 | 20000 refs over 80 pages |
| 24 | 20000 refs: 1 removed films rated in one atomic mutation (one revision) | 3.914 | 20 | 39 | 94 | 11,983 | 144,394 | 2 | 8 / 7 / 2,731 | mutated, rev 1 |
| 25 | 20000 refs: 50 removed films rated in one atomic mutation (one revision) | 3.751 | 20 | 43 | 345 | 16,221 | 144,493 | 51 | 12 / 92 / 6,213 | mutated, rev 1 |
| 26 | 20000 refs: 200 removed films rated in one atomic mutation (one revision) | 4.071 | 20 | 61 | 1,122 | 31,050 | 144,802 | 201 | 30 / 92 / 21,017 | mutated, rev 1 |
| 27 | 20000 refs: 450 removed films rated in one atomic mutation (one revision) | 3.673 | 20 | 87 | 2,411 | 54,553 | 145,315 | 451 | 56 / 92 / 44,520 | mutated, rev 1 |
| 28 | reaper: abandoned open set reaped in bounded steps | 1.42 | 12 | 14 | 17 | 3,440 | 6,846 | 3 | 2 / 4 / 725 | 1 step, done true |

## What this establishes

- The mutation cases (1, 50, 200 and 450 removed films at 1,001, 5,000 and 20,000 references) are all accepted, each in one atomic revision (`rev` 1). The 50-film case that failed in both earlier attempts passes at all three sizes with the same 92 bound values per statement and 51 written rows. The 200 and 450 cases are accepted too, as are as are the full 20,000-reference reader (80 pages) and the staged publication with its resumes (the largest resume took 66 transport requests).
- The historical refusal is consistent with the demonstrated source defect (18/30-term `UNION ALL` rowsets over the documented 5-term compound-SELECT limit), now corroborated by the focused proof and the corrected mutation; the attribution is strongly supported, not a causal identity proof of the historical statement.
- The values are **measured accepted bounds, not provider ceilings**. No provider maximum is inferred, no ceiling search was made, and nothing here accepts production behaviour.

## Decision: `STAGE_BATCH_STATEMENTS` 50 and `STAGE_DEFAULT_CALLS` 60 stay unchanged

No code change. 50 is the staging chunk size (7 references per statement); the staged publications above, including the 20,000-reference one, were accepted by the provider with it, and the observed 56-statement maximum belongs to an atomic mutation and must not be read as the staging chunk size. 60 is a resumable per-publication call budget, not a global transport cap and not a guarantee that a publication completes in one call: the harness deliberately interrupts at 8 calls and resumes unbounded, and the largest resume took 66 transport requests, so **the default of 60 was not exercised end to end on the provider for 20,000 references**. The bounded, resumable policy is supported by the offline default-specific tests together with the measured provider compatibility. Accepted by the Controller as technical PASS; final E2.3 and P5 closure follows delivery of this evidence.

## Boundaries and retention

One measurement on one scratch; no rerun and no further provider call was made for this record. No new scratch, cleanup, token revocation, R1, production write, E4 or C2 was done. All three scratch databases (`iptv-air703-scratch`, `-2`, `-3`) are retained; deleting them or revoking the shared token is an explicit separate owner decision.
