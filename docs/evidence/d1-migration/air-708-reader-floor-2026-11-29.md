# AIR-708 reader floor (offline)

29 Nov 2026. Offline only: SQLite stand-in and the pure policy/event functions. No production read or write, no migration, no repair run.

What this stage delivers, and does not:

- `liveCoverageObligations` counts live EPG `film_facts` and `film_identity`. Freshness, the footer and the Monitor use it. An exact passed generation with that count above 0 is `partial`, not `current`.
- `dueResults` skips `film_identity`. The cross-run sweep does not settle that kind. No obligation is inserted and the snapshot still stops on a local identity refusal.
- `repair_exhausted` and `repair_stalled` are derived from existing columns (`owner_epoch`, `created_at`, `settled_at`, `code`). A missing count stays null. It is never stored as 0 and never reported as `current`.
- The Monitor read stays three statements plus the conditional prior-generation lookup, before and after the Stage M columns exist. The authority statement probes `sqlite_master` with `instr()`. The run statement names `resolved_target` and `repair_outcome_id` only when that probe says they exist, as scalar subqueries, not as another round trip. Until then `recoveredFilms`, `unannounced` and `unannouncedOlder` are null. `recoveredSources` uses only `state`, `settled_by`, `kind` and `source_generation`, so 0 is a real zero. A boolean or a padded string is not a count.
- A global chain stop still wins. Repair and settlement figures stay on the verdict for a passing, lagging or stalled run as well. Unknown coverage keeps an open no-progress incident. This change does not apply a migration.
- `outcomeEvent` renders `repaired` with null counters when those columns are absent, and an unknown outcome as `hold: unknown_outcome`. `outcomeInsert` still rejects `repaired`. The stored CHECK is unchanged.

The Monitor read stays three statements plus the existing conditional prior lookup. The column probe is on the authority statement. Film and unannounced counts are scalars of the run statement once the probe matches.

## Visual check (written, no screenshots)

Opened a local page in headless Chrome (29 Nov 2026) that loads `public/styles.css`, the footer markup from `public/index.html`, and `public/app.js` (`renderFooterStatus`, `eventHTML`). `public/status-footer.js` is the other footer surface; it contains the same producer phrases, and `tests/status-footer-ui.mjs` requires that reader slice to match `public/app.js`.

At a 1280px window the producer cell was 326px wide (the footer column) and the event list 1151px. A requested 390px window was laid out by this Chrome at an inner width of 500px, with the producer cell at 440px and the event list at 445px. In both, `scrollWidth` equalled `clientWidth`: the lines wrap, they do not overflow sideways.

- Current: «работает · актуально для опубликованной программы · EPG от 25 нояб., 09:00». No coverage figure and no zero presented as a recovery.
- Partial: «ожидает · проход завершён, покрытие ещё открыто» plus «открыто покрытие: 2», «фаза A: 1», «фаза B: 1», «восстановлено источников: 3», «разных фильмов: неизвестно», «не объявлено: неизвестно», «не объявлено из прежних поколений: 2».
- Unreadable coverage: «нет данных · покрытие каталога не прочитано» and «покрытие: неизвестно».
- Event card repaired, coverage open 0: success, «Обновление каталога: идентификация фильмов восстановлена», sources 2, films 1, remaining 0.
- Event card unknown outcome: the following card, «неизвестный исход», with no recovery counters.
