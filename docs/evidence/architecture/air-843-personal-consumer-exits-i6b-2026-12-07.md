# AIR-843: Personal consumer exits for the legacy generation pin (ADR 0246 node I6b), offline

Date: 7 Dec 2026 (UTC). Scope: L0 offline. No production read or write, no schema apply, no upstream call, no flag, Task or marker change.

## Method

Every world is a scratch SQLite database built from the real active migration chain plus the staged Personal schema of AIR-836, through the shared support harness (`tests/personal-facts-support.mjs`); writes go through the retained AIR-836 writer. The module under test is `src/personal-consumer-exits.js`, imported by nothing in the Worker bundle.

## What is proven, and where

| Area | Test (`tests/personal-consumer-exits.mjs`) |
| --- | --- |
| Typed unavailable: schema absent, no binding, absent/closed/held markers, moved flip generation, stage B not opening A | A |
| No legacy fallback in capture: legacy `d1`/`open` with Personal closed refuses (typed unavailable); the handover legacy proof is preserved on its own segments in both mixed worlds | A, B |
| Handover status: the full live proof preserved (Watchlist + Ratings + control etags, missing document = proven-absent etag) plus the Stage A segment; legacy held refuses, Personal closed does not weaken the legacy proof | B |
| Combined fence executed (complete live expression, Stage A pin composed in the A-open world): etag drift, fact-write drift through the compat pin, stale Watchlist/Stage A pins and invalid evidence all refuse/null in the same statement; no transition on stale evidence | B |
| Preview capture coherence: marker + facts + floors in one `db.batch` call; outcomes decided on the captured rows, proven different from a fresh capture after a write (token bound to those rows) | C |
| Preview-vs-writer parity with the retained comparator: new, replaces, older, equal-id unchanged, clear rating (explicit null) and floor dominance all produce the writer's outcome | C |
| Preview drift: fact commit and floor-only commit drift without any compat bump; compat bump alone is stable; marker reopen drifts, leaving the flip generation is unavailable; unreadable rows fail closed typed, never throw | C |
| Captured-set restriction (residual review): an outcome for a Film outside `capture.filmIds` is rejected `film_not_captured` before the comparator even when that Film has a newer rating; the valid captured-empty case still reports `new`; the canonical digest pins the sorted selected ID set | C |
| No version-token segment: COUNT+SUM(rev) is proven unchanged by a real merge into an empty survivor (the collision), so the view-index/export pins stay retained-compat in the inventory | D |
| Operator report (in `scripts/personal-consumer-inventory.mjs`): stage statuses, informational compat read, exit accounting (28 inventoried consumers: 6 ported here, 5 I6a including the planner module that names the marker only to state its exit, 15 retained compat, 2 bump producers); the database file is byte-identical after every read seam | D |
| Inventory completeness per file over `src/` and `scripts/` (readable data in scripts/; no banned path literals in the src seam); dormancy against the real bundle; the three dormancy suites the first cut broke (`letterboxd-admission-import`, `letterboxd-admission-cutover-operator`, `film-aggregate`) pass unmodified | E |

## Parity statement and limits

The composed fence loses nothing the live fence refuses: etag drift, compat-generation drift from a fact write, and marker drift all trip the same statement, proven executed in fixtures. The preview token is strictly more precise than the legacy generation pin for the rows it captures (fact and floor commits drift even with no compat bump; a compat bump alone does not), and its outcomes are the writer's outcomes on the captured rows, proven scenario by scenario. The view-index version token deliberately has no Personal replacement: the only candidate aggregate collides under reassignment (proven with a real merge), so that pin is retained-compat until a real exit is defined and proven — recorded in the inventory and the runbook, not solved with a global sequence. The handover etag segment likewise stays until the Stage C rows (I5b) retire it at G5. Offline SQLite stand-in, not a D1 run: capture coherence rests on the same single-batch discipline the AIR-836 writer's state read already relies on; the apply, flips and live adoptions (G1–G5) are separate gated work.
