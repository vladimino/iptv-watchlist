# AIR-742: offline proof and L0 status of the v56–v61 window

30 Nov 2026. Preparation only. No migration was applied. No scratch D1 database was created.

## Offline

`node tests/d1-migration-window-v56.mjs` and `node tests/d1-migration-window-production.mjs` passed on scratch SQLite built from the repository files. The v56 suite covers pins, reference regeneration, checkpoints 59 and 61, preservation of one historical Producer outcome row (`pub_mode` and repair counters NULL), refusal of capture mode and of a non-empty `event_publication`, refusal of a held enrichment lease and of the hourly tick, wrong manifest digest and start pin, a partial `0057`, statement rollback, a lost response with resume from 57, and the one-token `canonical_producer_chain` alternate left unconfirmed. The historical manifest digest stayed `5ef0a8bf05f46664c1203736aa18e924dec2b5ba256ad0ac8299ddcd2508125b`.

The v56 manifest digest on this preparation is `35f4223c17530f664cbffc3d30d3d9046dae645d3aafd5c1a9841034a38946a6`. Recompute it from `--status` on the commit under review. A later edit of the operator changes the operator digest on purpose.

Review follow-up, same day: the suite also runs `readPublicationSchema` (absent at 56, active at 57–61) and `readEpisodeSchema` (absent at 60, ready and gate off at 61), keeps a full Watchlist effect row, a historical unit result, a tick and a projection row, refuses a released chain before `0060` including one that appears on the boundary re-read, rolls a scratch batch back when a later statement fails, and fails the readback when `resolved_target` is set behind the operator.

Second review follow-up, 1 Dec 2026, rebased on the then-current `main`: the send boundary is judged on a clock taken after the bookmark and the last read (a clock crossing `:55` during that read and a read older than 60 s both stop the file); the fresh read must still be at the predecessor and name the same next file; `bookmarkBefore60` is returned on success and failure through the CLI wrapper; the v56 view carries no historical dormant verdict; the before-image adds digests of the authority markers and control rows. The suite now runs the real `publishSnapshot`, `pendingEffects`, `completeEffect`, `drainOutcomes` and `deliverTicks` on the migrated 56→61 database (capture off, publication gate off) and compares every historical column of every seeded row before and after. The per-file external quiet facts are specified in the runbook and are to be populated live for the GO. Scratch SQLite only; nothing was applied.

## Read-only production status

30 Nov 2026 19:07 UTC. `node scripts/d1-migration-window-production.mjs --target iptv --window v56 --status`. `writes: false`. Schema 56. Files pinned. Chain not verified: only `table:canonical_producer_chain`, `knownAlternateUnconfirmed: true` (hash `68a792a519e37cfe`, the AIR-603 alternate). `inert.ok`. `producerLiveLeases: 1`; prediction, Discovery, transfer, projector and import counts were 0. `letterboxd_admission_authority` was `d1` generation 2. Decisions for 59, 60 and 61 were `predecessor_unverified` / `known_alternate_unconfirmed`.

Not read in this session: `EVENTS_PUBLICATION` and Discovery intervals, Workflow instances, Scheduled Tasks, in-flight Watchlist promotion, deployed Worker version. Those remain unobservable on the D1 status.

This record is not a GO and does not accept the alternate for versions 56–61.

> **Superseded in part, 2 Dec 2026:** the final sentence above no longer holds. See [AIR-719: alternate accepted for 56–61](air-719-v56-alternate-accepted-2026-12-02.md). The digests quoted in this record are those of the preparation commit.
