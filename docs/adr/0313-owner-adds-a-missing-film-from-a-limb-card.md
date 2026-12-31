# ADR 0313: «Это он» adds a missing film through the Discovery admission, and undo removes it

**Status:** Accepted  
**Original decision date:** 2026-12-26  
**Recorded at:** 2026-12-26  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2385#issuecomment-8101710236  
**Related work:** [AIR-1200](https://trello.com/c/LR2RoREZ), [AIR-1195](https://trello.com/c/4QvKeuxD), [AIR-1197](https://trello.com/c/Joe4q8Ty)  
**Supersedes:** None (amends in part [ADR 0306](0306-owner-manual-choice-may-cross-a-year-mismatch.md): the `film_absent` refusal, for one owner action)  
**Superseded by:** None

**Amended by ADR 0333:** [ADR 0333](0333-the-owner-corrects-the-title-match-of-one-airing.md) (Accepted 2026-12-31; accepted design only, not implemented) amends decisions 3 and 8: the same admission and its undo are used for one airing, without an observation or an identity decision.

**Amended by ADR 0330:** [ADR 0330](0330-one-bulk-core-writes-owner-decisions.md): execute may take a list; all checks of all items come first under one lease, which is held until the decisions are written.

**Amended by ADR 0320:** [ADR 0320](0320-owner-assistant-may-choose-manually-and-add-a-film.md) lets `/mcp/site` make this choice and add a film when the call asks for it; the statements below that the MCP action keeps its rules or adds nothing are historical.

## Context

The owner answers a «Лимб» card with «Это он» for a TMDB movie. The identity confirmation refuses `film_absent` when that movie has no current `discovery_admission` row, unless the movie is the observation's own `confirmedTmdbId`: that answer is accepted today without a catalogue object, and the application waits as `awaiting_catalog_film`. In a production sample reported to this design, 5 of 38 confident matches were in the catalogue, so without adding most of these cards cannot be answered. The sample was not re-measured here.

The owner chose on 26 December 2026: the film is added at once and the answer can be undone; documentaries and concerts are refused with an explanation; the add waits for the complete removal of ADR 0311. ADR 0306 allows adding only together with full removal; [ADR 0311](0311-a-film-removed-from-the-catalogue-is-hidden-not-deleted.md) defines removal as hiding with restore.

Read on `origin/main` `bfc419bd`:

- The identity confirmation reads its catalogue from `discovery_admission`, not from `film`.
- `upsertAdmissions` writes such a row under the Discovery lease and then runs the canonical admission of [ADR 0256](0256-tmdb-first-admission-and-historical-inferred-letterboxd-adoption.md), which mints or finds the Film from that committed row.
- The replay of assigned programme rows needs the Film to resolve.

## Decision

1. **No new admission path.** The owner's execute step builds the same movie entry the resolver builds, from a TMDB movie document read at that moment, writes it with `upsertAdmissions`, settles it with `reconcileDiscoveryMovie`, and only then writes the ordinary owner identity decision. No new proof kind, table, column or migration. This applies to every assign whose movie has no current admission row, the observation's own `confirmedTmdbId` included.
2. **Confirm reads TMDB itself.** When the browser route `identity-confirm` finds no current admission row and adding is available, it reads the movie from TMDB, builds the same entry and evaluates the identity command and the refusals of decision 4 against it. The gate is not relaxed to accept a missing object. A refusal is answered at confirm, with its explanation, and no confirmation is issued. A passing answer stores the command marked `addFilm` and writes nothing else. Execute reads TMDB again and repeats every check.
3. **Scope.** One movie, one observation, the browser routes behind Cloudflare Access. The MCP action, the group assign and every automated path add nothing and keep their present answers (`film_absent`, or the `confirmedTmdbId` acceptance above). Television ids stay refused.
4. **Refusals, shown at confirm and checked again at execute before any catalogue write**, in addition to the existing ones: the movie is removed (ADR 0311; the owner is offered restore), it has a `discovery_admission` row that is not current (an exclusion is not reverted), it is excluded by the presented-film policy (documentary, concert), or its id is retired or dead; the TMDB read fails or finds no movie; the canonical writer is not open; removal is not available. Only execute can answer that the Discovery lease is held, that the admission was refused or that the Film did not resolve.
5. **Order at execute.** Take the Discovery lease; repeat the checks; determine `filmAdded` (no Film, removed ones included, holds this movie id) and store it in the command of the still `approved` intent; only then write the admission row, settle the canonical Film, read back that the movie id resolves to a Film, and write the owner decision. If `filmAdded` cannot be stored, nothing else is written. If the Film does not resolve, no decision is written and the answer says so.
6. **Record of what was added.** `filmAdded` is written once per confirmation: a retry with the same confirmation reads it and does not recompute it. The receipt of the applied action keeps it. The lease orders this step against Discovery only; another producer may mint the same movie between the check and the admission.
7. **After a partial failure.** The same confirmation can be repeated while it is unexpired and its intent is still `approved`; an expired one, or one left `running` by a failed decision write, needs a new confirmation. A new confirmation decides `filmAdded` at its own execute. It is also true when an earlier intent of the same observation and movie has no receipt and stored `filmAdded`, and the movie's current admission row names that observation. Otherwise (for example another observation answers first) it is false: undo then only revokes, the added Film stays, and the owner can remove it with «Убрать из каталога».
8. **Undo** is two existing owner actions in this order: revoke the identity correction ([ADR 0178](0178-identity-correction-revoke-event-contract.md)), then, only when `filmAdded` is true, remove the Film (ADR 0311). Undo does not remove while the current decision of another observation holds an owner assign of this movie. That check and the removal run under the Discovery lease, so no owner decision lands between them. It reads `discovery_decision` by movie id, which has no index there; the cost is not measured. Each action also keeps its own refusals. Whenever removal is refused (another owner answer, rating, watched, Watchlist, «Особо жду», pending import, redirect source, or an unreadable fact), the link stays revoked, the Film stays and the answer says why. Revoking the other answer later does not remove the Film by itself, because that answer did not add it; «Убрать из каталога» does. When the Film existed before, undo only revokes; the admission row stays.
9. **Removed means not assignable.** Confirm and execute ask `film_removed` for any movie id, because ADR 0311 leaves the admission row of a removed Film in place.

Not decided here: card wording and layout; adding from MCP or in groups; adding a television work.

## Alternatives considered

- **A new owner proof kind in `admitUnified`**, like the Diary proof of [ADR 0275](0275-the-diary-feed-admits-the-films-it-names.md). It mints a Film but writes no `discovery_admission` row, so the identity gate still answers `film_absent` and the programme catalogue does not hold the film. It needs a second change to both.
- **Relax the identity gate at confirm for an absent movie.** The owner would learn of a documentary or a dead id only after confirming.
- **Accept the decision without a Film and let a later run add it.** The application is then `awaiting_catalog_film`; no step was found that fetches a film for an owner decision, and the owner asked for an immediate result.
- **Delete the added Film on undo.** Rejected by ADR 0311.

## Consequences

- A mistaken «Это он» that added a film leaves a hidden record, listed in «Убранные», that can be restored. It is never deleted.
- The added Film is ordinary catalogue data: enrichment, localization and prediction may start before an undo and are not refunded.
- The observation's programme title becomes an alias of the new entry, as for any owner-verified match. Other observations may then match it automatically; removal hides them with the Film, without checking them first. Restore brings them back.
- Confirm and execute each make one TMDB read. Execute takes the Discovery lease; while a Discovery chunk holds it, the answer is «повторить».
- A failure between the admission and the decision can leave an added Film with no link. Decision 7 says how a repeat completes it and when the record that the Film was added is lost.

## Recovery and migration boundary

No migration of its own. It depends on migration 0113 of ADR 0311 being applied, on every row of that record's reader and writer matrix, and on its remove and restore action. Until then the add stays unavailable. Reverting the code keeps added Films and stored decisions; they are undone by revoke and removal. This record authorizes no production operation.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2385#issuecomment-8101710236
- **Implementation:** AIR-1200; `tests/limb-add-film.mjs` and `tests/admin-limb-garden.mjs` cover the lease fence and the entry builder named below
- **Dated verification:** not recorded
- **Uncertainty:** the design is from reading code, nothing was run. To be proven by test: the owner-held Discovery lease passes the fence of `upsertAdmissions`, and the entry builder accepts an observation in place of a resolver candidate.

## Follow-ups

Implementation under AIR-1200 after the ADR 0311 action (AIR-1195).
