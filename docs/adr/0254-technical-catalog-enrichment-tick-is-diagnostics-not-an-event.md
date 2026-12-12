# ADR 0254: A technical Catalog Enrichment tick is internal diagnostics and no longer owes the Events Log an Event

**Status:** Accepted  
**Original decision date:** 2026-12-11 (Product Owner: stop publishing the technical per-tick `catalog_enrichment` Events altogether, clean the existing ones and do not carry them into the new architecture; keep the episode reports)  
**Recorded at:** 2026-12-11  
**Approval source:** [Product Owner decision registered by the Delivery Controller on the card](https://trello.com/c/E0KJgZg5#comment-6b1c73cb6963867a914b2d05), 2026-12-11. The owner said: «я не хочу их в истории событий в текущем виде вообще. и не надо их переносить тоже. потому и запросил чистку», and confirmed the scope (stop per-tick publication, clean all such Events, exclude them from D1 including already imported rows, keep full episode reports): «да, именно это я и запросил изначально». No Concept Review or further design GO is required (card AIR-927).  
**Related work:** [AIR-927](https://trello.com/c/E0KJgZg5) (prevention, this ADR); [AIR-928](https://trello.com/c/hrNpgTQ9) (history cleanup and D1 import exclusion, separate exact-manifest GO); [AIR-720](https://trello.com/c/yO6f8omz)  
**Supersedes:** None. It narrows [ADR 0211](0211-catalog-enrichment-producer.md) decision 5 (as amended by ADR 0219), [ADR 0233](0233-catalog-enrichment-episode-report.md) and [ADR 0247](0247-catalog-enrichment-episode-is-a-domain-entity-with-one-generation-counter.md) decision 7 (the owed per-tick predicate), and the per-tick clauses of [ADR 0240](0240-events-are-d1-owned-relational-facts.md). The episode report, its delivery and every other Event type are unchanged.  
**Superseded by:** None

## Context

The Catalog Enrichment drain writes one `catalog_enrichment_tick` row per run. Until now every terminal row that no episode covered was also an obligation of the Events Log: one `catalog_enrichment` Event per run, retried hourly, on the legacy R2 route and (AIR-737 slice (a)) on the D1 route. ADR 0233 and 0247 moved the user-visible unit to the episode report and left the tick as diagnostics only inside an episode, but kept the per-tick Event owed for undelivered ticks and for ticks outside every episode. The result is a journal of technical run cards that the owner does not want to see, and a population that would otherwise be imported into the D1 history by AIR-720.

## Decision

1. A terminal `catalog_enrichment_tick` row is **internal diagnostics**. It owes the Events Log nothing, whether it is new, was undelivered before this change, or lies outside every episode. Nothing publishes it and nothing retries it, on either Events authority route and under every `pub_mode`.
2. The retirement removes the publishing code (`deliverTicks`, the per-tick event body and key, the owed predicate and due query, the per-tick Event call in the end-of-run and reconcile paths) and stops freezing `pub_mode` on a new tick. It creates **no** queue, flag, mute or filter, and it does not simulate `delivered_at` or episode coverage. Tick rows, their `delivered_at`, `covered`, `delivery_attempts`, the outbox and the receipts are not written or deleted by it.
3. The Monitor fact for the catalog delivery is a **retired obligation**: `delivery = {pending: null, retired: true, oldestAt: null, publication: {retired: true}}` (`pending` is `null`, not `0`: a zero would claim a measured empty backlog; the obligation no longer exists) and, in the publication fact, `catalog_enrichment_tick` is named in `pending.retired` and is neither in `byCarrier` nor counted as `known` or `unknown` (a zero count would be the old semantics), computed without scanning the tick history. It is shown, never judged, as before. The tick diagnostics (`lastTick`, progress, due work) are unchanged.
4. The episode report (warning, error and final transitions, ADR 0233 and 0247) and every other Event type (`canonical_producer`, Predictions, Discovery, ratings, posters) are unchanged.
5. Existing per-tick Events are **not** removed by this change and are not imported into the D1 history. Their removal from the journal and their exclusion from the D1 import and parity are [AIR-928](https://trello.com/c/hrNpgTQ9), which needs its own exact manifest and owner GO. A pinned Workflow instance of an older version can still run the old delivery until it ends; proving that no such writer remains is a condition of AIR-928's destructive step and is described in the deployment runbook.

## Alternatives considered

- Hide the Events in the client (a mute or filter): rejected by the owner, this is a product contract change and the journal itself must not hold them.
- Mark old ticks delivered or covered so the existing predicate stops owing them: rejected, it falsifies the diagnostics and the delivery fact.
- Keep delivery behind a flag: rejected, a flag would be a permanent second mechanism for a retired obligation.

## Consequences

- No new per-tick Event appears after the deployed version is the only writer; the journal stops growing with technical run cards.
- The migration `0066` partial index `catalog_enrichment_tick_pending_due` is no longer read by the Worker. It stays as an unused additive object until a separate owner-approved retirement of the schema object. The `pub_mode` column on the tick stays as an unused carrier for the same reason.
- The Monitor no longer reports a backlog of undelivered ticks; the retired label states why.

## Recovery and migration boundary

Code rollback to a binary that publishes per-tick Events again is **unsupported** after AIR-928's cleanup: roll forward. This ADR authorizes no production operation, migration, flag, Task, data write or deletion; AIR-928 and AIR-720 keep their own gates.

## Evidence

- **Original decision:** [https://trello.com/c/E0KJgZg5#comment-6b1c73cb6963867a914b2d05](https://trello.com/c/E0KJgZg5#comment-6b1c73cb6963867a914b2d05)
- **Implementation:** the AIR-927 pull request.
- **Dated verification:** not recorded; cessation evidence after the deploy is collected on the card.
- **Uncertainty:** pinned Workflow instances of older versions (see the deployment runbook).

## Follow-ups

[AIR-928](https://trello.com/c/hrNpgTQ9) cleanup and D1 import exclusion; retirement of the unused `0066` index and the tick `pub_mode` carrier through a separate schema decision.
