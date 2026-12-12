# AIR-927 per-tick Events cessation: fresh R2 inventory (12 Dec 2026)

Dated measurement, read-only, no authorization granted. Raw keys, ETags and bodies are deliberately not recorded; they stay in a private local artifact.

- Tool: `scripts/events-per-tick-inventory.mjs --r2` at AIR-928 branch revision `18e2c7f`, conditional GET, no writes. Two consecutive full runs, the second at 11:32:30 UTC (after the serving Worker version of 11:11:16 UTC). Handoff: [AIR-927 Trello comment](https://trello.com/c/E0KJgZg5#comment-6b1d314bd58dfc8c5a71a1dc).
- Run 1: listed 5051, read 5051, gone 0, changed since listing 0. per_tick 2830 (all `events/items/`, none in `events/pub/`), other_type 2221, ambiguous 0. Largest per-tick `at` 2026-12-12T10:55:10.240Z.
- Run 2 vs run 1 by key/etag/size/digest: new 0, gone 0, changed 0 (independent dated negative evidence between the two runs).
- Observed timestamp partition only: 2742 per-tick records have `at` up to 08:41:59 UTC and 88 have a later `at` (to 10:55:10 UTC). `at` is not publication time, and the equality of 2742 with the old aggregate count is not a key/ETag identity comparison. One late delivery is independently observed by the Controller: tick `ce-00005415-3`, delivered 10:55:10.746Z.
- Outstanding, not established here: attribution of the 88 later records to older writers, identity comparison with the AIR-928 pre-deploy baseline (not available in this session), witness/lease and version-to-commit mapping for the current Workflow instance. The runbook proof and the AIR-928 destructive gate stay in force; no cutoff is recorded.

Monitor contract note: the retired catalog delivery fact is `pending: null, retired: true`, and `catalog_enrichment_tick` is listed in `pending.retired` (ADR 0254 decision 3 originally wrote `pending: 0` and a zero carrier; corrected, decision unchanged).
