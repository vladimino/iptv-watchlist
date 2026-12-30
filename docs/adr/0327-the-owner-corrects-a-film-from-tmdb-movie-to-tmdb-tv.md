# ADR 0327: The owner corrects a Film from a TMDB movie id to the TMDB TV id of the same work

**Status:** Accepted  
**Original decision date:** 2026-12-30  
**Recorded at:** 2026-12-30  
**Approval source:** [Product Owner decision recorded on the PR](https://github.com/vladimino/iptv-watchlist/pull/2579#issuecomment-8221229841) (selected: correct only when the old movie entry answers `404`; the owner's confirmation suffices for a TMDB-only Film, mismatches warn)  
**Related work:** [AIR-620](https://trello.com/c/Zq9KsXPr); [AIR-1300](https://trello.com/c/YOprq4GW) ([PR 2580](https://github.com/vladimino/iptv-watchlist/pull/2580)); [ADR 0057](0057-tmdb-tv-identity-and-retired-movie-ids.md), [ADR 0215](0215-identity-evidence-full-model.md), [ADR 0262](0262-letterboxd-first-admission-may-verify-a-tmdb-tv-id.md), [ADR 0277](0277-a-letterboxd-movie-page-without-a-year-admits-on-one-tmdb-movie-and-an-agreeing-title.md), [ADR 0300](0300-owner-checks-one-film-against-letterboxd-and-moves-its-marks.md), [ADR 0305](0305-a-dead-tmdb-movie-id-moves-to-its-imdb-proven-successor.md), [ADR 0311](0311-a-film-removed-from-the-catalogue-is-hidden-not-deleted.md)  
**Supersedes:** None. It amends only the clauses listed under "Relations and amendments".  
**Superseded by:** None

## Context

A Film can hold a trusted TMDB movie id for a work that TMDB keeps as a TV entry. New Letterboxd-first admissions already take the TV id (ADR 0262, ADR 0277 amendment 2), but no live writer corrects a Film admitted earlier: ADR 0057 was applied to four Films offline, the ADR 0305 replacement is movie to movie, and the ADR 0215 retirement writers are parked. On 30 December 2026 stored signals showed no uncorrected case, which is a lower bound ([evidence](../evidence/film-person/air-620-movie-tv-type-cohort-2026-12-30.md)).

The owner asked for this record only. **Implementation waits for a real case.**

## Decision

The authenticated owner may correct one Film from `tmdb:<M>` to `tmdb_tv:<T>` of the **same work**, by preview and confirmation. No automatic path, batch or MCP action does it: a `404`, a name, an equal number or a page disagreement starts nothing. Another work, or a wrong Letterboxd code, is ADR 0300's case.

### 1. Refusals

The Film must be live and hold exactly one `tmdb`/`tmdb_tv` claim, a trusted non-conflicting `tmdb:<M>`, with `canonical_identity` empty or `tmdb:<M>`. Each refusal is typed and writes nothing:

| Refusal | Condition |
| --- | --- |
| Film state | removed (ADR 0311), redirected, or with a live owner retirement decision |
| Claims | another TMDB claim or `canonical_identity`; a Letterboxd claim that is untrusted, conflicting or more than one |
| TV id taken | another Film has any claim of `tmdb_tv:<T>`, or is or redirects from `film:tmdb_tv:<T>`. **No merge** |
| Movie not dead | TMDB does not answer `404` for movie `<M>`; an outage or a limit is "try later" |
| TV entry | TMDB has no TV entry `<T>` or cannot be read |
| Letterboxd proof | the Film has a code and its page's own TMDB button does not name exactly `tv/<T>`, or the page cannot be read |
| In progress | a `film_rated_admission` row of the Film names another movie id, or an import chunk without a receipt holds `<M>` |
| Stale | the Film revision or `<M>` differs from the preview |

`tmdb` and `tmdb_tv` numbers are never compared.

### 2. Proof, preview and confirmation

- **Film with a Letterboxd code:** its own page's typed TMDB button (the ADR 0262 / 0277 reading, through the shared cooldown) and the owner's confirmation.
- **TMDB-only Film:** no code is required or invented. The proof is the owner's confirmation; title, year and director comparisons only warn. The choice replaces an earlier owner-confirmed identity.

The preview writes nothing and states the typed ids, evidence and observation times, comparisons, result, refusals and Film revision. Confirmation repeats every check and source read. If the Film already holds exactly the result, it answers "already applied" without writing or reading a source.

### 3. One fenced batch

The one Film writer, in one batch:

- removes the claim `tmdb:<M>` and adds trusted `tmdb_tv:<T>`, with provenance naming this operation, the replaced typed id and the proof;
- keeps `<M>` as an **untrusted** `tmdb_dead` row with `replacedBy` = `tmdb_tv:<T>`;
- sets `canonical_identity`, when set, to `tmdb_tv:<T>`;
- gives the identity dimension the ADR 0057 TV shape (version `tmdb_tv:<T>`, `tmdbTvId`, `retiredTmdbId`). A TV number is never stored under a movie key, and no `tmdbId` naming `<M>` stays as current;
- deletes the Film's `film_tmdb_detail` row of movie `<M>`, so no queued request for it survives (the schema triggers act on claim insert and update, not on deletion);
- while their writers are `pending` or `on`, writes the two evidence rows of section 6.

The revision and the Film, claim, availability and in-progress conditions of section 1 are asserted again inside the batch. A failed assertion or evidence statement rolls back everything.

The movie replacement batch of ADR 0305 is the model, not the code path: it writes movie claims and a movie `tmdbId` only.

```mermaid
flowchart TD
    A["Owner names the TV entry"] --> B{"Preview checks"}
    B -->|refused| N["Nothing written"]
    B -->|passed| C["Owner confirms ids, evidence and revision"]
    C --> D{"All checks again"}
    D -->|refused, stale or already applied| N
    D -->|passed| E["One fenced D1 batch"]
    E -->|any assertion fails| N
    E --> F["Same film.id: trusted tmdb_tv, untrusted tmdb_dead"]
```

### 4. What stays, and how the old id is read

`film.id` does not change; nothing is created, merged or redirected. Personal facts, viewings, Watchlist membership, «Особо жду», events and links by `film.id` are not rewritten. No metadata, credit, country, character, localization or release fact is deleted: they describe the same work. Owner values are untouched.

- **For identity reads and addresses a bare `tmdb_<M>` names no Film**, as a bare retired movie id does under AIR-1300. The Film's own address, its `film.id`, is unchanged even when spelled `film:tmdb:<M>`. The ADR 0305 decision 9 guards are unchanged.
- **`tmdb_dead` is history, not a claim.** Identity readers do not read it as a claim, so it causes no conflict and needs no retirement record. `<M>` is never claimed or admitted again.
- **It still belongs to this Film.** A reference stating `<M>` beside the Film's Letterboxd code agrees with the Film. Readers keyed by storage id (predictions on the storage-keyed route, the legacy rating log, Watchlist listing evidence) must keep finding the `tmdb_<M>` / `tmdb:<M>` rows. They derive those keys from current claims, so without this requirement they would lose them. On the `film_id` route predictions are read by `film.id` and are unaffected.
- **The older shape stays.** The four ADR 0057 Films keep an untrusted `tmdb` row and are not rewritten. The reader rule of AIR-1300 (PR 2580) applies to them: an untrusted or conflicting `tmdb` claim is history **only when an active retirement record names its value**; otherwise identity fails closed.
- **Pages.** Readers that use the typed page observation (archive import, rated archive, Watchlist, Diary bridge, owner check) read a page with attribute `<M>` and button `tv/<T>` as the TV Film. The export identity resolver and the older Diary page check read the attribute `<M>`; they are refused as a retired id and write nothing.

### 5. The rated admission record

`film_rated_admission` is movie-only by schema (`receipt_film_key = 'tmdb_<tmdb>'`), so the row stays **unchanged**. **Reader rule:** its `tmdb` is the id under which the Film was admitted, never a current claim.

Readers such as these:

| Reader | What it may still do |
| --- | --- |
| `letterboxd-admission-d1.js` | compare a movie admission with the recorded one, settle an older movie attempt, list admitted movie ids |
| `domain/identity-work-archive-evidence.js` | report the admission; never offer `<M>` as the Film's current movie |
| `personal-control.js` | seal and apply import chunks; open ones are refused before the correction |
| `identity-evidence-family-a.js` | read the historical admission |

A later archive import of a corrected Film finds it by its Letterboxd claim, writes to the same `film.id` and leaves the row as it is.

### 6. Evidence rows (amends ADR 0215)

The batch records decision and application together: `same_work(tmdb_movie:<M>, tmdb_tv:<T>)` under writer `tmdb_retirement_decision` and `film_has_id(film, tmdb_tv:<T>)` under `tmdb_retirement_application`, route `owner_action`, root the request id, time the confirmation. Keeping them needs all of the following:

- "E2d is parked" (decision 5, Table 6) is lifted for this operation only; the source is this correction, not a `tmdb_retirement_decision` row, and no restore row is delivered;
- decision 6 orders retirement rows by the decision `seq`; these rows have none, so they are unordered. Nothing in this version withdraws or contradicts them;
- Table 5 c5 reconstructs TV claims from decisions; a claim of this operation is outside that cohort and must not be reported as unattributable, which needs a change in `src/identity-evidence-claim-history.js`;
- the writer module plans rows for Discovery writers only; a canonical-path planner for the two retirement writers is new work;
- writer activation is a separate ADR 0215 operation (the ADR 0227 witness does not cover these writers). While a writer is `off` it gets no row.

### Not decided here

Enrichment, predictions and programme behaviour of a corrected TV Film belong to the separate Enrichment stream.

## Decided by the owner

1. **A Film is corrected only when the old movie entry is gone (`404`).** TMDB can hold a movie and a TV entry of one work; then this operation refuses. Live movie entries are not corrected in this version.
2. **The owner's confirmation suffices for a TMDB-only Film.** Title, year and director mismatches warn and do not refuse.
3. **A Film whose TV id another Film already holds cannot be corrected.** A merge would move personal facts and is not designed here.

## Alternatives considered

- **Also correct a live movie entry.** Not chosen: it needs a new retired-id scheme and every retired-id reader.
- **Require a title or person match for a TMDB-only Film.** Not chosen: it would block Films whose only stored title is localized.
- **Keep `<M>` as an untrusted `tmdb` row with a retirement decision** (ADR 0057). Rejected: the decision requires a Letterboxd code, which a TMDB-only Film lacks.
- **Refuse a Film with a rated admission record**, or delete the record. Rejected: most Letterboxd Films have one, and deletion loses provenance.
- **Keep the old `tmdb_<M>` address opening the Film.** Rejected: the Film page identity read does not use `tmdb_dead`, and a bare retired id names no Film.

## Relations and amendments

| Record | Effect |
| --- | --- |
| ADR 0057 | Amends decision 3 and its D1 form in decision 4 for this writer: no Letterboxd code is required, `<M>` is kept as `tmdb_dead`, and no retirement object or decision row is written |
| ADR 0215 | Amends as listed in section 6 |
| ADR 0262 | Amends decision 4 only where it names the ADR 0057 path as the one way to retire a trusted movie id |
| ADR 0305 | Amends the owner-choice amendment (items 1 and 3: no TV, stopped Films only) for this operation and applies decision 9 to a TV successor. The lookup by dead id of decision 6 is not extended to it |
| ADR 0277, 0300, 0311 | Not amended |

## Consequences

- A bare `tmdb_<M>`, as an address or an identity read, stops naming the Film.
- A personal observation not yet attributed and stated only under `<M>` can no longer be attributed by that id.
- Until the Enrichment stream defines it, a corrected Film may not be refreshed from TMDB.
- **There is no undo action.** A wrong correction is reversed by hand under a separate owner approval.

## Recovery and migration boundary

A refusal, source failure or concurrent change leaves nothing written; a lost answer is repeated and reads "already applied". Code rollback does not revert data. Evidence rows are never deleted. No migration. This record authorizes no production write, writer activation, backfill or restore.

## Evidence

- **Original decision:** [Product Owner decision of 30 December 2026](https://github.com/vladimino/iptv-watchlist/pull/2579#issuecomment-8221229841). The earlier direction (record only; Enrichment behaviour out of scope) is on [AIR-620](https://trello.com/c/Zq9KsXPr).
- **Implementation:** none. The delivery plan and its tests are on [AIR-620](https://trello.com/c/Zq9KsXPr).
- **Dated verification:** [cohort of 30 December 2026](../evidence/film-person/air-620-movie-tv-type-cohort-2026-12-30.md).
- **Uncertainty:** the TV link of an admitted Film's page is not stored, so uncorrected cases can exist unseen.

## Follow-ups

- [AIR-620](https://trello.com/c/Zq9KsXPr).
