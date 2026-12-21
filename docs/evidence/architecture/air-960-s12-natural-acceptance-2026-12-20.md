# AIR-960 S12: natural-acceptance matrix of unified Film admission

20 Dec 2026, 23:11 Madrid (22:11 UTC). Owner GO to collect S12 evidence after S11a/b/c Done and deployed. Authorized Cloudflare D1 `SELECT` (`rows_written` 0 on every statement) and Workers deployments read. No production write, flag, Scheduled Task, Access change, forced Producer or Letterboxd run, retry, reset, TMDB/Discovery call or Watchlist edit.

Card: https://trello.com/c/ItZLtRBd. Contract: [ADR 0241](../../adr/0241-one-film-admission-commits-verified-identity-typed-external-id-state-and-evidence.md) slice S12 (closes the admission defect, not the ADR). Related: [AIR-975 S8c live switch](air-975-s8c-live-switch-2026-12-20.md), [AIR-956 S11a](air-956-s11a-film-facts-writer-retirement-2026-12-20.md), [AIR-957 S11b](air-957-s11b-alias-identity-reader-retirement-2026-12-20.md), [AIR-958 S11c](air-958-s11c-ratings-link-lid-claim-retirement-2026-12-20.md). S13 [AIR-743](https://trello.com/c/4WmOiVM0) is already Done. [AIR-697](https://trello.com/c/hgcBWBXg), [AIR-711](https://trello.com/c/f4Q3DTBX) and [AIR-815](https://trello.com/c/tUbTyFQe) stay separate.

**Verdict: not PASS.** Required natural owed/`requireExisting` sample is missing. Native AIR-975 checkbox on S11a/b/c remains `INCOMPLETE`; this report does not invent a GO. After independent review and merge the card belongs in **Верификация**, not Готово.

## Pins (this observation)

