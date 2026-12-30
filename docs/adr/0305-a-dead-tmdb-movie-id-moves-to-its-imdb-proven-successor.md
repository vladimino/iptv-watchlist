# ADR 0305: A dead TMDB movie id moves to its successor when one IMDb id proves it

**Status:** Accepted  
**Amended by ADR 0327:** [ADR 0327](0327-the-owner-corrects-a-film-from-tmdb-movie-to-tmdb-tv.md) (Accepted 2026-12-30; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2579#issuecomment-8221229841)): the owner may correct one Film to a TV id, stopped or not; decision 9 applies to that successor, and the dead-id lookup of decision 6 is not extended to it. The original text stays; not implemented.  
**Amended by ADR 0275:** [amendment of 2026-12-30](0275-letterboxd-diary-is-read-from-the-public-profile-rss-feed.md#amendment-2026-12-30-a-replaced-movie-id-names-the-successor-film) (Accepted 2026-12-30; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2622#issuecomment-8234236206)): the Diary feed follows a replaced movie id to record the owner's viewing and facts on the successor Film. It writes no claim, so the rule that a later page read of the old id writes no identity stands. The original text stays.  
**Original decision date:** 2026-12-25  
**Recorded at:** 2026-12-25  
**Approval source:** [Product Owner decision record](https://github.com/vladimino/iptv-watchlist/pull/2319#issuecomment-8078216484) (option: accept, including the IMDb redirect request)  
**Related work:** [ADR 0256](0256-verified-eligible-tmdb-movie-is-sufficient-and-the-reverse-lookup-is-retired.md), [ADR 0057](0057-tmdb-tv-identity-and-retired-movie-ids.md), [ADR 0009](0009-canonical-film-person-identity.md), [ADR 0211](0211-catalog-enrichment-producer.md), [ADR 0213](0213-film-identity-evidence-ledger.md)  
**Supersedes:** None  
**Superseded by:** None

## Context

TMDB removes duplicate movie records. A Film whose only identity is such an id answers `404` for ever: its core enrichment stays in `deferred_repair`, and nothing changes it. On 2026-12-25 production held four such Films. Two have a live duplicate of the same work, found by the IMDb id of the removed record. One has a merged IMDb id: TMDB knows nothing under it, and IMDb redirects it to the surviving title. One has an IMDb id that is now a TV show. None of the two successor ids existed as a Film. All four Films are TMDB-only.

## Decision

1. **Trigger.** The trusted TMDB movie id of a Film answers `404` and the TMDB core part is already in `deferred_repair` with `not_found` as its previous failure too. Repair reached through any other failure does not qualify on the first `404`.
2. **Evidence: the IMDb id of the removed record**, from Wikidata (`P4947` = the dead id, `P345`) and from `https://letterboxd.com/tmdb/<id>/`. The Letterboxd page counts only when it names that movie id itself, and only the link of its own IMDb button is read, never a link elsewhere on the page. A refusal or failure of either source is **no evidence**, never an absence, and is not worked around.
3. **Merged IMDb ids.** When TMDB `/find` knows nothing under that id (no movie, no TV), `https://www.imdb.com/title/<tt>/` is requested once without following redirects, and only the `tt` id of its `Location` is taken. A refusal, a non-redirect or an unreadable target is no evidence.
4. **Proof.** All observed IMDb ids are one and the same, and TMDB `/find` returns exactly one movie and no TV record for it. Anything else moves nothing.
5. **The successor must look like the Film.** Before the write the successor is read from TMDB. At least one of its titles (title, original, translated or alternative) equals a stored title of the Film, or one of its directors or cast members is a stored one (by TMDB person id or name). A stored year more than one apart from the successor's refuses the move. Nothing to compare, or no match, moves nothing. IMDb ids come from third-party records, so the id alone is not enough.
6. **Effect.** The Film keeps its `film.id`. In one fenced writer batch the dead `tmdb` claim is removed, the successor becomes the trusted `tmdb` claim with the proof in its provenance, `canonical_identity` follows when it named the dead id, and the dead id is kept as an **untrusted** row of the scheme `tmdb_dead`. Identity readers do not read that scheme. A lookup of the dead movie id opens the Film. The owner-held identity, rated admission, retirement and claim conditions of the scope item are asserted again inside the batch.
7. **Refresh.** The anchor change makes ordinary enrichment re-read the Film from the successor. Credits written under the dead id are not held for the owner: it is the same work.
8. **Scope.** The automatic path does nothing, and logs why, for a Film with a Letterboxd claim, a second or untrusted TMDB or TV claim, an owner-held identity, an owner retirement decision, a rated admission, or a different `canonical_identity`. It also does nothing when the successor id is already claimed or spelled by another Film.
9. **The dead id afterwards** belongs to the moved Film and is never claimed again. Rated, unified and owner lid-attach admission refuse it; Discovery admission treats it as already present on that Film; the producer resolves a source that still spells `tmdb_<id>` to that Film for membership only and writes none of the removed record's facts or credits.
10. **Pacing.** At most two Films per enrichment run. A Film is asked again no earlier than seven days later, or one day after an outage, a cooldown or a failed `/find`. The next attempt is stored on the Film's existing enrichment state row. No new table or migration.
11. **Observability.** Every attempt logs `catalog_enrichment_dead_tmdb` with the outcome and what each source answered, including the IMDb redirect request (`imdbPage`).

**Accepted with the decision:** IMDb's conditions of use restrict automated access. Item 3 is one request for one title, at the pacing of item 10, reads only the redirect target and works around no refusal; accepting this record accepts that request.

## Amendment of 2026-12-26: Wikidata is the only source of the IMDb id

**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2330#issuecomment-8080618054 (Product Owner, option "remove Letterboxd, the rest by hand")

In production Letterboxd answered `forbidden` to the Worker for `letterboxd.com/tmdb/<id>/`, and each refusal started the shared Letterboxd cooldown, which paused other Letterboxd requests. The Letterboxd request of decision 2 is removed, and with it the exception to ADR 0256. Everything else stands. A Film whose dead id has no IMDb id in Wikidata is not moved automatically. The text below about the Letterboxd page is historical.

## Amendment of 2026-12-26: the lookup ends when the part stops

**Status:** Accepted 2026-12-26  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2345#issuecomment-8090523017

[ADR 0219](0219-discovery-film-enrichment-and-refresh.md) (amendment of 2026-12-26) stops a part that still answers `not found` at its 20th failure. The lookup of this record runs until then, the stopping answer included, and not afterwards unless the Film is reopened.

## Amendment of 2026-12-26: the owner may choose the successor

**Status:** Accepted 2026-12-26  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2352#issuecomment-8093079381 (Product Owner, choice picker)  
**Related:** the [ADR 0219 amendment of 2026-12-26](0219-discovery-film-enrichment-and-refresh.md#amendment-of-2026-12-26-not-found-is-not-woken-and-stops-after-20-failures) (a stopped part reopens on a changed anchor or an owner's choice)

An IMDb proof does not exist for every removed record. The owner's explicit choice is a **second ground** to move the id, beside the proof of decisions 2 to 5. The automatic path is unchanged.

1. **Scope.** A Film whose TMDB core part is `needs_attention` / `not_found_stopped` and which holds exactly one `tmdb`/`tmdb_tv` claim, trusted and non-conflicting. The owner names one TMDB movie by id or address. TV entries are not accepted, and two Films are never merged. A stop is not read as the stop of an id the Film took after it: while the `anchor_changed` signal of an id change is unconsumed, the Film is not stopped.
2. **What the choice replaces.** No IMDb proof is required, and the similarity check of decision 5 only warns. A Film with a Letterboxd claim is allowed. An identity the owner confirmed earlier is replaced by the newer choice.
3. **What still refuses.** The new id is held by any claim, Film id or redirect (decision 6); it is an id a Film has left (`tmdb_dead`) or one under a live owner retirement; TMDB has no movie under it or does not answer; the Film has an owner retirement, a rated admission record, another TMDB claim or a `canonical_identity` of another record.
4. **Write.** The one fenced batch of decision 6, shared with the automatic path: `film.id` is unchanged, the old id stays only as an untrusted `tmdb_dead` row, never again a `tmdb` claim. The conditions of items 1 and 3 and the revision the owner saw are asserted inside the batch; a refusal writes nothing.
5. **The Letterboxd page may still name the old id.** A page naming an id the Film holds as `tmdb_dead` agrees with the Film: it raises no `identity_disagreement`, and the owner's one-Film check ([ADR 0300](0300-owner-checks-one-film-against-letterboxd-and-moves-its-marks.md)) answers that the Film is right. A page naming any other id disagrees as before. Nothing is looked up on Letterboxd to choose the successor.
6. **Control.** Owner only, on the Admin page; a preview precedes the confirmation. There is no undo action; the kept row and provenance allow a reversal by hand.

This replaces, for the owner's choice only, the consequence below that a Film with a Letterboxd claim is not moved and that `494058` needs an owner action outside this record. No migration.

A Letterboxd admission of the same code that reads a page still naming the old id is refused `tmdb_retired` and writes nothing: the claims of the Film stand.

## Amendment of 2026-12-26: the rated admission record moves with the owner's choice

**Status:** Accepted 2026-12-26  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2355#issuecomment-8094326104 (Product Owner, choice picker)

Every movie admission that carries a Letterboxd code writes a `film_rated_admission` row (Diary, Watchlist and ratings import), so the refusal for that row left the owner's choice closed for most Films from Letterboxd. This replaces the rated-admission refusal of item 3 above **for the owner's choice only**; the automatic path keeps it.

1. **Move.** The batch of item 4 also sets `tmdb` and `receipt_film_key` of the Film's row to the new id (the schema holds `receipt_film_key = 'tmdb_<tmdb>'`), and asserts after the write that the Film has no row under another id. `source_code`, the archive digest, title, year, `verified_at`, `receipt_key` and `request_id` are kept. No migration.
2. **What still refuses**, with nothing written: the row names an id other than the one being replaced; another Film's row holds the new id; a Letterboxd import chunk without a receipt holds the old id (its sealing batch asserts the row under that id, so the move would leave it unsealable).
3. **A later read of a page still naming the old id** (Diary, Watchlist) writes nothing: the unified admission refuses `tmdb_retired`, the older Diary coordinator holds it as `retired_tmdb_id`. No second Film is made and the old id does not return. A page naming the new id reads as the admitted pair.
4. **Consequences.** The identity evidence ledger and canonical receipts keep the old pair as history. A moved row from the historical import no longer matches its frozen `verified-films.json` entry, so a rerun of the family (a) audit or import checks ([ADR 0213](0213-film-identity-evidence-ledger.md)) would report it as a mismatch. A chunk abandoned without a receipt keeps the refusal of item 2 until it is finished.

## Amendments

- **ADR 0256:** an automatic reverse lookup is allowed for this one case: reading the Letterboxd page of a dead TMDB id **as evidence of its IMDb id**. It never adds a Letterboxd claim. The ban stands everywhere else.
- **ADR 0057:** decision 3 (owner-confirmed retirement) gains this exception for movie-to-movie successors only. Movie-to-TV stays owner-confirmed, and no `tmdb_retirement_decision` row is written by this path.
- **ADR 0211:** the producer may replace a `tmdb` claim and `canonical_identity` in this one case.
- **ADR 0009** (trusted provenance, no guessed identity) and **ADR 0213** (the ledger is not read; no readers change) are respected, not amended. The proof is kept in the claim's provenance.

## Alternatives considered

- **Owner confirms each move** (the ADR 0057 route). Rejected by the owner for clean duplicates.
- **Keep the dead id as an untrusted `tmdb` row.** Rejected: identity readers refuse a Film that holds any untrusted `tmdb` claim.
- **Merge into an existing successor Film with `mergeFilms`.** Not done. The function has no runtime caller and restores every retired id as trusted, which would trust the dead id again. No such case exists among the four.
- **Match by title and year.** Rejected: not proof.

## Consequences and limits

- A Film whose stored facts share nothing with the successor stays. On the data of 2026-12-25 this holds for `494058`: its only stored title is Russian, it has no credits or year, and TMDB's successor `1889702` has no Russian title. It needs an owner action.
- Of the four Films, on that data: `1370704` passes the check and needs Letterboxd to answer the Worker; `1382341` passes it and needs Letterboxd and the IMDb redirect; `494058` is refused; `49426` is a TV id.
- The identity-state snapshot the producer takes of a source id reads `tmdb` claims only. Other readers of a stored `tmdb_<id>` spelling (event links, predictions, showings) are not redirected.
- A Film with a Letterboxd claim is not moved, because its page agreement could then block it.
- Predictions, showings and marks stored under the old `tmdb_<id>` spelling are not rewritten. The Film is predicted and matched again under the successor.
- Only the Film page read and the admission and producer paths of item 9 follow the dead id. Other readers of a stored spelling do not.
- A source that records the successor wrongly would move the Film wrongly. The dead id and the proof stay stored, so a move can be reversed by hand.
- A `403` from Letterboxd goes through the shared upstream cooldown and so pauses other Letterboxd requests for its normal duration.
- `www.imdb.com` is not reachable from the development container. The redirect of `tt34147499` to `tt28608909` was observed by the owner in a browser; whether the Worker receives it is unknown. The log shows it after deploy.
- IMDb is not one of the upstream cooldown scopes; the pacing of item 10 is the only limit on these requests.
- Whether Letterboxd answers this address to the Worker is unknown: it refused the development container with `403`. The log shows it after deploy.

## Recovery and migration boundary

Code only, no migration. A revert stops further moves; it does not undo one. The merge and deploy start the behaviour on the next enrichment runs.

## Evidence

- Read-only production reads of 2026-12-25: four Films with a `not_found` TMDB core part, each with a single trusted `tmdb` claim and no Letterboxd claim; neither successor id claimed; the successor of the merged IMDb case (`1300891`) is unclaimed too.
- `tests/catalog-enrichment-dead-tmdb.mjs`.
