# AIR-764 — A3 implementation of the canonical cast credit statement (offline)

16 Dec 2026. Offline. No production read or write, remote binding, deployment, flag, migration, Task or data write. `person_reader.ready` stays false; the peak-memory gate and G8 stay open. This delivers the inert implementation of candidate A3 selected by the [cast A/B evidence](air-764-cast-ab-workerd-2026-12-16.md); it is a bounded allocation reduction, not a proven peak-memory improvement.

## What changed

- `src/film-person-authority.js`: `CANONICAL_CREDIT_PROBE` takes an explicit `facts` option (default true, so `CREDIT_SELECTION_SQL` is unchanged). The new `CANONICAL_CREDIT_SELECTION_SQL` is built from the shared generator pieces with `facts=false` in both role arms; name facts and original are computed once over the union; a guard row of rank -1 is returned when the mode is not `canonical` at statement time. No SQL string replacement.
- `src/canonical-catalog-reader.js` (`catalogEmbeddedCast`): the per-Film batch uses the new statement and refuses a rank -1 row with `canonical_read_unavailable`. The opening proof and the closing mode+generation fence, `catalogCastStill`, identity/Film/Person revision and claim fences, `CAST_BATCH`, `CAST_CAP`, budget+1, dedup, partial and order handling are untouched. The page route and `FilmAggregate` keep `CREDIT_SELECTION_SQL`.
- `build.mjs`: the scoped-import preamble lists the new name.
- The inner statement is byte-identical to the A3 patch statement of the A/B (5,309 bytes inner; outer 5,429 bytes against 8,501 for base), so the measured allocation result applies to this implementation without re-measurement.

## Checks (offline, local sqlite and workerd)

- New core test `tests/air764-cast-credit-selection.mjs`: for limits 1, 2, 3, 10 and 201, canonical mode returns the same consumed rows in the same order as `CREDIT_SELECTION_SQL` (rank ties between roles, director and actor arms, holders, name facts, original, `probe_full`); a probe at its bound and hundreds of contributions of one holder keep the partial flag; name facts and original occur once in the statement and no legacy probe is sent; legacy mode returns exactly the guard row; a malformed fact list is `canonical_read_unavailable` through the real reader.
- `tests/air764-cast-flip-race.mjs` (mode flip after the opening proof, stay and flip-back) still passes with the implementation.
- Existing cases on the changed code, all passing: `canonical-catalog-reader`, `canonical-person-credit-reader-mode`, `canonical-person-film-revision` (real writers racing after selection through the real reader: `mutateFilm`, `mergePersons`, `splitPerson`, credit-record writes, stale revisions and claims, redirects), `film-person-credit-rank-candidate`, `film-person-credit-rank-profile`, `catalog-available-retention-contract`, `watchlist-routes` and the `get-write-audit` read-side-effect audit (no new write on a read).
- Full-projection VM cost, `film:tmdb:1001`, control / e6 / dense50, the statement itself rather than `count(*)` ([receipt](air-764-cast-ab-sql-check-2026-12-16.json), field `vmStepsFullProjection`): base 4,228 / 7,408 / 19,600, A3 4,194 / 7,374 / 19,566 (-0.8% / -0.5% / -0.2%). Credit-index seeks 4, no full scan; 0 Films with differing rows over all 1,101 Films in each fixture. The script now builds its arms from the pinned baseline `0c08cb3`, since `src/` contains the implementation.
- Built entry: `node build.mjs`, then the strict workerd harness on the working tree (`--root` the repository, canonical mode, programme, two rounds) for `control` and `e6`: `ok`, HTTP 200 for every request, per-route cast hashes equal the oracle, `noObservedStateChange`, entry digest `176aec395ea50bad`.

## Limits

Modelled fixtures; one machine. The allocation volume reduction is inherited from the A/B and was not re-profiled; sampled peak and D1 billed reads are not measured. The route zero-write evidence is the existing read-side-effect audit and the harness `noObservedStateChange`, not a production probe.
