# ADR 0332: A named shadow run may fall back to Kinopoisk viewer reviews

**Status:** Accepted  
**Original decision date:** 2026-12-30  
**Recorded at:** 2026-12-30  
**Approval source:** [owner decision recorded on PR 2611](https://github.com/vladimino/iptv-watchlist/pull/2611#issuecomment-8231879890)  
**Related work:** [AIR-1282](https://trello.com/c/dof8QdSQ), [PR 2611](https://github.com/vladimino/iptv-watchlist/pull/2611)  
**Supersedes:** None (adds a source beside [ADR 0329](0329-a-shadow-arm-may-read-author-publications.md), for one research arm only)  
**Superseded by:** None

## Context

The review search of experiment E3a finds no review for some Films. `kinopoiskapiunofficial.tech` is an unofficial third-party API that returns Kinopoisk viewer reviews, with a limit of 500 requests a day. Kinopoisk's terms reportedly ban automated collection, so this is a grey area; the terms were not verified here.

## Decision

Only research arm `E` of a named `shadow` run may call this API, and only as a fallback:

- it first runs the review search of arm `B`; Kinopoisk is asked only when no observed aspect came from that search;
- the Kinopoisk film id comes from Wikidata (property P2603), else from one API search by IMDb id; then one request for the first page of reviews: at most two API requests a Film;
- the Worker secret `KINOPOISK_API_KEY` authorises it; without the secret, on 402, 429 or any other error the arm keeps the search result and records why;
- at most 10 reviews, 1500 characters each, 12000 together; sentences with a viewer's own score, and those the public-opinion filter removes, leave; authors, review type and votes are never read into the run;
- review text is untrusted data of one extraction call. It is not written to D1 or R2 and the result holds only its length and SHA-256. The Workflow instance output keeps the facts and observations derived from it (which may carry fragments), the film id, the review count and the outcome.

`on` runs, ordinary `shadow` runs and arms `A`–`D` call nothing of Kinopoisk. Not decided: any use outside this experiment.

**Selected option:** Kinopoisk viewer reviews as a fallback of experimental research arm `E` only; use in the normal computation would be a separate decision.

## Alternatives considered

- **Search only (arm `B`).** No new integration; Films without a review in the search stay without one.
- **Kinopoisk for every Film.** Spends the daily request limit where the search already found reviews.

## Consequences

- A new outbound integration with an unofficial provider, with no availability or legality guarantee. The owner accepted this terms risk for the experiment; that is not an acceptance of use in the normal computation.
- Viewer reviews are amateur text; the filters are pattern lists and may let scores or verdicts through.

## Recovery and migration boundary

Reverting the code removes the path; removing the secret disables it. No stored data depends on it. A run still needs the owner's approval of its price, and adding the secret is an owner operation. This ADR authorises no operation.

## Evidence

- **Original decision:** [owner decision recorded on PR 2611](https://github.com/vladimino/iptv-watchlist/pull/2611#issuecomment-8231879890)
- **Implementation:** [PR 2611](https://github.com/vladimino/iptv-watchlist/pull/2611)
- **Dated verification:** not recorded; offline tests only
- **Uncertainty:** the provider's terms, and whether the reviews improve predictions

## Follow-ups

None yet.
