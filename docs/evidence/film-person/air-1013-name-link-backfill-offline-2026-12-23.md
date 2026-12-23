# AIR-1013: offline verification of the name-link operator for already enriched Films

**Date:** 2026-12-23. **Scope:** offline only; scratch sqlite with the real migration chain and writers, injected Letterboxd and TMDB responses modelled on TMDB movie 31017. No production, Letterboxd or TMDB access.

`node tests/canonical-person-name-link-production.mjs` passed. It covers: the dry run leaves the Person, credit, state and cooldown tables unchanged; apply gives one Person and reads it back; replay writes nothing; a `complete` stored row with a name-only gap still reads the page and the slugless namesake blocks the pair; a thrown D1 error keeps the report; split and rejected pairs are untouched; a Letterboxd challenge stops the run without a TMDB request or Person write.

Not proven: behaviour against production data and the real D1 HTTP transport; how many pairs exist, and the run time. Those come from a dry run, which has not been made. [Runbook](../../runbooks/canonical-person-name-link.md). **Not a GO.**
