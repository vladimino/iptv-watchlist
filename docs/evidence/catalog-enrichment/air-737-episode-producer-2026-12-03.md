# AIR-737: offline proof of the Catalog Enrichment episode producer

3 Dec 2026. Scratch SQLite and an in-memory bucket only. No production read, no production write, no apply to D1 `iptv`, no flag, no Task.

## What was run

`node tests/catalog-enrichment-episode-producer.mjs`: the real migrations (through `0061`, or `0060` for proven absence), the real drain and Workflow body with injected upstream fetches, the D1 stand-in with injected lost replies and failures, and a bucket with injected put failures.

## What it shows

- Version 60 and a present-but-off schema (baseline NULL) run the legacy path: no generation, `emission` NULL, the terminal tick delivered per tick, no note, report or witness. A throwing probe is the legacy path.
- The acquire allocates one generation per taken lease. A reused lease id before expiry, another holder, and a lost reply allocate none; a lost reply leaves the generation moved and unguessed. The same lease id after release or expiry is a new generation.
- Every new tick has `emission = member` and is neither delivered nor counted as an undelivered run by the Monitor; a NULL-emission tick is still delivered.
- The series 4, 25, 28, 11, 26, 10 stored as six complete notes closes to one final with `units` 104 (a proven sum of notes, not a census), `failedStatements` 352, delivered with exactly one warning that was published after the first note, while later generations still ran. No per-tick events.
- Errors alone owe one `enrichment_error`; a second note adds none and the first observation is frozen. A partial note keeps only its failure counters, still owes its transition, and makes the final's totals `null` with the observation named. Every note missing, or a note batch that fails, still owes a final with unknown totals. A missing note in an otherwise zero interval is not an empty interval.
- A note for a closed or untaken generation is ignored and changes no final or transition.
- A lost close reply is settled by reading `last_closed_gen` and yields one final. A witness at generation 4 with generation 5 acquired before the reconcile closes through 4; generation 5 is the next episode. Two witnesses before a reconcile close once through the later cutoff. A generation that was not taken is not a witness.
- A lost payload reply, a failed index insert and a failed put leave the report owed; a retry publishes it once under the same id, and a failed row does not block another. Legacy mode keys the object by the occurrence time frozen on the row. An owed legacy transition stays legacy after the publication is switched on; a new-mode final stays new-mode and still goes through the shared writer when the publication is later switched off.
- Holds (`yield`) store no witness and close nothing; a confirmed `idle` stores it, closes and publishes one final whose units equal the sum of the tick units across the held generations. Handover rounds and successors accumulate into one episode. A replayed runId after release is a new generation and never rewrites the first note.
- A pause with queued work closes the interval as `stopped`, a live lease prevents it, and the final says `boundary: stopped`. A zero-length interval writes nothing. An interval proven empty moves `last_closed_gen` and publishes nothing.
- With the gate on and off the same Films give the same units, signals, Films and stop reason; the episode machinery adds at most twelve statements per run (the assertion), with no new upstream request.
- A binary without the episode module keeps the per-tick path with `emission` NULL; a binary with it still suppresses `member` ticks and closes at a control stop.

## Not shown

A production schema version, a production apply, the activation procedure, a natural run, the live Workflow, or the effect of `readEpisodeSchema` on a real D1 latency. The six cards of 29 Nov 2026 are a journal read, not an outbox census, and nothing here proves the 104. A deploy of this change does not apply migration `0061` and does not set the baseline.
