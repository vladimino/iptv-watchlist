# ADR 0327: The owner corrects a Film from a TMDB movie id to the TMDB TV id of the same work

**Status:** Proposed  
**Original decision date:** not decided  
**Recorded at:** 2026-12-30  
**Approval source:** not documented  
**Related work:** [AIR-620](https://trello.com/c/Zq9KsXPr); [ADR 0057](0057-tmdb-tv-identity-and-retired-movie-ids.md), [ADR 0215](0215-identity-evidence-full-model.md), [ADR 0262](0262-letterboxd-first-admission-may-verify-a-tmdb-tv-id.md), [ADR 0277](0277-a-letterboxd-movie-page-without-a-year-admits-on-one-tmdb-movie-and-an-agreeing-title.md), [ADR 0300](0300-owner-checks-one-film-against-letterboxd-and-moves-its-marks.md), [ADR 0305](0305-a-dead-tmdb-movie-id-moves-to-its-imdb-proven-successor.md), [ADR 0311](0311-a-film-removed-from-the-catalogue-is-hidden-not-deleted.md)  
**Supersedes:** None. If accepted, it amends only the clauses listed under "Relations and amendments".  
**Superseded by:** None

## Context

A Film can hold a trusted TMDB movie id for a work that TMDB keeps as a TV entry. New Letterboxd-first admissions already take the TV id (ADR 0262, ADR 0277 amendment 2). No live writer corrects a Film admitted earlier: ADR 0057 was applied to four Films by offline tooling, the ADR 0305 replacement is movie to movie only, and the ADR 0215 retirement writers are parked. On 30 December 2026 the stored signals showed no uncorrected case ([evidence](../evidence/film-person/air-620-movie-tv-type-cohort-2026-12-30.md)); this is a lower bound.

The owner asked for this record only. **Implementation waits for a real case**, also after acceptance.

## Decision

One owner-only Admin operation, at the point where another TMDB id is already chosen (ADR 0305), corrects one Film from `tmdb:<M>` to `tmdb_tv:<T>` of the **same work**. A different work, or a wrong Letterboxd code, is not this operation (ADR 0300). No automatic path, batch or MCP action calls it: a `404`, a name, an equal number or a page disagreement starts nothing.

### 1. Scope and refusals

The Film must be live and hold exactly one `tmdb`/`tmdb_tv` claim, a trusted non-conflicting `tmdb:<M>`, with `canonical_identity` empty or `tmdb:<M>`. Each refusal is typed and writes nothing:

| Refusal | Condition |
| --- | --- |
| Film state | removed (ADR 0311; restore first), redirected, or with a live owner retirement decision |
| Claims | any other TMDB claim or `canonical_identity`; a Letterboxd claim that is untrusted, conflicting or more than one |
| TV id taken | any claim of `tmdb_tv:<T>` in any trust state, or a Film or redirect spelled `film:tmdb_tv:<T>`, other than this Film. **No merge** |
| Movie not dead | TMDB does not answer `404` for movie `<M>`; an outage or a limit is "try later", never a `404` |
| TV entry | TMDB has no TV entry `<T>` or cannot be read |
| Letterboxd proof | the Film has a Letterboxd code and its page's own TMDB button does not name exactly `tv/<T>`, or the page cannot be read |
| Rated admission | a `film_rated_admission` row of the Film names another movie id |
| Import | a Letterboxd import chunk without a receipt holds `<M>` |
| Stale | the Film revision or `<M>` differs from the preview |

`tmdb` and `tmdb_tv` numbers are never compared.

### 2. Proof of the same work

- **Film with a Letterboxd code:** the typed TMDB button of its own page, read for this operation through the shared cooldown (the ADR 0262 / 0277 page reading), and the owner's confirmation.
- **TMDB-only Film:** no Letterboxd code is required or invented. The proof is the owner's confirmation of the preview. Title, year and director comparisons with the stored Film only warn, as in the ADR 0305 owner choice.

The owner's choice replaces an earlier owner-confirmed identity.

### 3. Preview, then confirm

The preview writes nothing to the catalogue and states the typed ids (`tmdb:<M>` to `tmdb_tv:<T>`), the evidence with its observation times, the comparisons, the result, the refusals and the Film revision. The confirmation repeats every check, including both TMDB reads and the page read. A confirmation whose result the Film already holds exactly (trusted `tmdb_tv:<T>`, `tmdb_dead:<M>`) answers "already applied" without writing or asking a source.

### 4. One fenced batch

Through the one Film writer, in the form of the ADR 0305 replacement:

- the `tmdb:<M>` claim is removed;
- `tmdb_tv:<T>` is added trusted, with provenance naming this operation, the replaced typed id and the proof;
- `<M>` is kept as an **untrusted** `tmdb_dead` row with `replacedBy` = `tmdb_tv:<T>` and the same proof;
- `canonical_identity`, when set, and the identity dimension name `tmdb_tv:<T>`;
- while their writers are `pending` or `on`, two ADR 0215 evidence rows: `same_work(tmdb_movie:<M>, tmdb_tv:<T>)` (`tmdb_retirement_decision`) and `film_has_id(film, tmdb_tv:<T>)` (`tmdb_retirement_application`), route `owner_action`, root the request id. No `tmdb_retirement_decision` row is written, so these carry no source order.

The revision and the Film, claim, id-availability, rated-admission and import conditions of section 1 are asserted again inside the batch. A failed assertion or evidence statement rolls back everything. Writer activation is a separate ADR 0215 operation; while a writer is `off` the correction writes no row of it.

```mermaid
flowchart TD
    A["Owner names the TV entry"] --> B{"Preview checks"}
    B -->|refused| N["Nothing written"]
    B -->|passed| C["Owner confirms ids, evidence and revision"]
    C --> D{"All checks again"}
    D -->|refused or stale| N
    D -->|already applied| N
    D -->|passed| E["One fenced D1 batch"]
    E -->|any assertion fails| N
    E --> F["Same film.id: trusted tmdb_tv, untrusted tmdb_dead, evidence"]
```

### 5. What does not change

- **`film.id`.** No Film is created, merged or redirected.
- **Personal facts and history.** Ratings, watched facts, Diary viewings, Watchlist membership, «Особо жду», events and links to the Film are neither moved nor rewritten. Rows stored under the `tmdb_<M>` spelling keep it.
- **`film_rated_admission`.** The row is movie-only by schema (`receipt_film_key = 'tmdb_<tmdb>'`) and cannot hold a TV id. It stays **unchanged**, as the record of how the Film was admitted. It is not a current TMDB claim, and no reader may treat it as one.
- **Stored facts.** The batch deletes and rewrites no metadata, credits, countries, characters, localization or release facts: they describe the same work and stay as last-known values with their provenance. Owner values are untouched. No pending request for movie `<M>` survives the correction.

### 6. The old movie id

The old `tmdb_<M>` address opens the Film. The id is never claimed again: every admission path and the producer treat the `tmdb_dead` row as ADR 0305 decision 9 states. No movie read or route serves `<T>` as a movie id. A Letterboxd page whose attributes still carry `<M>` and whose button names `tv/<T>` reads as the TV Film.

### 7. Stored shape

New corrections write only the `tmdb_tv` + `tmdb_dead` shape. The four ADR 0057 Films keep theirs (an untrusted `tmdb` row with `status: retired`) and are not rewritten; identity readers must accept both.

### Not decided here

Enrichment, predictions and programme behaviour of a corrected TV Film, including what re-reads or supersedes the movie-sourced facts, belong to the separate Enrichment stream. This record only guarantees the identity state they start from.

## Alternatives considered

- **Also correct while the movie entry still answers**, keeping `<M>` under a new non-identity retired scheme. TMDB can hold a movie entry and a TV entry of one work. Not chosen for this version: `tmdb_dead` means "TMDB removed it", a second scheme needs every retired-id reader, and no such case is known. It needs a later record.
- **Keep `<M>` as an untrusted `tmdb` row** (ADR 0057). Rejected: identity readers refuse a Film with any untrusted `tmdb` claim.
- **Write through `tmdb_retirement_decision`.** Rejected: it requires a Letterboxd code, which a TMDB-only Film has not.
- **Refuse a Film with a rated admission record.** Rejected: most Letterboxd Films have one. **Delete the row:** loses the admission provenance.
- **Merge into the Film that already holds `<T>`.** Rejected: a merge moves personal facts and restores retired ids as trusted (ADR 0305).
- **Require a title or person match for a TMDB-only Film.** Not chosen: stored titles can be localized only, and the owner is the proof.

## Relations and amendments

| Record | Effect if accepted |
| --- | --- |
| ADR 0057 | Amends decision 3 and its D1 form in decision 4, for this writer: no Letterboxd code is required, the movie id is kept as `tmdb_dead`, and neither `identity/tmdb-retirements.json` nor a decision row is written. The separate namespaces stand |
| ADR 0215 | Amends "E2d is parked" (decision 5 and Table 6) and the two E2d writer rows: this batch records decision and application together. Restore rows are not delivered |
| ADR 0262 | Amends decision 4 only where it names the ADR 0057 path as the one way to retire a trusted movie id |
| ADR 0305 | Amends the owner-choice amendment (items 1 and 3: TV not accepted, stopped Films only) for this operation, and extends decisions 6 and 9 to a Film whose successor is a TV id. The automatic path and `imdb_is_tv` stay |
| ADR 0277 | Not amended; amendment 2 is the page reading used as proof |
| ADR 0300 | Not amended: another work or a wrong code stays there |
| ADR 0311 | Not amended: a removed Film is refused and not restored |

## Consequences

- One Film can be corrected without losing anything personal, and the old address keeps working.
- A work whose movie entry is still alive cannot be corrected.
- The rated admission row keeps naming `<M>`.
- Until the Enrichment stream defines it, a corrected Film may not be refreshed from TMDB.
- There is no undo action.

## Recovery and migration boundary

| Case | Result |
| --- | --- |
| Refusal or source failure before the batch | Nothing written; repeat later |
| Concurrent change, or an assertion or evidence statement fails | The whole batch is rolled back; preview again |
| Lost answer after commit | The repeat answers "already applied" |
| Wrong correction | No undo action. The `tmdb_dead` row and provenance allow a reversal by hand under a separate owner approval; evidence rows are never deleted |
| Code rollback | Does not revert data. A version without the section 6 reader stops opening the old address |

No migration. This record authorizes no production write, evidence writer activation, backfill or restore.

## Delivery plan

Starts only for a real case. The slices are ordered; no new cards are planned in advance.

| Slice | Content | Tests | Gate |
| --- | --- | --- | --- |
| 1. Readers | The old movie id opens a TV Film; identity proofs, Film page, search and name link on the new shape and the ADR 0057 shape; the kept rated row is nowhere read as a current claim | Both shapes; movie and TV number collision; removed Film | Review, CI |
| 2. Preview | Checks and typed refusals, no write | Every row of section 1; Letterboxd and TMDB-only proof; no write on any answer | Review, CI |
| 3. Writer | Fenced batch and evidence statements, no caller | Same `film.id`, personal rows byte-identical; stale and concurrent; repeat; failure at each statement; writers `off` and `on`; admission of `<M>` refused | Review, CI |
| 4. Admin | Owner route and control; current references, diagram and runbook | Owner-only and same-origin; preview then confirm | Review, CI, rendered QA, owner check of the screen |
| 5. Use | The owner confirms the real case; optional writer activation | Readback of claims and the old address | Separate owner GO for each write |

## Evidence

- **Original decision:** not made. Owner direction of 30 December 2026 (record only; Enrichment behaviour out of scope) is on [AIR-620](https://trello.com/c/Zq9KsXPr); it is not acceptance.
- **Implementation:** none.
- **Dated verification:** [cohort of 30 December 2026](../evidence/film-person/air-620-movie-tv-type-cohort-2026-12-30.md).
- **Uncertainty:** the TV link of an admitted Film's Letterboxd page is not stored, so uncorrected cases can exist unseen.

## Follow-ups

- [AIR-620](https://trello.com/c/Zq9KsXPr).
