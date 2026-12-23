# Mirror fallback diagnostics (retired)

The answer from the R2 compatibility mirrors is retired with [ADR 0177](../adr/0177-read-only-mirror-fallback-for-film-and-programme.md) (AIR-649), and so are its `mirror_fallback_*`, `mirror_validation_failed` and `degraded_write_refused` events. There is nothing to diagnose here. A failed programme or Watchlist read is a typed refusal: see [failed reads](../reference/api/degraded-reads.md).
