---
name: trello
description: Exact call shapes for the Trello MCP tools (trelloSearch, trelloReadCard, trelloWriteCard) on the IPTV Watchlist roadmap. Use before the first Trello call in a session — finding an AIR card, reading it, or commenting on it — so no call fails on argument validation.
---

# Trello MCP: call shapes that work

Every Trello tool takes a required `action`. Card ids are ARIs, not bare ids.

## Find a card (e.g. "AIR-168")

```
trelloSearch  { "action": "search_cards", "query": "AIR-168" }
```

- `action` is required and is `search_cards` or `search_boards`; there is no `search`.
- The result already carries the full description, list and URL; usually no separate read is needed.

## Read a card

```
trelloReadCard { "action": "get", "cardIdOrUrl": "ari:cloud:trello::card/workspace/<workspaceId>/<cardId>" }
```

- The parameter is `cardIdOrUrl`, and it takes the card ARI from the search result (`id`) or a card URL (`https://trello.com/c/<shortLink>`). A bare 24-character id is rejected.

## Comment on a card (handoff / fix note, in Russian)

```
trelloWriteCard { "action": "add_comment", "cardId": "ari:cloud:trello::card/workspace/<workspaceId>/<cardId>", "text": "..." }
```

- Here the parameter is `cardId` (not `cardIdOrUrl`), with the same ARI.

## IPTV Watchlist specifics

- Workspace id: `6ac52b0194055f651d4d865b`; board "IPTV Watchlist Roadmap".
- Roles are capability-based ([agent workflow](../../../docs/process/agent-workflow.md)): the Planner / Coordinator creates and scopes cards; the Delivery Controller maintains status, evidence and closure; the Executor records handoffs, fix notes and, when triggered, the Concept Brief, and does not move or close cards. An explicit owner instruction may assign more.

## Checklist before any card write

The rules are in [Trello conventions](../../../docs/process/trello-card-conventions.md); read them before the first card write of a session, not from memory. This list only catches what has been missed in practice.

**Creating a card**

1. Number: highest recent `CREATE_CARD` plus one, checked against open and archived cards, re-checked after creation.
2. Title `[AIR-N] One tangible deliverable`. One card is one closeable outcome: new independent work gets a new card, not another phase on an old one.
3. Description has every section of "Every new card": Где мы в плане, Scope, Done / Acceptance, Tests / evidence, Production impact и rollback, Documentation impact, approved intent, relevant L0–L3 actions, holdpoints and who accepts.
4. Labels: every functional label that applies (`trelloReadBoard` `list_labels`, then `attach_label`). A card without labels is unfinished.
5. Dependencies: native checklist only, after reading existing checklists; each item is a bare card URL. No genuine prerequisite means no checklist.
6. Read the card back.

**Moving a card**

- First check the live card is not held in `Приостановлено`.
- **Верификация:** Russian handoff comment with PR, merge SHA, CI and deploy links, proven versus not yet proven, expected event, evidence source and responsible role. Do not mark it complete.
- **Готово:** first record the acceptance evidence, with owner acceptance for product outcomes (or explicitly delegated technical acceptance); then `move`, `mark_done`, then read back both the list and `complete: true`. Only then report it as done.
- After closing a card, check it off in the prerequisite checklists of its dependents.
