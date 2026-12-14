# AIR-899 S5b-R: local connection fixture for the first reader request

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). Handoff: [comment](https://trello.com/c/dBmAI1Jw#comment-6b1fdafbdf88ef7787be2d26).
- Local HTTP only. No Cloudflare, no shadow, no production read.

## What the fixture saw

`tests/film-search-w2-connection.mjs` points `createW2Adapter` at a loopback server and sends the same statement the reader uses first: `SELECT name FROM sqlite_master WHERE name IN (?,?,?,?)` bound to `film_search_term`, `film_search_term_by_film`, `film_search_sort`, `film_search_sort_order`. The server records the client port of each accepted socket.

| Step | Sockets |
| --- | --- |
| Second request on the same adapter, no pause | new port |
| Second adapter object, same process, global `fetch` | new port |
| Request after the server's idle timeout (50 ms keep-alive, 200 ms pause) | new port, completed inside the 1 s adapter timeout |

An accepted connection that never answers fails once as `provider_network` inside the adapter timeout (300 ms in the fixture, under 1 s observed). It is not retried.

A different adapter object is not a different pool here: both use global `fetch`, and this runtime still opened a new socket. The fixture does not show a reused socket going stale. It therefore does not reproduce the 120 s production timeout, and it does not explain that timeout.

The post-fix derivation at 15,500 synthetic films was 303 ms ([the derivation note](air-899-s5b-r2-derive-gap-2026-12-14.md)). The fixture does not insert a multi-minute pause. The old per-gram scan is not used as the pause.

## Live check, not authorized

If a later GO asks for a provider check, it is three read-only executions of that one statement against production `iptv`, and nothing else.

1. One statement, read the response time and `rows_written`. Stop if `rows_written` is not 0, the status is not success, or the call exceeds 5 s.
2. Wait 2 s. Repeat the same statement on the same process. Same stop.
3. A new process sends the statement once. Same stop.

Three calls at most. No export, no shadow, no second statement, no retry of a timed-out call. A hang is reported and the run stops. A fast answer does not prove the cause of the earlier 120 s timeout, and it does not authorize a seventh full traversal. A difference between the calls does not, by itself, name the provider defect.
