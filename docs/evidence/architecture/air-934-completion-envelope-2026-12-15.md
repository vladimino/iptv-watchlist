# AIR-934 completion envelope proposal, 15 Dec 2026

Offline only. This note does not authorize a production read.

The 14:20 Madrid invocation on checkout `78fcd6d4` is INCOMPLETE. Six classes are retained and are not repeated: `exact_name`, `prefix_name`, `substring_rare`, `browse`, `alphabetical_text`, `watchlist_filter`. They stay valid only while the reader, authority seam and search work contract remain the ones in `c5752a1a`, and while the AIR-899 ordered parity for those plans still stands. `substring_dense` had no sample. `short_tokens` filled three pages with exact and prefix rows and never reached the token phase. The historical STOP receipt on `19b0d139` stays as it is.

Serving acceptance still needs both receipts. This proposal does not waive a missing class, does not raise the 50 000 / 400 / 120 s / 10 s ceilings, and does not treat the remaining schema inventory as work that must be done first.

## Selector

`run --confirm-go` is unchanged. `selectDenseGram` and `selectShortToken` are not called by it. Both use the existing keyset seek and the bounded `COUNT`, inside one declared range, and stop at the first qualifying term or the seek ceiling.

Dense, range `a`–`b`, at most 16 sends. The first gram whose bounded count is 501 is the candidate. Rare grams are not kept just because they sort first. On the real-schema fixture this returns `abb` with count 501. If 16 sends find none, the class stays incomplete and the range is not widened in that run.

Short token, same kind of seek, at most 8 sends. A token shorter than three characters is kept only when the bounded count of name terms strictly above it and below the next same-length bound is at most 49, so three pages of 25 cannot be filled by that prefix alone. On the fixture, `zz` qualifies and `ab` does not, because the `ab` name prefix is larger than 49. A run that finds no such token reports incomplete and does not invent a cursor.

## Proposed one-run ceiling, not a GO

Two classes only. Input at most 16 dense sends plus 8 short-token sends. Page rules stay limit 25, three pages, work bound 200, set max 500, including the existing short-token third page. Proposed run ceiling inside the standing caps: 20 000 provider `rows_read`, 120 sends, 60 s wall, 10 s per call, `rows_written` 0. A missing witness or a spent seek budget is INCOMPLETE. A crossed ceiling is STOP. No second budget.

Acceptance links the retained six classes by execution SHA `78fcd6d4` to the new receipt by its own SHA. The new receipt must show a gram witness for the dense class and a token witness for the short class, with attempted and answered shape totals. That pair is the measurement. It is not Main or Admin activation.
