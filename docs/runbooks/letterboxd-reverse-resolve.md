# Letterboxd reverse resolve-or-import: side-effect gate, stop and rollback

**Status: dormant. No operation described here exists in production.** The adapter `src/letterboxd-reverse-resolve.js` is not imported by any route, job, cron, Producer, Workflow or Admin action, is not bundled, and no transport is composed anywhere in the repository. There is nothing to run, observe or stop today. This page records what must hold before that changes and how to stop it afterwards.

## Why it is a gate

`/tmdb/<movie id>` can make Letterboxd import a film into a third-party catalog. It is a request with an upstream side effect, not a read. That a browser may use the shortcut is not authorization or capacity proof for unattended calls. A code deploy never activates it: activation is a separate, owner-authorized slice with its own readback.

## Before any call (owner decision, recorded on the delivering card)

1. **Transport and authorization:** the exact transport (client, identity, how redirects are followed, how a policy refusal is named) and the owner's explicit authorization of the upstream side effect.
2. **Scope, rate and cooldown:** the number of movies, the spacing, the shared `letterboxd` cooldown in `enforce` mode (the adapter refuses to run otherwise) and the Watchlist-priority probe that makes a due Watchlist check go first.
3. **Bounded verification:** a named, small set of movies and a dated readback of the outcome classes (verified, pending, refusal, transport stop), with no repeated side effect on a lost reply.
4. **Stop and rollback plan:** the stop conditions below.
5. **Route:** the page-check route the check records under (`ratings_diary`, `watchlist_admission` or `letterboxd_rated_archive`); a Discovery-originated route is a ledger-contract decision first.

If the transport cannot be authorized, escalate; do not bypass the gate with an unauthorized client.

## Behavior to expect once activated

- One attempt reads first and sends at most one import. After a lost reply it reads the landing again and never replays the import. Watchlist priority and the shared cooldown are checked again immediately before every request. Every answer after a send carries the `priorImport` handoff; the caller must keep it in its own work state and pass it back, and while its backoff is in force no import is sent (a record that is not exactly `{sent:true, at, streak}`, or an invalid clock, fails closed; a stopped pass of `admitUnifiedEach` keeps the handoff on the stopped item).
- A 429, 403 or challenge writes the shared cooldown and stops the attempt; nothing is read or sent after it.
- A non-verified answer leaves no Film, no claim and no absence proof. A policy refusal named by the transport is recorded as typed evidence under the attempt's own hold and is never permission to mint.

## Stop and rollback

- **Stop:** remove or disable the transport (an adapter without an authorized transport fails closed with `transport_not_authorized` and makes no call), and stop the caller that supplies it. No data cleanup is needed to stop.
- **Code rollback** reverts the adapter only. It does **not** undo a third-party import that was already requested, and it does not revert D1 rows (admitted Films, claims, evidence, typed refusals), markers, the cooldown row or Scheduled Tasks. Any data correction is its own owner-approved procedure.
- Typed refusals and evidence are retained history; they are withdrawn only by the ledger's scoped withdrawal.

See [the lifecycle architecture](../architecture/film-person-lifecycle.md#reverse-route-adapter-tmdb-movie-to-letterboxd-id-by-resolve-or-import-adr-0241-slice-s4a-dormant-not-live-behavior) and [the transport contract](../reference/integrations/letterboxd-ratings.md#reverse-route-transport-contract-and-side-effect-gate-dormant).
