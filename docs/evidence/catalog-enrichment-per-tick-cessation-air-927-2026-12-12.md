# AIR-927 per-tick Events cessation: fresh R2 inventory (12 Dec 2026)

Dated measurement, read-only, no authorization granted. Raw keys, ETags and bodies are deliberately not recorded; they stay in a private local artifact.

- Tool: `scripts/events-per-tick-inventory.mjs --r2` (AIR-928 branch), conditional GET, no writes. Two consecutive full runs, the second at 11:32:30 UTC, after the serving Worker version of 11:11:16 UTC.
- Run 1: listed 5051, read 5051, gone 0, changed since listing 0. per_tick 2830 (all `events/items/`, none in `events/pub/`), other_type 2221, ambiguous 0. Last per-tick `at` 2026-12-12T10:55:10.240Z.
- Run 2 vs run 1 by key/etag/size/digest: new 0, gone 0, changed 0.
- Per-tick records with `at` up to 08:41:59 UTC: 2742 (the AIR-928 dated baseline). The 88 later records (to 10:55:10 UTC) are pre-cessation publications by older pinned writers, including the late legacy publication of tick `ce-00005415-3`; they belong to the cleanup cohort, not to a post-cessation failure.
- Not established here: identity comparison with the AIR-928 pre-deploy artifact (not available in this session); witness/lease and version-to-commit mapping for the current Workflow instance (Controller readback). The cutoff is not recorded by this document.

Monitor contract note: the retired catalog delivery fact is `pending: null, retired: true` (ADR 0254 decision 3 originally wrote `pending: 0`; corrected, decision unchanged).