| Item | Observed |
| --- | --- |
| `origin/main` | `659271ef` (AIR-958 squash, [PR #1799](https://github.com/vladimino/iptv-watchlist/pull/1799)) |
| Worker `iptv` | version `76883c8a-caef-44cc-adb6-b29188fdf385` 100%, created 2026-12-20T22:05:51Z, message `AIR-958: retire Ratings-link prerequisite of a live lid claim (#1799)` |
| Schema | `schema_contract` version **88** |
| EPG | `published_epg_authority` `d1`/`open` generation **544**, programme `0d5f3ee7-3b9a-48f2-9fdb-63fbdf01c5fc` |
| Film/Person | `film_person_authority` `d1`/`open` generation **2** |
| Watchlist | `watchlist_authority` `d1`/`open` (writes) generation **3** |
| Writes this observation | none (`rows_written` 0) |
| Worker settings / Access | not re-read (secrets) |

## Matrix

Class: **observed** = this L0 read; **offline** = accepted tests on the real migration chain; **unproven** = required natural event did not happen in this window.

| Criterion | Class | Result |
| --- | --- | --- |
| Watchlist LID-first | observed | **PASS for this window.** `dsfS` and `Rr4a` resolved `identity:verified` at 2026-12-20T09:31:21.864Z (10:31 Madrid). Trusted `letterboxd` + `tmdb_tv` on `film:tmdb_tv:61859` (`dsfS`) and `film:tmdb_tv:222766` (`Rr4a`). One canonical Film per work. |
| Diary / rated-archive LID-first | unproven / wiring | **Unobserved this window.** Diary and rated-archive adapters are delivered (S5b live, S5c wired for that source). No new Diary or rated-archive admission row was read here. Offline wiring remains [S5 evidence](../../architecture/film-person-lifecycle.md). |
| Discovery TMDB-first without mandatory LID | observed + offline | **PASS as catalog state.** Films **15873**; trusted `tmdb` **15867**; trusted `tmdb_tv` **6**; trusted `letterboxd` **2251**; Films with no trusted Letterboxd claim **13622**. Discovery origin `film_admission` receipts **0** (TMDB-first does not mint a lid debt). S7 live path: `tests/film-admission-tmdb-first.mjs`. |
| Convergence / reuse of one `film.id` | observed | **PASS for the 20 Dec TV pair.** Each lid maps to one Film holding both verified claims. No second Film for those lids. |
| Typed refusal / fail-closed | observed + offline | **PASS as isolation, not as mint.** Gen 544 unit `MNfO` `film_identity` `refused_recoverable` / `producer_identity_unresolved`, `retry_owner=unit`, attempts 1. Offline: unified conflict/veto fixtures (`tests/film-admission-unified.mjs`, Watchlist/Diary wiring). Production conflicts were not manufactured. |
| Downstream facts by `film.id` | contract | **Not re-dumped.** Personal, prediction and availability remain related at write to the canonical Film. This observation did not read Personal tables. |
| Producer no-loss (decision 9) | offline + observed fence | **Fence held; owed sample UNPROVEN.** Offline S8a/S8b/S8c: [AIR-949](air-949-s8a-owed-admission-handoff-2026-12-15.md), [AIR-953](air-953-s8b-owed-admission-producer-integration-2026-12-16.md), [AIR-975 live switch](air-975-s8c-live-switch-2026-12-20.md). Live: origin=`epg` `film_admission` **0**; origin=`epg` pending `film_facts` **0**; `receipt_state_conflict` **0**. Healthy units on gen 544 were `n_noop` 3820 on existing Films — `composeOwedPass` had nothing to mint. |
| No false complete | observed | **PASS for isolation.** Run `epg:0d5f3ee7-…:544` `passed`, `unit_count` 3821, `n_applied` 0, `n_noop` 3820, `n_failed` 1, `open_at_completion` 1, `applied_generation` set, completed 2026-12-20T20:19:30.638Z (21:19 Madrid). Chain `complete`, `owner_epoch` 11, `identity_restarts` 1, instance `pw_76bce41d_11`. Freshness is `partial` while `MNfO` stays listed. AIR-978 isolation is in Верификация, not claimed Done here. |
| S13 occurrence / pin / ack / SLA clock | observed + card | **Handoff retained; SLA not claimed.** [AIR-743](https://trello.com/c/4WmOiVM0) Done. `letterboxd_slot` count **113**; latest `2026-12-20T2230` `finished`/`done`/`no_change`, `closed_at` 2026-12-20T21:31:16.682Z (22:31 Madrid). `watchlist_effect` `discovery_handoff` **3** all `done`. AIR-697 SLA is not this card. |
| Decision 10 retirement | observed + S11 Done | **PASS as delivered retirement.** S11a–d Готово. Alias `letterboxd_short_code` **42** (KEEP navigation). `letterboxd_claim` `film_external_ids` applied **52** (KEEP historical repair). `historical_inferred_claim` applied **1785** / abandoned **3**. Native AIR-975 checkbox on S11a/b/c still `INCOMPLETE`. |
| Decision 9 `requireExisting` | observed fence / unproven sample | Live mint fence held (no EPG `film_admission`). Natural listed missing-owner movie that reaches owed/`requireExisting` **did not occur**. Remaining pending lids `MNfO` and `3mQy` are unresolved source work (`attempts` 0); they are not owed Producer units. |
| Decision 11 ADR 0232 | observed | Not retired. Slot clock and discovery handoff rows still present. |

## Remaining pending lids (after 22:30 Madrid slot)

| lid | state | attempts | `updated_at` |
| --- | --- | --- | --- |
| `MNfO` | `pending` | 0 | 2026-12-20T03:31:31.339Z (04:31 Madrid) |
| `3mQy` | `pending` | 0 | 2026-12-20T15:31:25.709Z (16:31 Madrid) |

The 22:30 Madrid Letterboxd slot closed `no_change`. Neither lid was admitted. Do not guess why. Do not edit Watchlist.

Resolved on 20 Dec UTC: only `dsfS` and `Rr4a` (above).

## AIR-975 native checkbox

S11a https://trello.com/c/0Lqc5eQd, S11b https://trello.com/c/XhkQf32V and S11c https://trello.com/c/71xYlxqZ each still have native prerequisite https://trello.com/c/N5U8HWb9 `INCOMPLETE`. AIR-975 itself is **В процессе**, `complete` false. Owner GO continued S11 and started S12 anyway. This report records the open checkbox and does not treat it as accepted S8c.

H3 of AIR-975: gen 544 first stopped `fail_closed` / `producer_identity_unresolved` at snapshot (`MNfO`) before owed ran. After AIR-978 isolation the successor pass completed with one quarantined unit. That is not an owed sample.

## What S12 does not close

- [AIR-697](https://trello.com/c/hgcBWBXg) (Приостановлено) — ≤10 min SLA after Sync.
- [AIR-711](https://trello.com/c/f4Q3DTBX) (Приостановлено) — Producer isolation Stage 1 as that card's obligation.
- [AIR-815](https://trello.com/c/tUbTyFQe) — enrichment D7 end-to-end SLA.
- AIR-978 remains Верификация until `MNfO` is no longer a listed unresolved stopper.

## Unproven criterion (Верификация, not false PASS)

Natural Producer pass in which a listed eligible missing-owner movie becomes a durable owed unit, settles once under `requireExisting`, and does not mint via `film_facts`. Trigger: ordinary EPG/Producer after a listed lid is verified with no Film, or an equivalent natural missing-owner case, without Watchlist edit or forced run. Until then S12 is evidence of the rest of the matrix plus this gap.

Owner product acceptance of the matrix is still required after independent review.

## Out of this delivery

No Watchlist edit, flag, force, production write, merge, S8c GO, or closure of AIR-697/711/815/975. Code revert of this docs PR changes no runtime.
