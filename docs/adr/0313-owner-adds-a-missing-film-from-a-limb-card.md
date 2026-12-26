# ADR 0313: «Это он» adds a missing film through the Discovery admission, and undo removes it

**Status:** Accepted  
**Original decision date:** 2026-12-26  
**Recorded at:** 2026-12-26  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2385#issuecomment-8101710236  
**Related work:** [AIR-1200](https://trello.com/c/LR2RoREZ), [AIR-1195](https://trello.com/c/4QvKeuxD), [AIR-1197](https://trello.com/c/Joe4q8Ty)  
**Supersedes:** None (it narrows the `film_absent` refusal of [ADR 0306](0306-owner-manual-choice-may-cross-a-year-mismatch.md) for one owner action)  
**Superseded by:** None

## Context

The owner answers a «Лимб» card with «Это он» for a TMDB movie. The identity confirmation refuses `film_absent` when that movie has no current `discovery_admission` row. In a production sample reported to this design, 5 of 38 confident matches were in the catalogue, so without adding most of these cards cannot be answered. The sample was not re-measured here.

The owner chose on 26 December 2026: the film is added at once and the answer can be undone; documentaries and concerts are refused with an explanation; the add waits for the complete removal of ADR 0311. ADR 0306 allows adding only together with full removal; [ADR 0311](https://github.com/vladimino/iptv-watchlist/pull/2372) defines removal as hiding with restore.

Read on `origin/main` `bfc419bd`:

- The identity confirmation reads its catalogue from `discovery_admission`, not from `film`.
- `upsertAdmissions` writes such a row under the Discovery lease and then runs the canonical admission of [ADR 0256](0256-tmdb-first-admission-and-historical-inferred-letterboxd-adoption.md), which mints or finds the Film from that committed row.
- The replay of assigned programme rows needs the Film to resolve.

## Decision

1. **No new admission path.** The owner's execute step builds the same movie entry the resolver builds, from a TMDB movie document read at that moment, writes it with `upsertAdmissions`, settles it with `reconcileDiscoveryMovie`, and only then writes the ordinary owner identity decision. No new proof kind, table, column or migration.
2. **Order.** Every gate of the identity command is evaluated against the built entry before any write. Then: Discovery lease, admission row, canonical Film, read-back that the movie id resolves to a Film, owner decision. If the Film does not resolve, no decision is written and the answer says so.
3. **Scope.** One movie, one observation, the browser route behind Cloudflare Access. The MCP action, the group assign and every automated path keep refusing `film_absent`. Television ids stay refused.
4. **Refusals before any write**, in addition to the existing ones: the movie is removed (ADR 0311; the owner is offered restore), it has a `discovery_admission` row that is not current (an exclusion is not reverted), it is excluded by the presented-film policy (documentary, concert), or its id is retired or dead; the TMDB read fails; the canonical writer is not open; removal is not available.
5. **Record of what was added.** The stored command records at confirmation whether no Film held this movie id (`filmAdded`), and the receipt of the applied action keeps it. A retry does not recompute it.
6. **Undo** is two existing owner actions in this order: revoke the identity correction ([ADR 0178](0178-identity-correction-revoke-event-contract.md)), then, only when `filmAdded` is true, remove the Film (ADR 0311). Each keeps its own refusals. When removal is refused (rating, watched, Watchlist, «Особо жду», pending import, redirect source, or an unreadable fact), the link stays revoked, the Film stays and the answer says why. When the Film existed before, undo only revokes; the admission row stays.
7. **Removed means not assignable.** The identity confirmation and execute ask `film_removed` for any movie id, because ADR 0311 leaves the admission row of a removed Film in place.

Not decided here: card wording and layout; adding from MCP or in groups; adding a television work.

## Alternatives considered

- **A new owner proof kind in `admitUnified`**, like the Diary proof of [ADR 0275](0275-the-diary-feed-admits-the-films-it-names.md). It mints a Film but writes no `discovery_admission` row, so the identity gate still answers `film_absent` and the programme catalogue does not hold the film. It needs a second change to both.
- **Accept the decision without a Film and let a later run add it.** The application is then `awaiting_catalog_film`; no step was found that fetches a film for an owner decision, and the owner asked for an immediate result.
- **Delete the added Film on undo.** Rejected by ADR 0311.

## Consequences

- A mistaken «Это он» that added a film leaves a hidden record, listed in «Убранные», that can be restored. It is never deleted.
- The added Film is ordinary catalogue data: enrichment, localization and prediction may start before an undo and are not refunded.
- The observation's programme title becomes an alias of the new entry, as for any owner-verified match. Other observations may then match it automatically; removal hides them with the Film, without checking them first. Restore brings them back.
- The execute request makes one TMDB read and takes the Discovery lease; while a Discovery chunk holds it, the answer is «повторить».
- A failure between the admission and the decision can leave an added Film with no link. Repeating the same confirmation completes it; the stored command still says the Film was added.

## Recovery and migration boundary

No migration of its own. It depends on migration 0113 of ADR 0311 being applied, on every row of that record's reader and writer matrix, and on its remove and restore action. Until then the add stays unavailable. Reverting the code keeps added Films and stored decisions; they are undone by revoke and removal. This record authorizes no production operation.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2385#issuecomment-8101710236
- **Implementation:** not in the pull request that adds this record
- **Dated verification:** not recorded
- **Uncertainty:** the design is from reading code, nothing was run. To be proven by test: the owner-held Discovery lease passes the fence of `upsertAdmissions`, and the entry builder accepts an observation in place of a resolver candidate.

## Follow-ups

Implementation under AIR-1200 after the ADR 0311 action (AIR-1195).
