# AIR-976: a new pin leaves Finds empty until Discovery replays (observation, 20 Dec 2026)

Dated observation recorded from the [AIR-976 registration comment](https://trello.com/c/BNpy4TFL), 20 Dec 2026 17:28 Madrid. It applies only to this capture. Nothing was run to produce it again.

| Fact | Value |
| --- | --- |
| Time and code | about 17:12 Madrid, Worker 1554, SHA `57996e75` |
| Generation 543 | about 7180 discovery slots (`basis=discovery`) |
| Generation 544, right after the pin | 1 to 2 discovery slots; title-match showings present |
| `GET /api/catalog/available` | 200, `films: 0`; `catalogFilms` empty |
| Canonical Film and predictions | not erased |

Reading: [ADR 0142](../../adr/0142-epg-owned-generation-addressed-discovery-slots.md) per-run slots and [ADR 0175](../../adr/0175-epg-priority-holds-until-run-complete.md) admission after the certificate make the pinned run's discovery slots empty until replay. Mechanism: [ADR 0267](../../adr/0267-finds-keep-the-last-replayed-discovery-slots-until-the-pinned-run-replays.md) (Accepted).

Not established here: the replay duration of generation 544 and the moment Finds filled again. Acceptance evidence is added on the natural next pin.
