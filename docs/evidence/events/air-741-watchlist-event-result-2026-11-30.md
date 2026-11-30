# AIR-741: a failed Watchlist Sync was drawn as a success

30 November 2026. Offline only. No production read or write, and no rewrite of stored events.

## What was wrong

`eventPresentationStatus` in `public/app.js` returned `success` for every `watchlist` event. `eventHTML` printed `event.total` as-is and, when `added` and `removed` were empty, added «Состав без изменений».

The Letterboxd Sync slot writer (`slotEventPayloads`) stores a failed watchlist phase as `type: watchlist`, `status: error`, `outcome: error`, `reason: effect_failed`, `total: null`, and empty diff arrays. The journal and the toast therefore showed «Обновлён watchlist · null фильмов», «Состав без изменений» and the green «Успех» badge. The same object is what the 10:32 and 16:31 Europe/Madrid cards of 30 November 2026 carried. Those payloads are not corrected in storage.

## What the client does now

Classification uses the stored `outcome` and `status` only. `error` and `unavailable` are errors; `interrupted` stays an interruption even though that outcome is stored with `status: error`; `incomplete`, `rate_limited`, `skipped_missed` and `disabled` are warnings; `committed`/`success` and `no_change`/`noop` are successes. A disagreement other than that interrupted pair takes the worse class and is never a success. A payload with neither field remains the legacy commit and stays a success.

The error title is «Не удалось обновить watchlist». `effect_failed` reads «Не завершена обработка предыдущего обновления». Other writer reasons are fixed sentences; an unknown reason is «Причина не из известного списка.» and the raw value is not inserted. «Состав без изменений» is shown only when a success proves it. A missing total on a success is «число фильмов неизвестно». The toast uses the same title and the same line. The «Результат» filter uses the same function, so these cards match «Ошибка».

## Proof

`tests/events-result-status.mjs` and `tests/events-toast.mjs` cover both stored error shapes, a committed change (links and a rating group), a confirmed `no_change` with total 0, a null total, a legacy success, the warning and interrupted outcomes, an unknown reason, and conflicting fields.

Headless Chromium (30 November 2026) loaded the same `public/app.js` renderer with the stored error shape and a committed addition. At a 1280px window the list read «Не удалось обновить watchlist», «Не завершена обработка предыдущего обновления», the «Ошибка» badge, then «Обновлён watchlist · 2 фильма» with the film line; the toast used that same title and line. A 390px window was clamped by headless Chromium to an inner width of 500px; the same text was shown and `scrollWidth` did not exceed the viewport. Screenshots were not stored. Production records of 10:32 and 16:31 were not opened in this pass.
