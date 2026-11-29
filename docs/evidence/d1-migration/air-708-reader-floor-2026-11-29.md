# AIR-708 reader floor (offline)

29 Nov 2026. Offline only: SQLite stand-in and the pure policy/event functions. No production read or write, no migration, no repair run.

What this stage delivers, and does not:

- `liveCoverageObligations` counts live EPG `film_facts` and `film_identity`. Freshness, the footer and the Monitor use it. An exact passed generation with that count above 0 is `partial`, not `current`.
- `dueResults` skips `film_identity`. The cross-run sweep does not settle that kind. No obligation is inserted and the snapshot still stops on a local identity refusal.
- `repair_exhausted` and `repair_stalled` are derived from existing columns (`owner_epoch`, `created_at`, `settled_at`, `code`). A missing count stays null. It is never stored as 0 and never reported as `current`.
- On the stock schema the Monitor read is still three statements plus the conditional prior-generation lookup. `instr()` of `sqlite_master.sql` sits inside the run statement and does not name `resolved_target` or `repair_outcome_id`. Those figures (`recoveredFilms`, `unannounced`, `unannouncedOlder`) are null. `recoveredSources` uses only `state`, `settled_by`, `kind` and `source_generation`, so 0 is a real zero.
- When both Stage M columns exist, one extra SELECT reads them. That statement is not added on the stock schema, and this change does not apply a migration. A global chain stop still wins; the repair and settlement figures stay on the verdict.
- `outcomeEvent` renders `repaired` with null counters when those columns are absent, and an unknown outcome as `hold: unknown_outcome`. `outcomeInsert` still rejects `repaired`. The stored CHECK is unchanged.

The stock Monitor read stays three statements: the counts and the column probe are inside the run statement, plus the existing conditional prior lookup. The Stage M film and unannounced counts are a fourth statement only after those columns exist.

## Visual check (written, no screenshots)

Rendered `producerDetail` from `public/app.js`. `public/status-footer.js` carries the same function; `tests/status-footer-ui.mjs` requires the two copies to match, so both footer surfaces show the same lines. No new layout rule, so the line wraps the same way at a desktop width and a mobile width.

- Current, coverage 0: publication time only. No coverage phrase and no zero presented as a recovery.
- Partial, three recovered sources, films and unannounced null, two older unannounced: «открыто покрытие: 2», «фаза A: 1», «фаза B: 1», «восстановлено источников: 3», «разных фильмов: неизвестно», «не объявлено: неизвестно», «не объявлено из прежних поколений: 2».
- Coverage unreadable: «покрытие: неизвестно». The code text is «покрытие каталога не прочитано».
- Event card `repaired` with `coverageOpen` 0: success, «Обновление каталога: идентификация фильмов восстановлена», sources 2, films 1, remaining 0. The product name is «Обновление каталога».
- Event card unknown outcome: warning, «неизвестный исход, нужна проверка». No recovery counters.
