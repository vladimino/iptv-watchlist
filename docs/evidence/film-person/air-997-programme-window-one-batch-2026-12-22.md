# AIR-997: the programme window as one D1 batch

[AIR-997](https://trello.com/c/DmWu9HoF) · 22 December 2026 · offline. Subject: `readAvailabilityWindow` (`src/availability-reader.js`) for the «В программе» filter (Архив and Скоро) of [ADR 0271](../../adr/0271-person-catalog-public-read-contract-and-person-pages.md), and the amendments of ADR 0271 and [ADR 0248](../../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md) of the same date.

**Result.** The previous reader could not answer a production-size window. The batch reader answers it in 11 statements and 3 round trips, with the same Films and states as the strict by-Film reader. Everything here is local: synthetic data, Miniflare D1 on a development machine, no production call. Production latency is not measured.

## Method

The only production input is the recorded size of the window: 14,158 rows and 6,453 stored Films ([AIR-851 / AIR-852 report](../availability-e3-acceptance-e4-parity-air-851-852-2026-12-22.md), Limits). The synthetic databases use the repository's real tables and indexes, 15,400 Films and four generations of 19,172 rows.

- *Healthy*: 14,158 window rows that resolve to 6,453 Films, with 20 merged Films and 2 retired TMDB ids.
- *Mixed*: the same size with 200 one-hop and 20 two-hop redirects, untrusted, competing, wrongly referenced, vetoed, retired, missing and cyclic Films, and 140 unattached rows.
- *Random 1 to 3*: 500 small identity clusters each, much denser in refusals than production, crossing the hop, alias, claim and competing-Film caps.

The control answer is `readAvailabilityByFilm`, asked for every stored Film, and every redirect target. Its `alias_overflow`, `identity_fanout` and `unbound_rows` reasons are compared for each Film too: no difference in any world.

## The previous reader

With its defaults it stopped at `unavailable` / `budget_exceeded` after 40 statements on the healthy window. The resolver captures at most 16 Films per statement and one read had 40 statements, so no healthy generation of this size could be answered.

## Correctness

| World | Control Films in the programme | Batch reader | Missing or other state | Extra |
| --- | ---: | ---: | ---: | ---: |
| Healthy | 6,449 | 6,449 | 0 | 0 |
| Mixed | 6,357 | 6,357 | 0 | 0 |
| Random 1 | 536 | 536 | 0 | 0 |
| Random 2 | 513 | 513 | 0 | 0 |
| Random 3 | 534 | 534 | 0 | 0 |

*One snapshot.* A writer moved the claims of 40 Films and the references of their rows in one transaction, 178 times, during 60 reads of the healthy window. No read showed a mix of the two states. In a separate control, two single reads without a batch were torn in 296 of 300 pairs and a batch in 0 of 300.

The committed test `tests/availability-window.mjs` repeats the comparison on smaller generated worlds, the production size under the D1 limits, and a writer at every point between the round trips.

## Cost

21 reads per world; wall time includes the local round trips.

| World | Statements / round trips | Rows read | Wall median | Wall p95 | D1 time median |
| --- | ---: | ---: | ---: | ---: | ---: |
| Healthy | 11 / 3 | 266,881 | 573 ms | 710 ms | 205 ms |
| Mixed | 11 / 3 | 276,986 | 585 ms | 622 ms | 213 ms |

No row is written. The binds are two instants and the row cap. The Worker-side evaluation of 6,453 verdicts takes about 125 ms (median of 25 runs), and 200 ms on the first run of a process.

### Person routes with this reader

The delivered route code (`src/person-catalog-reader.js`, `src/person-page-route.js`) over the same two worlds, median wall time of 3 requests, first page:

| Request with `programme=1` | Healthy | Mixed | Statements / round trips |
| --- | ---: | ---: | ---: |
| List, by name | 1,255 ms | 1,227 ms | 35 / 22 |
| List, by Film count | 1,057 ms | 1,102 ms | 34 / 22 |
| List, watched, by watched count | 1,114 ms | 1,129 ms | 34 / 22 |
| List, watched, Watchlist, both roles | 1,238 ms | 1,326 ms | 35 / 22 |
| List with a text | 850 ms | 839 ms | 41 / 29 |
| Filmography of the largest Person | 891 ms | 860 ms | 46 / 34 and 47 / 35 |

The totals (33,935 and 33,581 Persons) and the complete filmography walks (697 and 685 Films) equal the control. Rows read are 280,000 to 646,000 for each request. Both worlds answer `incomplete`: they have no replay mark, and the healthy one also has one Film (10 rows) whose rows name a TMDB id that the owner retired, which the by-Film reader refuses too. With the mark added and those 10 rows removed the healthy world answers `complete` with the same totals. The list with the filter is above 1 s even without network time.

## Rejected alternatives

- **Raw stored ids without the identity check.** 33,922 instead of 33,581 persons in the mixed world, so the filter would show persons who are not in the programme.
- **A strict check per result.** 755 statements and 877,000 rows for the largest person (1,708 Films); 306 to 308 statements when limited to candidates.
- **A limit of 50 Films.** 22 statements, but a cut list.

## Limits

- Production latency, memory and CPU are not measured. The measured list time is already above the 1 s p95 threshold, and D1 in production adds network time to each of the 3 round trips.
- The memory figures are from Node, not from a Worker: about 3 MB of answers and about 33 MB of heap before collection.
- The size is one recorded generation. The row cap of 40,000 leaves about 2.8 times that window; the next largest statement returned about 10,000 synthetic rows, and production claim volume in the window was not read.
- Five of the ten generations checked in the AIR-852 report were only partly attached. On such a run the state is `incomplete` and the list is short, by design.
- One refused or unattached row anywhere in the window makes the state `incomplete`. How often production is `complete` is not known.
- The home page counts only Watchlist Films from the stored programme document, and `/api/programme` and Finds carry slots over from the previous run (ADR 0267). This set reads only the pinned run, so the counts can differ.
