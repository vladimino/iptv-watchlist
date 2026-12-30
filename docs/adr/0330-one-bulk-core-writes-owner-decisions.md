# ADR 0330: One bulk core writes owner decisions, and a single action is a packet of one

**Status:** Accepted  
**Original decision date:** 2026-12-30  
**Recorded at:** 2026-12-30  
**Approval source:** APPROVAL_LINK  
**Related work:** [AIR-1289](https://trello.com/c/I4h7XxOQ)  
**Supersedes:** None (amends in part [ADR 0326](0326-one-confirmation-may-answer-a-packet-of-limb-records.md): decision 2 and the rejected set-based writers; and [ADR 0313](0313-owner-adds-a-missing-film-from-a-limb-card.md): decision 5, the order at execute)  
**Superseded by:** None

## Context

ADR 0326 ran every item of a packet through the whole confirm and execute of the single action. Each item repeated the authority, schema and catalogue reads and made its own sequential writes. In production a database round trip is slow enough that a packet of 50 did not fit the client call time.

## Decision

1. **One core.** Confirm, execute, the owner decision write, the «Не фильм» write, the film add and the showing attachment take a list. A single action is a list of one. Each rule has one implementation.
2. **Atomicity is per item.** The core reads with set reads and writes independent items in shared fenced batches within the existing statement caps. Every item keeps its own guards, asserted in the batch before its own writes, and its own receipt. A refused batch writes nothing and its items are written one by one, so one refused item does not lose the others. A lost reply is settled from the stored receipt. There is still no transaction across items.
3. **One lease from admission to decision.** Execute takes one Discovery lease, repeats every check of every item (the record still present, its decision unchanged, the identity command, the supersede proof), stores `filmAdded`, admits the films, and writes the decisions under the same lease. No Discovery chunk writes between an admission and its decision.
4. **A packet is not cut between an admission and its answer.** The call budgets are asked before a group of items is taken. A group holds at most as many new films as the time left is expected to hold.

The rest of ADR 0326 stands: the approved list, the binding to the decision hash, the per-item outcomes, the stop on a common condition or an unknown outcome, and no background work.

## Alternatives considered

- **Keep the single action per item and only cache its reads:** the sequential writes stay, and the packet still does not fit the call.
- **A second set-based writer beside the single one:** two forms of every guard.
- **One transaction for the whole packet:** one changed record would lose every other answer.

## Consequences

- The single actions change their code path; their answers, confirmations, receipts and revoke are unchanged, and confirmations issued before this change execute.
- While a group of new films is admitted and answered, the lease is held longer and a Discovery chunk gives way for that time.
- The film admission and the settling of each new film stay per film and are the slow part of a packet of new films; such a packet may still need several calls.
- A call that dies after an admission and before the decision leaves an added film; a repeat of the same confirmation completes it (ADR 0313 decision 7).

## Recovery and migration boundary

No migration. Reverting the code keeps stored answers, receipts and added films. This record authorizes no production answer.

## Evidence

- **Original decision:** APPROVAL_LINK
- **Implementation:** `src/discovery-authority.js`, `src/admin/discovery-recovery.js`, `src/admin/limb-add-film.js`, `src/mcp-tools/discovery-packet.js`, `tests/discovery-answer-packet.mjs`, `tests/discovery-answer-packet-bulk.mjs`
- **Dated verification:** not recorded
- **Uncertainty:** production run time of a packet; offline query counts only
