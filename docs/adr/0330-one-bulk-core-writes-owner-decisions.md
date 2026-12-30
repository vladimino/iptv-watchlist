# ADR 0330: One bulk core writes owner decisions, and a single action is a packet of one

**Status:** Accepted  
**Original decision date:** 2026-12-30  
**Recorded at:** 2026-12-30  
**Approval source:** [PR 2596 comment](https://github.com/vladimino/iptv-watchlist/pull/2596#issuecomment-8228594737)  
**Related work:** [AIR-1289](https://trello.com/c/I4h7XxOQ)  
**Supersedes:** None (amends in part [ADR 0326](0326-one-confirmation-may-answer-a-packet-of-limb-records.md): decision 2 and the rejected set-based writers; and [ADR 0313](0313-owner-adds-a-missing-film-from-a-limb-card.md): decision 5, the order at execute)  
**Superseded by:** None

## Context

ADR 0326 ran every item of a packet through the whole confirm and execute of the single action. Each item repeated the authority, schema and catalogue reads and made its own sequential writes. In production a database round trip is slow enough that a packet of 50 did not fit the client call time.

## Decision

1. **One core.** Confirm, execute, the owner decision write, the «Не фильм» write, the film add and the showing attachment take a list. A single action is a list of one. Each rule has one implementation.
2. **Atomicity is per item.** The core reads with set reads and writes independent items in shared fenced batches within the existing statement caps. Every item keeps its own guards, asserted in the batch before its own writes, and its own receipt. A refused batch writes nothing and its items are written one by one, so one refused item does not lose the others. A lost reply is settled from the stored receipt. There is still no transaction across items.
3. **One lease from admission to decision.** Execute takes one Discovery lease, stores `filmAdded`, admits the films, and writes the decisions under the same lease. Under that lease it repeats the checks of each item that adds a film (the record still present, its decision unchanged, the identity command) before anything is admitted. The other checks, the supersede proof included, are made before the lease; the decision write is then guarded by the decision hash, and a supersede by the original answer still being effective in the decision it replaces. No Discovery chunk writes between an admission and its decision.
4. **A packet is not cut between an admission and its answer.** The call budgets are asked before a group of items is taken. A group holds at most as many new films as the time left is expected to hold.

5. **A batch is what is begun.** A packet marks its items as begun, and checks that the programme run is still the confirmed one, before each write batch and not for the whole group. A begun item without a recorded result is settled from stored proof: the receipt of an identity answer, the decision history of a «Не фильм» mark. An identity intent left `running` without a receipt wrote nothing, because decision and receipt are one batch; a packet that holds the Discovery lease returns it to `approved`, after which any batch of the earlier holder is refused by the lease fence.

The rest of ADR 0326 stands: the approved list, the binding to the decision hash, the per-item outcomes, the stop on a common condition or an unknown outcome, and no background work.

## Alternatives considered

- **Keep the single action per item and only cache its reads:** the sequential writes stay, and the packet still does not fit the call.
- **A second set-based writer beside the single one:** two forms of every guard.
- **One transaction for the whole packet:** one changed record would lose every other answer.

## Consequences

- The single actions change their code path; their confirmations, receipts and revoke are unchanged, and confirmations issued before this change execute. Their answers are unchanged except that an answer that adds a film can now be refused `not_eligible` or `lease_held` by the repeated check, where the record changed or the lease was lost after the first read.
- A single action that died while `running` keeps its unknown outcome; only a packet releases its own intents.
- While a group of new films is admitted and answered, the lease is held longer and a Discovery chunk gives way for that time.
- The film admission and the settling of each new film stay per film and are the slow part of a packet of new films; such a packet may still need several calls.
- A call that dies after an admission and before the decision leaves an added film; a repeat of the same confirmation completes it while the programme run is unchanged (ADR 0313 decision 7); after a new run it takes a new packet.

## Recovery and migration boundary

No migration. Reverting the code keeps stored answers, receipts and added films. This record authorizes no production answer.

## Evidence

- **Original decision:** [PR 2596 comment](https://github.com/vladimino/iptv-watchlist/pull/2596#issuecomment-8228594737)
- **Implementation:** `src/discovery-authority.js`, `src/admin/discovery-recovery.js`, `src/admin/limb-add-film.js`, `src/mcp-tools/discovery-packet.js`, `tests/discovery-answer-packet.mjs`, `tests/discovery-answer-packet-bulk.mjs`
- **Dated verification:** not recorded
- **Uncertainty:** production run time of a packet; offline query counts only
