# AIR-899 S5b-R: local connection fixture for the first reader request

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Handoff: [comment](https://trello.com/c/dBmAI1Jw#comment-6b1fdafbdf88ef7787be2d26).
- Local HTTP only. No Cloudflare, no shadow, no production read.

## What the fixture checks

`tests/film-search-w2-connection.mjs` points `createW2Adapter` at a loopback server. The statement is the one the reader sends first: `SELECT name FROM sqlite_master WHERE name IN (?,?,?,?)` bound to `film_search_term`, `film_search_term_by_film`, `film_search_sort`, `film_search_sort_order`.

The client pool is an `undici` `Agent` with `connections: 1`. The server assigns an id to each accepted socket and records its `close` event. Global `fetch` and a second adapter object are not treated as a separate pool.

| Step | Observed |
| --- | --- |
| Second request on that pool | same socket id, `close` has not fired |
| Request on a second `Agent` while the first socket is open | different socket id, the first socket still open |
| Same statement from a child process | different socket id, the parent's socket still open |
| Server ends the warm socket, the test waits for `close`, then the first pool sends again | new socket id |
| Server accepts the connection and never responds | one accepted socket, `provider_network`, no second request |

The last case is bounded by the adapter timeout of 400 ms. The proof is the single accepted socket and the error code. A 10 s race only stops the test if the timeout never fires.

## What this does not establish

The fixture does not reproduce the 120 s production timeout and does not name its cause. A new port after a short sleep is not evidence that a socket closed.

## Next step

No production probe. Three reads from an idle client would not recreate the load-to-traversal boundary, and a fast answer would not change the next decision.

A later run, only with a separate GO, is one scoped R2 traversal: the merged one-pass derivation, the measured wall time from the end of the index rebuild to the first traversal request, that request sent from a fresh process, the existing phase and request telemetry, and the same reader, schema, caps and fail-stop. A timed-out call is not retried. This note does not authorize that run.
