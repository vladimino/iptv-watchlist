# Delivery process

These are the maintained collaboration policies for this repository, not a snapshot of the current Trello board.

- [Documentation routing and acceptance](documentation-governance.md): mandatory evidence, feature flags, ADR, diagrams, references and documentation review gates.
- [Authorization and escalation](authorization-and-escalation.md): L0–L3, role responsibilities, standing scopes and exceptions.
- [Agent delivery workflow](agent-workflow.md): roles, GitHub/Trello gates, review, verification, and safety.
- [CI timing and flake telemetry](ci-telemetry.md): read-only report of shard times, feedback, cancels, rerun-pass flakes and the informational return-to-TIA triggers; not a gate.
- [Trello card conventions](trello-card-conventions.md): atomic cards, native dependencies, labels and language.

Start with [AGENTS.md](../../AGENTS.md). Current statuses and approvals must be verified in Trello/GitHub, not inferred from these documents.

- [Cross-system risk-proportional safeguard audit](risk-proportional-safeguard-audit.md) — decisions, justified protections and limits of supported operations.
- [Testing guidance: deterministic time in core tests](testing-guidance.md) — the AIR-986 section 4.1 standard, applied by AIR-988.
