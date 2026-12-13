# ADR 0257: Canonical Film discovery order

- Status: Accepted
- Date: 2026-12-13
- Decision date: 2026-12-13
- Selected option: one canonical Film discovery-order fact, five nullable columns on `film` and one expression index; SQLite BINARY ascending `film.id` for equal discovery timestamps, including the unknown class. No extra sort key and no second authority. Predictions adopts the same comparator in its provider, cursor and P5 parity scope, and does not switch runtime in this delivery.
- Approval source: [Product Owner decision recorded by the Delivery Controller, 2026-12-13](https://github.com/vladimino/iptv-watchlist/pull/1518#issuecomment-7680116277)
- Card: [AIR-942](https://trello.com/c/CjZqaKOa)
- Related: [ADR 0245](0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md), [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md), [Film and Person lifecycle](../architecture/film-person-lifecycle.md), [D1 schema](../reference/data/d1-schema.md#canonical-discovery-order-adr-0257-accepted-not-applied-not-numbered)

## Context

One canonical Film has one discovery order. The accepted prediction selection orders by that time descending, with an absent or invalid time as zero and `film.id` ascending as the tie-break. The product rules for the fact are fixed: Discovery supplies the verified instant of the first proven discovery of that `film.id`; rediscovery does not move it; a Film created from Letterboxd has no discovery fact until a confirmed discovery; a merge keeps the earliest proven instant and, when the instants are equal, the survivor's provenance; retiring or redirecting an external id does not delete the fact; redirecting the Film id carries the fact to the survivor; a historical transfer is written only from a proven attribution, and an unknown stays unknown.

No current table stores that fact on `film.id`. `discovery_admission` is a catalog row keyed by `tmdb_<n>`, `film_lid_admission.admitted_at` is an admission clock, and `catalog_enrichment_member.admitted_at` is an enrichment clock. The prediction planner still orders labelled stand-ins. The physical shape was not pre-approved. The smallest relational fact that can be indexed and reused is a nullable attribute of the existing Film row.

## Decision

The Film row owns the fact. Five nullable columns, and one expression index, are the whole physical shape. There is no new table, no stored zero, and no second document.

| Column | Meaning |
| --- | --- |
| `discovered_at_ms` | The proven instant, as integer milliseconds. `NULL` is unknown. A stored value is greater than zero. |
| `discovery_source` | `discovery` for a live verified proof, `historical` for a proven attribution. `NULL` with a null instant. |
| `discovery_generation` | The discovery-authority generation of a live proof. `NULL` for historical and unknown. |
| `discovery_programme_run_id` | The programme run of a live proof. `NULL` for historical and unknown. |
| `discovery_proof_digest` | The SHA-256 of the verified proof, 64 lowercase hex characters. |

The order key counts only a coherent tuple. A discovery tuple has a positive instant, source `discovery`, a generation, a programme and a digest. A historical tuple has a positive instant, source `historical`, a digest, and null generation and programme. Anything else, including a bare timestamp or a digest beside a missing field, sorts as zero and is reported `unknown`. The predicate is `COALESCE` of that comparison, so an incomplete field is 0 rather than SQL NULL. The index, the read, the merge and both writers use that same total predicate. The index `film_discovery_order` is that expression descending, then `film.id`. Unknown is not stored as zero.

The read is two seeks, each bounded by the page. The first page scans the index in order. A continuation inside one instant seeks that instant and `id` greater than the cursor, ordered by `id` alone. A continuation into an older instant seeks the expression strictly below the cursor, ordered by the expression and then `id`. The disjunction of those two predicates is not the read: it scans the equal group. Ordering the equal group by the expression adds a sort. The page size is at most 100.

The accepted tie-break is SQLite BINARY order of `film.id`, including the unknown class. The enrichment queue and the current prediction stand-in compare ids with `localeCompare('en')`. Those two orders differ for mixed-case ids. BINARY is the order the index seeks, and this decision adds no second sort key. Predictions adopts the same comparator in its provider, cursor and P5 parity scope. This delivery does not switch that runtime.

A live write stores the fact when no coherent tuple is stored and the Film is not redirected. A bare timestamp is not a stored fact, so a verified proof fills it. The same statement requires the Film authority `d1` / `open` (a held or closed marker writes nothing), the discovery authority `d1` / `open` at the envelope's generation and programme, the lease row whose `lease_id` is the envelope's holder and whose `expires_at` is still ahead of the fence clock, and a discovery transfer that is not `loading`. The envelope's digest is the SHA-256 of the canonical content `{film id, tmdb id, media kind, instant, the ISO form of that instant, generation, programme, observation key}`. The statement matches that content to the current `discovery_admission` row (catalog key, canonical identity, programme, generation, observation key, payload `discoveredAt`) and to the Film's trusted, non-conflicting external id (`tmdb` for a movie, `tmdb_tv` for a tv id). A digest that is only well-formed hex is not proof. The stored instant is the envelope's instant. The fence clock is not stored. A second proof of the same Film is a replay when it is identical and a conflict when it differs; the stored fact stays.

A historical write does not consult the live discovery authority. Its attribution carries `proven: true` and an evidence key, and no other field. Its digest is the SHA-256 of `{film id, instant, evidence key}`. The stored generation and programme are null. It stores the fact when no coherent tuple is stored, and it replaces a proven fact only when the new instant is strictly earlier. An incoherent timestamp does not block that write. An equal or later proven instant is kept. The Film authority must be `d1` / `open` for this write as well.

`mergeFilms` moves the fact when the columns exist. The same coherent tuple decides the move. The retired Film's proven fact replaces the survivor's when the survivor has no proven fact, or when the retired proven instant is strictly earlier. Equal proven instants keep the survivor's provenance. A bare timestamp does not replace a proven fact and is not copied across as one. The move runs in the merge batch before the retired row is deleted. A Film row that has some of the columns and not all of them fails the merge closed. A database without the columns is unchanged: the merge adds no statement.

Redirect of an external id does not touch the columns. Redirect of `film.id` is the merge, which is the move above.

Eligibility for a prediction, readiness of model input, the admission instant and the instant a need arose are other facts. This decision does not change the prediction planner, the discovery producer, or the Letterboxd admission path.

## Consequences

- The DDL lives with the module (`FILM_DISCOVERY_ORDER_DDL` in `src/film-discovery-order.js`). It is not a numbered migration. Applying it is a separate owner-assigned migration and a separate apply. Until that apply, a read or write of the fact is `film_discovery_schema` and ordinary merges do not mention the columns. A missing binding or a batch that does not return its rows is `film_discovery_unavailable`.
- No Discovery commit calls the writer. Wiring that call, and any historical backfill, are separate operations. A backfill may write only a row whose attribution is proven; it may not fill an unknown from an admission time.
- The prediction planner keeps its stand-ins. When Predictions adopts the field, it reads `discovered_at_ms` through this order and still owns composition and parity.
- A live or historical write does not bump `canonical_revision`. Discovery does not hold the Film compare-and-swap. The merge statement runs inside `mergeFilms`, which does bump. The person parity pin records the direct writer as discovery-fenced.
- Code rollback does not remove applied columns. An unapplied module has nothing to roll back in D1.

## Alternatives considered

- **A new table keyed by `film.id`.** The fact is one attribute of the Film. A second table would add a join to every ordered read and a second row for the merge to move. Rejected.
- **Storing zero for unknown.** Zero would be indistinguishable from a fabricated instant and would make absence a value. The reader derives zero; the column stays null. Rejected.
- **One keyset statement with `OR`.** The planner seeks the older range and then scans every row of the current instant, so the cost grows with that group. The zero class is that group. Rejected.
- **Reading `discovery_admission.payload_json`.** The key is the catalog id, the time is a document field, and ordering it scans and sorts. Rejected.
- **Using `film_lid_admission.admitted_at` or `catalog_enrichment_member.admitted_at`.** Those are different clocks. Rejected.
