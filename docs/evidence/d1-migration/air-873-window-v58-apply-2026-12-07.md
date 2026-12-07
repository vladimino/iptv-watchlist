# AIR-873: apply of the v58 to v67 window (7 Dec 2026)

**Scope:** production D1 `iptv`, files `0059` to `0067`, schema 58 to 67, by the pinned operator `scripts/d1-migration-window-production.mjs --window v58` (merged as `63e9f571506cd423786e6340ef24b16a909be095`, PR [#1322](https://github.com/vladimino/iptv-watchlist/pull/1322), deploy run [47817378073](https://github.com/vladimino/iptv-watchlist/actions/runs/47817378073)). Authority: [owner L3 GO and exact plan](https://trello.com/c/ErCrobvC#comment-6b16a4abcc9854646c710aa0), executor handoff [comment](https://trello.com/c/ErCrobvC#comment-6b16a4ef7dac0069eee59d8e). All times UTC. Numbers are counts and codes only; no secret appears here.

## Pins used

- Operator SHA-256 `a5f9042f84861a0f7e0eaf98e2b8f01fdd31e1b5883e751b56c31f2380eb1d1f`, manifest `9e08db6e9a3d8e78faf821e78660537c670dfe3ff2fde0bff17a7c64200ae41e`, reference `fc57fa14a19b675902aea54e4fac95fbae9b4fb01a0a4b1f313779b88edbf563`; Search gate `search-dark-0060:990dfcd6561bbc1cf2bd8edbd7bb2b796ed7a97e`; owner decision A for `canonical_producer_chain` ([record](https://trello.com/c/ErCrobvC#comment-6b15c5bf402bea196424632f)).
- Serving Worker `iptv` version `8c992874-af13-4060-87d6-42397cbd9233` at 100% (deployed 12:16:51) for the whole run; all six Workflows had no non-terminal instance at 12:23.

## Preflight (literal `--status`, 12:23:29)

Schema 58, chain verified (only the approved alternate), inert `ok`, plan `apply` for 60, 62, 64, 66, 67; witness 0, no lease of Producer, Prediction or Discovery, no running tick, 22 Producer chains (3 with attempts, 0 non-terminal), ledger 19,816 rows, receipts 6,035, revisions 4,984. Producer probe before 0067: `ledgerSchema: old`, no open chain.

## Applied, one atomic batch per file, a Time Travel bookmark before each

| Checkpoint | File | Committed at | Bookmark before | Readback |
| --- | --- | --- | --- | --- |
| A (60) | `0059_event_record.sql` | 12:24:44 | `0000255f-00000000-0000513a-face459314bbfefa680211fc3ce0b5f8` | v59 |
| A (60) | `0060_film_search_index.sql` | 12:25:22 | `0000255f-00000002-0000513a-fc6c6a318be03fd671b47424e33cd739` | v60, `film_search_term` and `film_search_sort` empty |
| B (62) | `0061` | 12:26:34 | `0000255f-00000006-0000513a-e1eb44bdf5da4d377ca0422665199772` | v61 |
| B (62) | `0062` | 12:27:15 | `0000255f-00000020-0000513a-a0f55119af68f909af0939d8c7a93028` | v62, `event_authority` seeded (1 row) |
| C (64) | `0063` | 12:28:28 | `0000255f-00000024-0000513a-e7c8a6262c3b80b94f2e47c42f03d554` | v63 |
| C (64) | `0064` | 12:29:13 | `0000255f-00000028-0000513a-ff59b0a41c9c4f5ee1790115d23b636f` | v64, new Prediction tables empty |
| D (66) | `0065` | 12:30:30 | `0000255f-0000002a-0000513a-13854506b8088afaef18c4902fc6343e` | v65 |
| D (66) | `0066` | 12:31:18 | `0000255f-0000002e-0000513a-3ff075162c36b846a9db8776642494bd` | v66 |
| E (67) | `0067` | 12:32:49 | `0000255f-00000032-0000513a-bea78d885d17aa74ef46c9afde3569fe` | v67 |

Each checkpoint used a fresh `--quiet-until` three minutes ahead and a fresh `--status` between checkpoints (all clean: quiet facts 0, witness 0, no running tick). No file stopped, none returned `statement_failed`, `write_uncertain`, `committed-unaccepted` or an `*_at_readback` code; no retry, restore or rollback ran. The final bookmark after 0067 is `0000255f-00000034-0000513a-f6df6aef6aefe8be50859b2852bcc85b`.

## Result (`--status` at 12:33:12 after 0067)

Schema 67; chain verified for v67 (0 missing, 0 changed, 0 extra; the approved alternate accepted in its derived form); inert `ok`; plan `already_at_target`. The ledger keeps 19,816 rows with the same aggregate witness and `seq` high-water, receipts 6,035, revisions 4,984; the three identity writers (generation 2), their six history rows, the provenance control, the scope and the control rows are unchanged; `film_search_term` and `film_search_sort` are empty. The 0067 backfill touched the 3 chains with attempts as expected; 22 Producer rows, 0 non-terminal. Producer probe after 0067: `ledgerSchema: new`, no open chain, Film/Person `open` at generation 2.

## Limits

- The quiet proof for each file was the live D1 facts plus the Workflow, deployment and probe reads above, valid for three minutes; it is not a continuous proof, and the unobservable items the operator lists (a Workflow that has not yet taken a lease, a Scheduled Task, an in-flight Watchlist promotion) cannot be shown by D1.
- 0068 and later files, flags, Scheduled Tasks, activations and backfills were not touched. Controller acceptance of production and the card closure are the Controller's.
