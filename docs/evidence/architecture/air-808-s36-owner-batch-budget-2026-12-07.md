# AIR-808 S3.6: the owner commit batch with the search index maintenance (7 December 2026)

Scope: offline measurement of the owner review commit (`commit` in `src/owner-review-d1.js`) on the sqlite3-CLI D1 stand-in over the full migration chain through 0067. No production read or write, no schema apply, no Worker or R2 access. The fixture is section 11 of `tests/film-search-index-owner-writer.mjs`: an owner document of 900 verified Film entries, the maintenance gate open (offline test mode only), `maxBinds: 100` enforced by the stand-in, statements measured by a bound tracer around `DB.prepare`. These are measurements, not caps.

## Results

| Edit | Affected Films | Statements | SQL bytes | Bound bytes |
| --- | --- | --- | --- | --- |
| One title changed in the 900-entry set | 1 | 69 | 20 790 | 176 722 |
| 900-entry set, 300 Films changed | 300 | 433 | 171 637 | 452 737 |
| Probe, 400 Films changed | 400 | 556 | 222 256 | 545 165 |
| Probe, 500 Films changed | 500 | 680 | 273 134 | 637 598 |
| All 900 Films changed | 900 | refused `owner_review_too_large`, nothing written | | |

For the 300-Film edit the largest statement is 3 452 bytes and the largest bind count is 100.

## Reading

- The supported owner edit envelope (950 statements, 1 MB) is not shrunk. Only Films whose verified owner evidence actually changed are planned; Person-only or unchanged edits plan nothing.
- Per-Film unit statements (about five each) would have limited an edit to roughly 178 affected Films. Packed deletes (up to 100 Films per statement) and packed inserts across Films raise this to roughly 500 affected Films, where the byte total approaches 1 MB.
- Real owner edits through the Admin routes change one title, which costs 69 statements for a 900-entry set.
- An edit beyond the envelope is refused as `owner_review_too_large` before any write. It does not fall back to a deferred reconcile.
- The activation obligation of `docs/reference/domain/film-search.md` (measure the heaviest real Films before maintenance is enabled) is unchanged.
