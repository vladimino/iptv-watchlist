# ADR 0326: One confirmation may answer a packet of independent «Лимб» records

**Status:** Accepted  
**Original decision date:** 2026-12-30  
**Recorded at:** 2026-12-30  
**Approval source:** https://github.com/vladimino/iptv-watchlist/pull/2559#issuecomment-8215815221  
**Related work:** [AIR-1289](https://trello.com/c/I4h7XxOQ)  
**Supersedes:** None (amends in part [ADR 0320](0320-owner-assistant-may-choose-manually-and-add-a-film.md): decision 2, "one confirmation is still one record and one movie")  
**Superseded by:** None

**Amended by ADR 0330:** [ADR 0330](0330-one-bulk-core-writes-owner-decisions.md) replaces the single confirm and execute per item of decision 2 with one bulk core shared by the single action, and adopts the set-based writers that were rejected below.

## Context

Under ADR 0320 every record needs its own confirm and run, and the client asks the owner for permission on each write. With a queue of more than a thousand records this is too slow. The owner wants to review about fifty records at a time and write the approved ones together.

## Decision

1. One confirmation may cover an immutable list of up to 50 independent answers: assign, reject or «Не фильм», each on its own record. Disputed or unapproved records are not listed. Destructive actions are not part of a packet.
2. A packet has no writer of its own. Each item passes the confirm and execute of the single action, with its guards, lease, identity fence, film admission and receipt. There is no transaction across items: each has its own outcome.
3. Each item is bound to the decision hash the owner saw. A changed record is refused alone. A common condition (held lease, closed authority, another programme run) stops the packet and leaves the item unexecuted. An unknown outcome also stops the call; it is reported as unknown, settled from stored proof where there is one, and never retried blindly.
4. A run is synchronous and bounded by the D1 query limit of one invocation and by the client call time. It reports what is left, and the next run with the same confirmation continues it. A finished item is never executed again. There is no background work, queue, cron or migration.

## Alternatives considered

- **A Cloudflare Workflow executes the packet in the background:** one run call, but a new runtime resource and a delayed result, for work that fits in one or two calls.
- **Rewrite the writers as set-based writes:** fewer queries, but a second form of every guard. It stays possible later if measured run times require it.
- **Keep one record per confirmation:** rejected by the owner's need.

## Consequences

One approval now stands for up to 50 writes, so a mistaken or injected list does more harm. The limits are the preview, the owner's approval, the client's tool approval, and undo per item. A large packet needs more than one run call, and each may ask for permission.

## Recovery and migration boundary

No migration. Reverting the code keeps stored answers and added films; they are undone per item. This record authorizes no production answer.

## Evidence

- **Original decision:** https://github.com/vladimino/iptv-watchlist/pull/2559#issuecomment-8215815221
- **Implementation:** `src/mcp-tools/discovery-packet.js`, `tests/discovery-answer-packet.mjs`
- **Dated verification:** not recorded
- **Uncertainty:** production run time and the client's permission prompts
