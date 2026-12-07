# AIR-808 S3.6: the owner commit batch with the search index maintenance (7 December 2026)

Scope: offline measurement of the owner review commit (`commit` in `src/owner-review-d1.js`) on the sqlite3-CLI D1 stand-in over the full migration chain through 0067. No production read or write, no schema apply, no Worker or R2 access. The fixture is section 11 of `tests/film-search-index-owner-writer.mjs`: an owner document of 900 verified Film entries, the maintenance gate open (offline test mode only), `maxBinds: 100` enforced by the stand-in, statements measured by a bound tracer around `DB.prepare`. These are measurements, not caps.

## Results

The 900-entry fixture of section 11 (verified Films with one owner title each, Films with no aliases):

| Edit | Affected Films | Statements | SQL bytes | Bound bytes |
| --- | --- | --- | --- | --- |
| One title changed in the 900-entry set | 1 | 71 | 23 542 | 217 228 |
| 900-entry set, 300 Films changed | 300 | 435 | 174 389 | 493 243 |
| All 900 Films changed | 900 | refused `owner_review_too_large`, nothing written | | |

For the 300-Film edit the largest statement is 41 339 bytes (the classification fence, one bound JSON text of the 900 keys) and the largest bind count is 100.

Section 12, the realistic large edit: the 900-entry set, an ordinary one-title edit that also reclassifies N held keys as verified (`classifiedRows` reclassifies the whole set), each newly verified Film carrying A accumulated aliases of about 70 characters:

| Held keys reclassified | Aliases per Film | Result | Statements | SQL bytes | Bound bytes |
| --- | --- | --- | --- | --- | --- |
| 120 | 0 | accepted | 218 | 84 386 | 328 260 |
| 20 | 5 | accepted | 293 | 116 263 | 376 726 |
| 40 | 5 | accepted | 519 | 209 745 | 536 115 |
| 80 | 5 | refused `owner_review_too_large` | | | |
| 5 | 40 | accepted | 477 | 192 048 | 510 164 |
| 10 | 40 | refused `owner_review_too_large` | | | |

Sixteen individually valid 6 KB records (a Person edit, no Film delta): five statements, 100 002 bound bytes, at most 87 798 bytes a statement, accepted. A record that alone passes the 90 000-byte statement budget is refused exactly as before.

## Reading

- The index rows of a Film with five 70-character aliases are about 220 term rows (about 13 KB, 9 statements) and of a Film with forty aliases about 1 100 rows (about 100 KB); the unit is replaced as a whole (ADR 0243). The supported 950 statements / 1 MB therefore hold roughly 70 Films with five aliases and about 9 with forty. This is the residual atomic limit: the legacy whole-set owner commit spent 903 statements on the rows whatever the edit; the owner rows themselves are unchanged and the new volume is the index data of the Films whose evidence changes. A packed `INSERT ... SELECT FROM json_each` shape would only move the binding limit from statements to bytes (the bound bytes alone allow about 75 such Films), so it gains nothing and was not taken.
- Per-Film unit statements (about five each) would have limited an edit to roughly 178 affected Films of the short-title fixture; packed deletes (up to 100 Films per statement) and packed inserts across Films raise this. Rows are packed by binds and bytes, so a Person edit with large records is not refused by the packing.
- Real owner edits through the Admin routes change one title, which costs about 70 statements for a 900-entry set; reclassified held keys add the index rows of those Films.
- An edit beyond the envelope is refused as `owner_review_too_large` before any write. It does not fall back to a deferred reconcile.
- The classification fence adds one or two statements (one bound JSON text of the keys, at most 40 000 bytes each) to every owner commit while the gate is open.
- The activation obligation of `docs/reference/domain/film-search.md` (measure the heaviest real Films and the live count of held keys that become verified in one write before maintenance is enabled) is unchanged.
