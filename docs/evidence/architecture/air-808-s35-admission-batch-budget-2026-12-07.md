# AIR-808 S3.5: the admission batch with the search index maintenance (7 December 2026)

Scope: offline measurement of the unified admission commit (`commitUnifiedAdmission`) on the sqlite3-CLI D1 stand-in over the full migration chain through 0067. No production read or write, no schema apply, no Worker or R2 access. The fixture is section 9 of `tests/film-search-index-admission-writers.mjs`: an attach to a Film that already stores 40 aliases of about 70 characters, the maintenance gate open (offline test mode), `maxBinds: 100` enforced by the stand-in. It is a measured budget of that fixed fixture, not a production prediction.

| Quantity | Measured |
| --- | --- |
| Statements in the complete admission batch (two receipt tails included) | 119, of which 78 are the index unit (a whole-set replacement of that Film's unit) |
| SQL text sum (bound tracer of the merge budget, `measureStatements`) | 50 256 bytes |
| Bound values sum (same tracer) | 55 380 bytes |
| Largest single statement (SQL plus bound values) | 4 424 bytes |
| Largest bound-parameter count of one statement | 100 |

The index statements stand before the revision bump and both receipt tails after it. A mint of a new Film has a unit of its own title and the short code only. The unit size is driven by the Film's stored aliases, so the activation obligation of `docs/reference/domain/film-search.md` (measure the heaviest real Films before maintenance is enabled) is unchanged and applies to admissions as well. Limits: one fixture, no timing reported, the heaviest real Films are unknown.
