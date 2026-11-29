# AIR-712: bounded read-only census plan (2026-11-29 UTC)

Status: **the alias-spelling slice was executed once** at 2026-11-29 20:13 UTC. The aggregates are [the census evidence](air-712-census-2026-11-29.md). This page stays the question set. It does not replace that measurement.

What that cut separates, and what it does not. `filmsNoSeedPresent` (11,707) is seeds absent from a successfully read index. `filmsSomeSeedAbsent` is 0: partial seed absence was measured and is empty, and it is not the unresolved-candidate count (1,459). `filmsUnproven` is 4. A unique holder (5,875) is not labeled current or stale: currentness was not read. The no-holder no-seed cell is 7,138 of the proxy, not of the eligible population. Recorded duplicate model work and body content stay unknown.

The operator that ran is `prediction-alias-census@4` from [#1155](https://github.com/vladimino/iptv-watchlist/pull/1155). The earlier note that no operator was merged is historical. This page does not authorize another read. It is independent of the final disposition of [ADR 0229](../../adr/0229-ordinary-prediction-work-uses-the-proven-storage-key.md). No credentials, film ids, titles or raw rows belong in public evidence. A point diagnostic that answers `unavailable` (as `tmdb_6950` did) is unknown, never absence.

## Questions and what each count means

1. **Holders:** per proven Film, which authorized spellings hold a prediction pointer, a fingerprint, lineage-only rows, a pointer with an unreadable body, or only a retry record (taxonomy of ADR 0229 B).
2. **Currentness:** for a single holder under the non-queue spelling, is the stored version current under the actual queue rule (current profile, lineage, transition registry, fingerprint compatibility, recovery revision and denials).
3. **Potential unnecessary selection:** Films the queue would select on the pinned basis although a holder is current. This is a **potential** count. **Actually recorded duplicate work** is a separate count: two lineages or pointers under two spellings observed over a **retrospective window** pinned together with the basis (the run and receipt evidence of two model executions on equal inputs with no profile, contract or recovery change between them). A pre-acquisition cutoff cannot select later writes, so the window ends at the pin. If provenance cannot prove redundant execution, only potential work and duplicate stored facts are reported and actual repeats are `unknown`.
4. **Eligibility class sizes** (including single-spelling no-seed Films, which the narrower write policy of ADR 0229 decision 6 concerns, and every current/no-holder category) for ADR 0229 decision 6: Films with two authorized spellings, split by ratings seed present/absent, coverage complete/partial, catalog-only/Watchlist/rated, holder/no holder.

Every count carries a coverage status (`complete`, or `partial` naming what was skipped). Counts under moved or partial coverage are reported as such, never as complete or zero.

## Acquisition: shared primitives, not a pointer scan

Canonical ownership is **never inferred by scanning pointers** (ADR 0216 6b). A census operator, when one is accepted, is a bounded offline read-only tool built on the approved shared primitives: `FilmAggregateResolver` (identity read-set and fence), `FilmAggregate.aliases`, `FilmAggregate.readRatings` (ratings-link seeds, reverse candidates, fact-record `etag`s, settlement and absence predicates, coverage token) and `catalogStoredIdentities` (set-based claims, redirects, retirement), plus the queue's own decoder for the stored queue (the queue document is chunked and may be dict1 encoded: the owned decoder is used and the queue **revision/digest** is the token, not `refreshedAt`). Where a primitive cannot be called read-only from the tool, the exact equivalent SELECT acquisition is documented with a parity test against the primitive on a fixture.

Inputs, all from one pinned basis: the prediction domain (`prediction_domain_authority` mode and generation, pointer, fingerprint and lineage rows), the Film/Person authority generation, the ratings generation, the stored queue (decoded) and its digest, the current taste profile and lineage, the fingerprint transition registry and compatibility rule, the recovery revision and denials, and the catalogue, programme and Watchlist membership needed by the queue's eligibility rule.

## Tokens, cutoff and consistency

A cutoff instant is pinned before the first read. Row counts are **not** content tokens. Before and after the run both domains are pinned and revalidated: Film/Person generation and claims digest, ratings generation and link-document `etag`, prediction generation with a pointer, fingerprint and lineage rows digest, queue revision and digest, profile version and hash, recovery revision. Any moved token marks the affected counts `moved` and the run invalid for them; a partial result states its coverage and a continuation strategy over the **same** basis (keyset pages) or declares a new observation. It never reports a false complete or a zero.

## Transport, allowlist and budget

- **Transport and authorization:** the read transport and its authorization are to be named by the Controller with the Read GO (owner-only D1 read surface or an offline snapshot). This plan assumes **no new public route and no deployment**, and no per-film network fanout.
- **Allowlist:** `SELECT` only against the tables above, with the existing D1 REST read transport and the existing read-only R2 client pattern for any later bounded body `GET`. `HEAD` proves existence only and is **never** used to verify a body digest; a body-dependent count uses an authorized bounded `GET` plus hash or is reported unknown. No statement that can write, no Worker route that writes on read (see the [read side-effect baseline](../../reference/api/read-side-effects.md)).
- **Paging and bind limits:** keyset paging on `film_id` with the id list bound as one JSON text per statement (`json_each`), chunk size set from the actual D1 bind and statement-size limits verified at Read GO time. The 1500-id chunk of the title reader is **not** assumed safe for every statement shape.
- **Budget:** statement, row, byte, memory and request estimates come from a production-shaped offline fixture (about 9.3k Films, the real orphan-pointer and claim density, the real missing/current mix) and are measured before the Read GO is requested, compared with `main`. Earlier numbers in drafts of this plan were provisional and are **withdrawn**. The measured fixture result (83 statements, about 53k rows, about 53 MB for about 9.3k Films) is in the operator evidence; the Read GO request carries that budget and its continuation strategy. Stop conditions are: any pinned token moved, an unreadable chunk, the approved budget exhausted. On exhaustion the report states coverage and the continuation strategy.

## Output

Aggregate counts only, with the pinned basis tokens (digests, not rows), coverage statuses and the cost actually used. A dated evidence page under `docs/evidence/prediction/` records them after the run.
