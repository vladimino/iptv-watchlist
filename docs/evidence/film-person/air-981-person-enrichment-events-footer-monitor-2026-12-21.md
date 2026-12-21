# AIR-981 Person Enrichment Events/footer/Monitor delivery

[AIR-981](https://trello.com/c/AIR-981) · 21 December 2026 (UTC). Offline evidence from `origin/main` code and tests; no production read, write, flag or Task.

## Delivered

| PR | Merge SHA | Content |
| --- | --- | --- |
| #1841 | `45a51ce` | Shared Person status model (`src/person-enrichment-status.js`) |
| #1843 | `0974bea` | Proven per-tick Person counters in `counts_json` |
| #1845 | `1461cf2` | Events: Person section of the hourly progress Event |
| #1847 | `25c8866` | Monitor: Person Enrichment stream |
| #1850 | `44538ab` | Footer: `person_enrichment` source |
| this PR (U5) | see GitHub | Parity test, footer scope short-circuit, doc fixes, this page |

## Proven by tests

- State decisions: `tests/person-enrichment-status.mjs` covers the listed state cases and the PATHS×BAD invalid-input substitution. A larger 4,536-cell exhaustive table was run only as an external reviewer probe, not committed, and is not reproducible from the repo.
- Parity: `tests/person-enrichment-parity.mjs` runs the Monitor lane path and the footer path on the same migrated sqlite worlds (24 scenarios: scope absent / not activated / disabled; control none / inactive / active / paused; lease live / expired / exactly at now; bootstrap running / none / done; fresh / stale / stuck progress; no tick clock; tick outside the 8 h window; tick left in `started`; failing / backoff; paused+stuck; lease+stuck) and asserts identical model output (the `at` clocks excluded).
- Golden Film output: the Film verdicts and the hourly Film result are identical with and without the Person sections.
- Footer default: with the person scope absent, not activated or disabled the footer answers from the scope row alone (two statements), with the same model state as the full read.

## NOT proven in production

- The `person` scope row is absent in production, so every surface shows `not_activated`; no Person unit has run there.
- Natural Person progress (`personProgressAt`) has not been observed.
- Changed versus unchanged is not provable (no per-row changed column; source upserts are conditional on `observed_at`): `deltas` is `{known:false}` and there is no such counter.
- Deep-only coverage (complete, gaps, portrait coverage) is an unbounded scan and is shown as unknown in the footer.
- A Film wedge that holds the drain lease shows `waiting_film` by design, not a Person failure.
- The AI path undercounts (`personAttempted` per batch, no failed/deferred feed).

## Next acceptance trigger

The owner activating the `person` scope is a separate decision and is not part of this card. After an activation the first natural ticks with `personProgressAt` are the acceptance observation.
