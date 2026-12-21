# Person identity projection

> **Accepted design, not delivered:** [ADR 0236](../../adr/0236-canonical-person-lifecycle-and-person-enrichment.md) (Accepted 2026-12-03) decides to replace this derived-only contract with a stored Canonical Person. The runtime this page describes is unchanged until its cards are delivered and the production operations are separately approved and run. Card S2 ([AIR-753](https://trello.com/c/Bup7QFXQ)) extended the resolver this projection calls with an optional stored-evidence mode; this projection does not pass it and is unchanged ([contract](canonical-person.md#stored-evidence-mode-and-the-reversible-membership-writers-card-s2-dormant)). Card S7 ([AIR-758](https://trello.com/c/1eBLNbvZ)) added the [Canonical Person read model](canonical-person.md#the-canonical-person-read-model-card-s7). While `canonical_person_authority.mode` is `legacy`, this derived projection stays the identity route contract and the route reads no shadow row. While the mode is `canonical`, the same GET maps the S7 holder, members, name, keys and filmography into this identity body.

**Role:** consumer reference for one human across the watchlist and the catalog. Decision: [ADR 0059](../../adr/0059-person-identity-projection.md) (Accepted). The one route that calls it is [ADR 0062](../../adr/0062-d1-person-identity-read.md) (Accepted). The Finds actor and director filter reads that route ([ADR 0065](../../adr/0065-finds-person-filter-d1-read.md), Proposed). Implemented by `src/domain/person-identity-projection.js`, over the grouping in [the canonical Person contract](canonical-person.md). Verified against the source on **2026-10-31**.

The projection is a read model. It does not query and does not write. The caller passes records it already loaded. The watchlist grid still matches the role-specific id on the stored credit. `GET /api/d1/persons/<role>/<key>/identity` loads one bounded D1 neighborhood and calls this module ([D1 catalog](../api/d1-catalog.md#person-identity)). Finds calls that GET for a selected actor or director and keeps a catalog film only from an unbounded trusted coCredit for that role, bound by the typed `tmdb` movie id. A name is still not a selector. The page does not apply an owner decision: the route reports `owner_decisions_not_stored` and `role_links_not_stored`.

## Call

`projectPersonIdentity({persons, credits, films, decisions})` takes the same input as `canonicalPersons`. A film may also carry `surface: 'watchlist'` or `'catalog'`. A film id given more than once is coCredit evidence only when every copy agrees on surface, verification and trusted identity. A contradictory copy is an issue `conflicting_surface` or `conflicting_film`, is passed to the grouping as unverified, and matches neither surface when the surfaces disagree. The credit stays on each record.

`resolvePersonReference(projection, selector)` and `filmsForPerson(projection, {selector, role, surface})` are the filter. `personSurfaces(projection, selector, role)` is both surfaces of one selector. `role` is `actor` or `director`.

A selector is one of:

| Key | Matches |
| --- | --- |
| `humanId` | The human id, or a `formerIds` entry |
| `recordId` | A role record, such as `person:actor/<slug>` or `person:tmdb_actor/<id>` |
| `scheme` + `value` | `letterboxd_person` or `tmdb_person` |

A name is not a selector. A selector that names nothing is `unknown` and matches no films. Two keys that name different humans are `conflicting` and match no films.

## Reference

Each human is one reference:

| Field | Meaning |
| --- | --- |
| `humanId`, `formerIds` | The grouping's id, and the ids the other keys would have had alone. A former id still resolves |
| `state` | `trusted`, `unresolved`, `ambiguous` or `conflicting` |
| `crossSource` | `verified` only when the members include both a Letterboxd record and a TMDB record joined by coCredit or an owner `same`. An owner `same` of two keys of one source is `none`. `refused` when a join was refused; `ambiguous` when coCredit was not unique; otherwise `none` |
| `memberIds`, `roles` | The records that are this human, and their roles. A review is not a member |
| `externalIds` | `letterboxd_person` and `tmdb_person`, each with `trusted`, `conflicting` and `provenance.source: person_record_id` |
| `links` | Why the members are one human: `same_key`, `owner` or `co_credit` |
| `reviews` | Candidates that mention this human and did not join it |
| `credits` | `{filmId, role, surface}` of the members |
| `preferred`, `aliases`, `nameConflicts` | The grouping's names, unchanged |
| `reversal` | `destructive: false`, `stored: false`, and `splits`: owner `different` decisions of exactly two record ids, one from each joined source group. Passing `splits` back in as `decisions` separates those groups on the next projection. A source key has no split |

`state` is `trusted` when the human has a link. It is `conflicting` when, with no link, a review is `conflicting_keys` or `owner_different`. It is `ambiguous` when, with no link, a review is `ambiguous_co_credit`, `name_only` or `same_name`. Otherwise it is `unresolved`.

A trusted human may still list a review. The other human in that review is not a member, and a filter does not return that human's films.

## Filter

`filmsForPerson` returns the member credits of the requested role. With `surface`, only that surface. `personSurfaces` reports `same: true` only when both surfaces resolve one non-null human id. An unknown selector has `same: false`.

These do not add the other source:

- the same name on a remake and its original, with no shared verified Film;
- two records of one source and one name on one Film and role;
- one record with coCredit evidence toward two records;
- an owner `different`;
- a Film with two trusted ids, which is not a verified Film;
- a TMDB TV id that is not carried by a credit of both records under the same role and accepted name;
- a film id whose copies disagree on surface, verification or trusted identity.

A verified Film may be a TMDB movie or a TMDB TV entry. The TV id is the Film's identity, not a person id.

## Shadow parity harness (S8)

This derived grouping is the **legacy side** of the dormant offline parity harness ([canonical Person reference](canonical-person.md#offline-shadowparity-harness-card-s8-air-759-dormant), card S8 [AIR-759](https://trello.com/c/9KHB6NgO)): the harness runs `canonicalPersons` without stored evidence over the same snapshot as the shadow membership and the S7 reader, and classifies every grouping difference as expected dedup (the evidence model joins or separates exactly so) or a regression. The projection itself is unchanged and stays the consumer contract until O3; nothing here reads the new model.

## Rollback

The module stores nothing. Revert restores the previous behavior. There is no flag, binding, row or schedule to undo. An owner `different` undoes a coCredit or owner join on the next projection; the records stay as they are.
