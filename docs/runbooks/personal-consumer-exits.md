# Personal consumer exits: read-only operator report (ADR 0246 node I6b, adopted AIR-915 G5)

`src/personal-consumer-exits.js` is the Worker seam for the consumers that used to pin `ratings_domain_authority.generation`: the Letterboxd handover status and combined fence, the archive ZIP preview fence, and the operator marker reads. The consumer inventory and the read-only report are offline data/code in `scripts/personal-consumer-inventory.mjs`. Live Personal writers no longer bump the legacy generation. This page is the operator procedure for the read-only half; it authorizes no production operation by itself.

## What to run

The report is a library read over a D1 binding, not a route: `operatorReport(env)` in `scripts/personal-consumer-inventory.mjs`. It issues only SELECTs (stage statuses for A/B/C and the legacy marker for information) and writes nothing; the offline proof asserts the database file is byte-identical after a report, a status read, a preview capture/check and a handover read. When a gated run needs the live answer, call it from the same offline operator context that already reads markers (the census/preflight scripts), never from a GET route.

Answers to read from the report:

- `stages.A/B/C.state` — `open` only when that stage marker is open at its flip generation; otherwise typed `unavailable` with a reason (`stage_not_open` with detail `absent`/`closed`/`held`/`schema_absent`, `marker_generation_mismatch`, or `personal_unavailable`). An absent staged schema is the pre-G1 state and reads exactly like that; it is not a fault.
- `compat` — the legacy marker as observed (`mode`, `cutover`, `generation`), for information only. After AIR-915 it is a stable snapshot unless a historical G3 flip package or an explicit leftover bump runs; it is never Personal authority.
- `exits.bumpRequired` and `exits.byDisposition` — the accounting from `CONSUMER_INVENTORY`. `bumpRequired` is true only while a `bump-producer` remains. After AIR-915 it is false. The inventory is enforced per file by `tests/personal-consumer-exits.mjs`: a new file pinning the legacy generation that is not inventoried fails the suite; per-consumer completeness inside an already-listed file is review's job.

## Fence semantics (AIR-915)

- Handover: before Stage C is open, `readHandoverStatus` preserves Watchlist authority, Ratings authority and the mode/control/run document etags, plus the Stage A marker. After C is open it skips `ratings_document`, pins I5b executor/orchestration/current-run revs, and asserts ratings `d1`/`open` without generation. A control write trips the fence; a fact write does not.
- ZIP preview: after Stage A is open, `capturePreview` before computing outcomes and `checkPreviewToken` after. The capture reads marker, facts and floors in one D1 batch. `drift` with `personal_facts_revision` means a previewed fact or floor changed; `personal_stage_generation` means the marker moved; `unavailable` means the preview must refuse like a broken legacy marker. Identity/coverage resolution and the preview's other fences stay the live preview's.
- Version token: there is deliberately no Personal `r` replacement. A count/rev-sum aggregate over `personal_fact` is not a change token. After Stage A is open the view-index token omits leftover `r` rather than inventing a global sequence.

## Boundaries

No marker, flag, Task, schema apply, freeze, catch-up or physical DROP/DELETE is authorized by this page. Held AIR-649/651 dispositions are unchanged.
