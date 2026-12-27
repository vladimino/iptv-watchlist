# Guarded owner actions

This page is the contract every Data Health recovery action must follow before it may write: a versioned capability, a read-only eligibility decision, a dry-run preview, the owner's explicit confirmation of one exact scope with an expiry, checks against a fresh read at submission, bounded execution with CAS per record, an honest receipt, and retry and compensation rules. It is implemented as a pure library, a fixture exemplar and two production capabilities: [`discovery_reconsider@1`](#discovery-reconsideration-discovery_reconsider1) and [`discovery_identity_correct@1`](#identity-correction-discovery_identity_correct1). The Worker bundles the library as `AdminActions`. Discovery reconsideration and identity correction register in the discovery-recovery adapter. The library itself is not a D1, Scheduled Task, Access, flag or external-service client. Live Discovery reconsideration and identity correction write D1 when Discovery authority is `d1` and `cutover` is `open`; they write the R2 decision map when that marker is not ready.

Source: [`src/domain/admin-actions.js`](../../../src/domain/admin-actions.js) (the contract, pure), [`src/admin/actions-fixture.js`](../../../src/admin/actions-fixture.js) (in-memory store, executor, GET/POST transport shape), [`src/admin/actions-presentation.js`](../../../src/admin/actions-presentation.js) (the machine-to-human presentation layer), [`src/admin/actions-view.js`](../../../src/admin/actions-view.js) (the reusable panel), [`public/admin-actions.html`](../../../public/admin-actions.html) and [`public/admin-actions.js`](../../../public/admin-actions.js) (the demonstration page at `/admin/actions`). Tests: [`tests/admin-actions.mjs`](../../../tests/admin-actions.mjs), [`tests/admin-actions-presentation.mjs`](../../../tests/admin-actions-presentation.mjs), [`tests/admin-actions-view.mjs`](../../../tests/admin-actions-view.mjs). Eligibility comes from the [data health model](../domain/data-health.md); the pin is the one of the [admin read API](admin.md).

## Boundaries

- Opening a page, a GET, building or rebuilding a preview, and rendering a receipt write nothing. Only a submission carrying a valid confirmation reaches an executor, and only through a method that is not GET.
- A confirmation authorizes one scope of one capability version until its expiry. It is not a credential, not a session and not a general permission to write. Each future production capability needs its own card, its own owner approval of the operation and its own route; adding a capability to a registry executes nothing.
- Access stays the Worker's owner-only Cloudflare Access. The contract's `principal` is what an Access-verified request says about the caller (`{owner: true}`); the library never sees a token, and a receipt never contains one. There is no second login and no browser service token.
- A multi-record action is never atomic. The preview says so (`atomic: false`) and the receipt reports every record's own outcome.

## Capability

`defineCapability(spec)` validates and freezes one declaration; `createRegistry([...])` refuses a duplicate `id@version`.

| Field | Rule |
| --- | --- |
| `id`, `version` | `[a-z][a-z0-9_]{1,40}`, integer ≥ 1. Another version is another capability |
| `subjectKinds` | the data health subject kinds it may act on (`film`, `catalog`, …) |
| `healthActionCode` | the data health `action.code` it answers (`metadata_refresh`, `poster_hydration`, `prediction_retry`, …) |
| `budget.maxRecords` | integer 1–50, default 10 |
| `budget.maxWritesPerRecord` | integer 1–10, default 1 |
| `budget.externalCallsPerRecord` | integer 0–10, default 0 |
| `retry.maxAttempts` | integer 1–5, default 1; only `failed` and `not_attempted` records are retryable, never `unknown` |
| `retry.backoffMs` | integer 0–604 800 000 (7 days), default 0 |
| `compensation` | `kind`: `none`, `restore_before_image` or `manual`, and the owner-facing `guidance` |
| `confirmTtlMs` | integer 1 000–3 600 000 (1 s – 60 min), default 10 min |

Every numeric field must be a finite integer inside its range; a string, a fraction, a negative number, `NaN` or `Infinity` makes `defineCapability` throw, so a preview's budget and cost figures are always bounded. `budget`, `retry` and `compensation`, when given, must be objects.

## Preview (dry run)

`previewAction(registry, request, observation)` with `request = {capability, version, subject: {kind, id}, pin, ids?}` and `observation = {pin, now, records: [{id, version}], issues}`, where `issues` are data health issues the caller evaluated. Each record is judged by the issue whose `subject.kind` equals the request's subject kind, whose `subject.id` equals the record id and whose `action.code` is the capability's code (an observation and a film with the same textual id never share evidence or eligibility; a record that declares another `kind` is `unsupported` / `subject_kind_differs`): `eligible: true` on `complete` evidence is eligible; `eligible: false` is `ineligible` with the model's reason; `eligible: null` (or eligible on partial evidence, which the model already downgrades) is `unknown`; no such issue is `ineligible` / `no_issue`. A record without a version is `unknown` / `version_unknown`; a requested id that was not read is `unknown` / `record_not_read`.

| `status` | When |
| --- | --- |
| `eligible` | at least one record is eligible and the count is within `maxRecords` |
| `ineligible` | nothing eligible, or `budget_exceeded` |
| `stale` | `request.pin` differs from the pin of the read (`currentPin` is returned) |
| `unsupported` | unknown capability or version, a subject kind it does not take, or a malformed request |
| `unknown` | the observation lacks a clock, records or issues, or every candidate is unknown |
| `empty` | no record at all |

The preview returns `affected` (id and version of every record a confirmation would cover), `excluded` with status and reason, `budget` (`records`, `maxRecords`, `writes`, `externalCalls`), `atomic: false`, `retry`, `compensation`, and the **scope key**: the canonical JSON of capability, version, subject, pin and every affected record with its version. `scopeFingerprint` is a short display hash of it; matching always compares the full key.

## Confirmation and issuance

`confirmAction(preview, {now, idempotencyKey, accepted})` succeeds only for an `eligible` preview, only with `accepted: true`, and only with an idempotency key of 16–80 letters, digits, `_` or `-`. It returns `{schemaVersion, capability, version, subject, pin, scopeKey, scopeFingerprint, ids, idempotencyKey, confirmedAt, expiresAt}`. Errors: `not_eligible`, `confirmation_missing`, `invalid_request`.

What is a guarantee and what is not:

- **UI acknowledgement, not security.** The checkbox and `accepted: true` record that the owner looked at the scope. A page can send anything, so nothing about the submitted value is trusted on its own.
- **Security guarantee: issuance.** A confirmation is honoured only when the issuer holds the record it issued under that idempotency key and the submission equals it in every field. The issuer is the server for a live action and the fixture store here (`issueFixtureConfirmation` keeps a frozen copy; one key is issued once). The expiry enforced is the **issued** `expiresAt`: a submission that extends it is `confirmation_mismatch`, and one presented after the issued expiry is `confirmation_expired`. A live action may replace the server-held record with a MAC over the scope key, `confirmedAt` and `expiresAt` under a server-held key, with the same rule: the expiry comes from what the server issued or signed, never from the submission.
- **Security guarantee: freshness.** At submission the scope must still be what an eligible preview over a fresh read produces (pin, record versions, eligibility, budget); the confirmation alone is never sufficient.
- **Not a guarantee of this contract: the caller's identity.** That is the Worker's owner-only Cloudflare Access; the contract only refuses a `principal` that is not the owner.

`validateConfirmation(value)` is the fail-closed parser for submitted values. It returns `null` (refused as `invalid_request`) for anything but an object with exactly the confirmation fields, a known schema version, a capability id, an integer version, a `{kind, id}` subject, a pin, an idempotency key, parseable `confirmedAt` / `expiresAt`, 1–50 distinct ids, a scope key of at most 20 000 characters that parses to exactly the canonical scope (capability, version, subject and pin equal to the fields, one `{id, version}` record per id in order, re-serialized byte for byte) and a fingerprint that matches it. It never throws.

## Submission checks

`checkSubmission(registry, confirmation, fresh, {principal, issued})` runs against a read made at submission time, in this order; the first failure refuses the whole submission before any write, and no input makes it throw:

| Refusal | Check |
| --- | --- |
| `access_denied` | `principal.owner !== true` |
| `confirmation_missing` | no confirmation submitted |
| `invalid_request` | `validateConfirmation` rejects the submitted value (any malformed or inconsistent field, including a capability that disagrees with the scope key), or the fresh read lacks a clock, records or issues |
| `unsupported_capability` | the capability version is not registered |
| `confirmation_missing` | the issuer holds no (valid) record for this idempotency key |
| `confirmation_mismatch` | the submission differs from the issued record in any field (for example an extended `expiresAt` or a narrowed `ids`) |
| `confirmation_expired` | `now` is after the issued `expiresAt` (exactly at the expiry is valid) |
| `stale_pin` | the fresh pin differs from the confirmed one |
| `record_changed` | a confirmed record is missing or its version changed (CAS precondition) |
| `budget_exceeded` | the fresh preview exceeds the budget |
| `eligibility_changed` | the fresh preview is not `eligible` or its scope key differs: a record left or joined the eligible set |

An executor adds three checks of its own: `idempotency_conflict` (the key was used for another scope), a concurrent submission with the same key waits for and replays the same run, and `lease_held` (another key holds the executor's lease).

## Execution and receipt

An executor takes a lease with a fencing number, then handles the confirmed records in scope order. For each record it checks the version, computes the new value (which may await an external call), and then **commits with a compare-and-swap on both the record version and the lease fence at commit time**, in one step that nothing can interleave with (in the fixture, `store.commit` is synchronous; a live executor uses a conditional write such as an R2 `onlyIf.etagMatches` plus a fence check inside the same guarded write). A record changed while the value was computed is `skipped_changed` with `conflict`, never overwritten; a lease lost or revoked meanwhile writes nothing, marks that record and the rest `not_attempted` with `fence_lost`, and ends the run as `aborted`. An abort between records leaves the rest `not_attempted` with `aborted`; a computation that throws is `failed`; one that may or may not have had an effect (a timeout) is `unknown`. The before-image of each written record is kept for compensation. The lease is released only by its own holder.

`receiptOf(...)` derives the run state from the outcomes and never from a hope:

| `state` | Outcomes |
| --- | --- |
| `refused` | a check refused the submission; nothing was attempted |
| `succeeded` | every record `written` or `already_applied` |
| `unknown` | at least one record `unknown`; `retry.retryable` is empty and the note says to read the records again first |
| `aborted` | stopped by the abort signal before every record was handled |
| `partial` | some records done, others not |
| `failed` | no record done |

A receipt carries `idempotencyKey`, capability and version, subject, pin, `scopeFingerprint` (not the full key) — echoed only when the confirmation passes `validateConfirmation`, otherwise `null` — per-record `outcomes` with an error **code** from the closed vocabulary `provider_error`, `timeout`, `rate_limited`, `conflict`, `fence_lost`, `validation_error`, `storage_error`, `aborted`, `internal_error` (anything else, including any exception message, becomes `internal_error`; `actionErrorCode` does the classification), `counts`, `retry` (`retryable` ids, `maxAttempts`), `compensation`, `atomic: false` and `audit` (`actor: "owner"`, `confirmedAt`). It never contains a token, an exception message, an e-mail or another identity; an unknown refusal is reported as `invalid_request`. A repeated submission with the same key returns the stored receipt with `replay: true` and writes nothing.

## Discovery reconsideration: `discovery_reconsider@1`

One production capability ([ADR 0061](../../adr/0061-discovery-observation-index-and-reconsider.md)). It lifts the terminal fence of **one** discovery decision whose automatic attempts ended on unchanged evidence (`no_more_evidence`), so that the next ordinary resolver chunk may take the observation again. It calls no TMDB, runs no chunk and changes no other decision. Routes, refusals and the action record are in the [admin API](admin.md#discovery-observation-recovery-get-apiadmindiscovery-recovery); the gate is in the [recovery assessment](../domain/discovery-recovery.md#the-reconsideration-gate).

The declaration is:

- subject kind `observation`, `healthActionCode: discovery_reconsider`;
- budget: 1 record, 1 write per record, 0 external calls;
- retry: 1 attempt, no backoff;
- compensation `manual`: the action record keeps the before-image;
- `confirmTtlMs`: 10 minutes.

| Principle | In `discovery_reconsider` |
| --- | --- |
| Eligibility | The issue `reconsiderIssue` derives from the assessment, not the data health retry rule. Eligible only for a confirmed `no_more_evidence` on a fresh [observation index](../domain/discovery-observation-index.md) with no live lease, protected wait, throttle, ambiguity or missing configuration; unknown evidence is `null`, never eligible |
| Record version | The index record's `decisionHash`, the SHA-256 of the full decision |
| Preview | `GET /api/admin/discovery-recovery`, read-only, with cost, risk and effect |
| Issuance | Server-side: the confirm route stores the issued confirmation as the action record, created only if absent. `checkSubmission` compares the submission with it |
| Executor lease | The resolver lease (`epg/resolver-lease.json`), the same one every chunk writes under. It is refused when live (`lease_held`) or unreadable (`lease_unknown`, never taken over), and renewed as the fence just before the write |
| Commit with CAS | R2 `onlyIf.etagMatches` on the decision map's etag, after the decision's digest matched; the intent with the before-image is stored before the write |
| Receipt | `receiptOf`, stored in the action record; a replay returns it. A `running` intent without a receipt is `in_progress` / unknown and never redone |
| Retry | None automatic. An `unknown` outcome asks for a fresh read; a lost compare-and-swap is `failed` |

Deviations from the contract text, by design:

- There is no fencing number. The fence is the lease id and its renewal, as for every resolver writer, and the commit is the R2 conditional put.
- `lease_held` and `lease_unknown` refusals are answered before a receipt exists and are not stored, so the same confirmation can be executed once the resolver is free.
- The receipt's audit names only `actor: owner`, and the action record's provenance adds `authority: cloudflare_access`. No e-mail, assertion or token is stored.

Not covered by this capability: `discovery_retry` (a due retry is already taken by the next chunk), a future `retryAt` (backoff is policy), more than one observation, and the movie id itself. Assigning or rejecting one movie id is [`discovery_identity_correct@1`](#identity-correction-discovery_identity_correct1).

## Identity correction: `discovery_identity_correct@1`

The second discovery capability ([ADR 0080](../../adr/0080-discovery-identity-correction.md), Accepted). It assigns or rejects **one** numeric TMDB movie id on **one** current observation. It calls no TMDB, runs no chunk and changes no other decision. While Discovery authority is D1 and `cutover` is `open`, confirm and execute write the D1 decision, intent and receipt; a reject also deletes current-generation `published_epg_show` rows with `basis='discovery'` and `match_reason` equal to that observation key ([ADR 0142](../../adr/0142-epg-owned-generation-addressed-discovery-slots.md) decision 4). It does not update `discovery_admission` or the prediction queue. A title match is not a candidate. Routes and the action record are in the [admin API](admin.md#identity-correction-post-apiadmindiscovery-recoveryidentity-confirm). The pure rules are `src/domain/discovery-identity-review.js`.

The declaration is:

- subject kind `observation`, `healthActionCode: discovery_identity_correct`;
- budget: 1 record, 1 write per record, 0 external calls;
- retry: 1 attempt, no backoff;
- compensation `manual`: the action record keeps the before-image; restoring it is a separate owner-approved write;
- `confirmTtlMs`: 10 minutes.

| Principle | In `discovery_identity_correct` |
| --- | --- |
| Eligibility | `identityIssue` from the index offer and `identityCommand`. Eligible only for one `assign` or `reject` of one movie id on a fresh, complete index, a known store (R2 published generation, or ready D1 Discovery authority with `cutover` `open`), and a series that is not `unknown` or `live_writer`. A missing catalogue read, a torn index and an unpublished generation are unknown, never eligible |
| Record version | `decisionHash:effect:tmdbId`. The hash is the SHA-256 of the full decision. The effect and the id are part of the version, so an assign confirmation cannot be executed as a reject |
| Preview | There is no preview until the owner has chosen the effect and the id. `GET /api/admin/discovery-recovery` returns the offer. `POST …/identity-confirm` builds the contract preview and issues the confirmation |
| Issuance | The confirm route stores the command `{effect, tmdbId, basis}` on the action record, created only if absent. Execute trusts that stored command |
| Executor lease | The resolver lease, refused when live or unreadable, and renewed before the write |
| Commit with CAS | When Discovery authority is D1 and `cutover` is `open`: one fenced D1 batch (`commitOwnerWrite`) that compare-and-swaps the decision by `decision_hash`, writes history and intent, and — if the previous decision was a verified movie assignment — deletes current-generation `published_epg_show` rows with `basis='discovery'` and this observation key. When that marker is not ready: R2 `onlyIf.etagMatches` on the decision map after the decision digest matched the index hash and the version prefix; the running intent with the before-image is stored first |
| Receipt | D1: `discovery_intent.receipt_json`; a replay of that receipt returns `durable: true`. R2: `receiptOf` in the action record. A replay of a stored R2 receipt returns it with `durable: true`, including an `unknown` receipt. A decision read-back is not a stored receipt: if the final action-record put fails or loses its compare-and-swap after the decision landed, the answer is `decisionReadBack` with `durable: false` and no success. The same confirmation then stores the receipt only when it matches the stored issuance on every bound field, and does not put the map again. A changed timestamp, expiry, scope or effect is `confirmation_mismatch`. An original issuance that has expired, when the decision already matches, is `confirmation_expired` with `decisionReadBack: true` and no new receipt. A `running` intent whose decision does not read back as that submission stays unknown and is not rewritten |
| What changed | The JSON field `application` is outside the receipt: `consumers` is always `["resolution_decision"]`. `shows` is `next_ordinary_chunk`, `after_series_wait` or `next_series` when the assigned film is already in the catalogue, `awaiting_catalog_film` when a confirmed id has no catalogue object, `cleared_assigned_rows` only for a D1 reject of a currently verified movie assignment (the same condition as `assignedRowsDelete`), and `not_this_action` otherwise (R2 reject, or a D1 reject whose previous decision was not a verified assignment) |
| Availability correction (AIR-849, [ADR 0248](../../adr/0248-availability-is-the-published-generation-related-to-film-id-at-write-and-read-by-film-id.md) decision 6) | D1 execute only, after the fenced `ownerDecision` batch, for an `assign`: before that batch, under the same lease, the route pins the published run/generation and resolves the old Film from the decision being replaced; after it, while the typed availability columns exist, the named correction statement moves only rows of that pinned run/generation stored on the old Film whose every typed reference is in the corrected survivor's exact authorized sets from the same capture (trusted, unconflicted, no competing claim, no active TMDB retirement, after the resolver's alias cap) and whose captured read-set still guards, and only while that same Discovery lease still stands at commit, preserving slot coordinates, rewriting no earlier generation, idempotent on repeat. The typed outcome is the additive JSON field `availabilityCorrection` (`{moved, survivor, reason?}`) beside the durable receipt; it never changes the receipt. Off, absent-schema, on a `reject` or on a replay it is `null` and moves nothing. No scanner is added |

The catalogue etag is not part of the pin. Confirm and execute each re-read the one catalogue object for an assign. A catalogue change that fails the command writes no decision. A resolution-map change changes the pin, so execute usually refuses `stale_pin` before the digest compare.

A reject appends the id to `rejectedTmdbIds` (at most eight movie ids), clears `terminalReason` and `retryAt` on that decision, and does not clear another observation. The next ordinary chunk may evaluate a different id. It copies `ownerIdentity` and `rejectedTmdbIds`, does not auto-verify the rejected id, searches again when that id is the first accepted score, and does not fetch its movie detail. Similar titles are not blocked.

Not covered: more than one observation ([AIR-131](https://trello.com/c/0WtLPRnH)), revoke of a stored correction (a separate capability, [`discovery_identity_revoke@1`](#revoke-a-saved-identity-correction-discovery_identity_revoke1)), a television id, retiring a catalog admission, and rewriting the prediction queue. A held Discovery marker, or a published-EPG marker that is neither `r2` nor a ready D1 Discovery authority, writes nothing. Retiring an already admitted Documentary or concert recording from the catalog is [`catalog_policy_exclude@1`](#policy-exclusion-catalog_policy_exclude1), not this reject.


## Group assignment: `discovery_identity_group_assign@1`

[ADR 0181](../../adr/0181-owner-confirmed-group-assign-of-selected-observations.md), Accepted; [AIR-131](https://trello.com/c/0WtLPRnH). Assigns **one** movie to 1 to 10 explicitly selected observations. Declaration: subject kind `observation`, `healthActionCode: discovery_identity_group_assign`, at most 10 records, one owner write per key, 0 external calls, no retry, compensation `manual`, `confirmTtlMs` 10 minutes.

| Principle | In `discovery_identity_group_assign` |
| --- | --- |
| Eligibility | Per key the unchanged single-key gate over a fresh complete D1 proof (decision, observation, `identityCommand`, `catalogueFilmTrust`) plus a runtime check (more than max(10 minutes, 15%) apart refuses; an unknown runtime is shown, not blocked), the revoked-assign fence and the owner-assignment and scorer conflicts. Preview is eligible if any key is |
| Confirmation | The scope is exactly the selected keys with their versions: `affected` must equal `selected`; an unknown, excluded or stale key refuses the whole request and the scope is never shrunk. All N children are stored in one D1 batch |
| Execution | A barrier proves every child is issued before the first write. Then sequential `DiscoveryAuthority.ownerDecision` under one lease with a drift fence (programme run unchanged, generation moved only by this run's own writes), lease renewal before each key, expiry checks and a 60-second budget. `running` or `unknown` stops the run |
| Barrier | Every one of the N children must carry the same stored issuance (same issued object, group id, ordered member set) and the same expiry; a mismatch refuses the whole run before any write |
| Replay | Finishes only children without a receipt, validated against the issued identity; never creates or extends children |
| Receipt | Per key; honest partial results; no all-or-nothing |

Not covered: more than 10 keys, more than one movie per request, a television id, TMDB search, a reject or revoke by group.

## Revoke a saved identity correction: `discovery_identity_revoke@1`

[ADR 0178](../../adr/0178-identity-correction-revoke-event-contract.md), Accepted; [AIR-132](https://trello.com/c/3AXbSoHe). Revokes the effect of **one** earlier owner `assign` or `reject` of one observation. Declaration: subject kind `observation`, `healthActionCode: discovery_identity_revoke`, 1 record, 1 write, 0 external calls, no retry, compensation `manual` (undoing a revoke is a new owner action; there is no replay of a before-image), `confirmTtlMs` 10 minutes.

| Principle | In `discovery_identity_revoke` |
| --- | --- |
| Eligibility | `revokeProvenance` over stored D1 rows only: the original intent (`receipt` state, same observation, `identity_assign` or `identity_reject`), the introducing history revision (`ownerIdentity.requestId` equals the original key, writer `discovery_identity_correct`), the intent's `before_json` as the prior image, every later revision, and the current decision must still carry that marker. The scheduling `evidenceKey` is not compared |
| Refusals | `intent_missing`, `intent_not_applied`, `not_identity_action`, `wrong_observation`, `provenance_unproven` (no introducing revision, writer or prior image: fail closed, so a correction made before this change is revocable only when its introduction is provable), `provenance_ambiguous` (a reject of an id that was already excluded before the action), `old_action_not_effective`, `already_revoked` |
| Record version | `decisionHash:revoke:tmdbId`; a revoke confirmation cannot be executed as an assign or reject |
| Issuance | `revoke-confirm` stores a `discovery_intent` row of kind `identity_revoke` with `command {effect: 'revoke', revokes: {requestId, effect, tmdbId}, basis}` and the current `decision_hash`. It needs schema 26; before it the route answers `revoke_schema_not_ready` and writes nothing |
| Commit with CAS | `DiscoveryAuthority.ownerDecision` with a typed `revoke` branch (`revokeWriteMatches`): the next decision must drop the marker and match the command, then the same fenced batch as every owner write (`decision_hash` CAS, lease, history row with writer `discovery_identity_revoke`, assigned-row delete, receipt). The next decision is computed from the current decision |
| Revoke of `assign` | Removes the owner marker, the verified id and the dependent assigned shows of that observation, sets `needs_verification`, and records `revokedOwnerAssign {tmdbId, requestId, revokedBy, at, identityBasis}`. That id is not confirmed again for this observation: new airings, a rescore, `evidenceKey`, title or year changes do not release it. Only a fresh owner `assign` of the same id does. `identityBasis` (title, year, confirmed id) is provenance only |
| Revoke of `reject` | Removes only the rejection this action introduced and the owner marker. No negative marker; other exclusions stay. A later independent verification of another id (status `verified`) is not a carry of the rejection and refuses with `old_action_not_effective` |
| Fence carry in the resolver | `revokedOwnerAssign` is copied by `ownerMarkerCarry` and by `fenceCarry` on the screening (`excluded_nonfilm`), known-alias and TMDB-verified transitions of both the paged D1 cheap pass and the whole-ledger path, so it survives every ordinary transition of the observation. A confirmed id outranks title screening, so the sequence screened-as-non-film then confirmed id 41 does not re-verify a revoked 41 |
| Supersede | An `assign` or `reject` whose command carries `supersedes {requestId, decisionHash}`: `identity-confirm` accepts `supersedes: {requestId}`, proves the original with `revokeProvenance` (refusals as above, `record_changed` on a hash race) and stores the binding; `identity-correct` proves it again before taking the lease; `DiscoveryAuthority.ownerDecision` refuses unless the original is a received intent of the same observation, the hash equals the decision it writes over **and the current decision still carries the original action** (`originalStillEffective`), all inside the same CAS fence |
| What it does not do | No Discovery chunk, TMDB call, Film or catalog change, admission, rating or prediction. Shows are re-evaluated by the next ordinary chunk |

## Policy exclusion: `catalog_policy_exclude@1`

The third discovery capability ([ADR 0153](../../adr/0153-catalog-policy-exclusion.md), Proposed). It excludes **one** current movie admission `tmdb_<id>` whose stored payload is a Documentary, a concert recording, or a Music-only `ambiguous` Live/Concert token under [ADR 0150](../../adr/0150-documentary-and-concert-film-exclusion.md). In one resolver-leased D1 batch it rejects every current movie decision with that TMDB id (at most 12, `floor((STATEMENT_CAP-4)/3)`), deletes current-generation `published_epg_show` rows with `basis='discovery'` for those observation keys, and sets the admission `state` to `superseded`. Preview and writer share that observation set; a current admission on a different film_id among those decisions is `linked_admission`. It then settles the film out of the prediction queue (`settleQueueFilms` via `mutatePredictionQueue`) and rebuilds (`refreshPredictionQueue`). It does not delete ratings, fingerprints, immutable predictions, Letterboxd facts, Film/Person R2 objects, or non-discovery EPG shows. It calls no TMDB and starts no chunk. `allEnrichmentFilms` skips ADR 0150 exclusions even when the film is still on the personal watchlist. Independently, `GET /api/programme` (and `GET /api/catalog/available`) withholds a proven Documentary or concert from the presented interesting-programme and Finds lists using the same `admissionPolicy` on stored metadata; `GET /api/watchlist` stays. Routes are in the [admin API](admin.md#policy-exclusion-get-apiadmindiscovery-recoverypolicy-exclude).

The declaration is:

- subject kind `film`, `healthActionCode: catalog_policy_exclude`;
- budget: 12 records, 3 writes per record, 0 external calls;
- retry: 1 attempt, no backoff;
- compensation `manual`: restoring the admission is a separate owner-approved write;
- `confirmTtlMs`: 10 minutes.

| Principle | In `catalog_policy_exclude` |
| --- | --- |
| Eligibility | Ready D1 Discovery authority with `cutover` `open`. Current movie admission whose payload classifies as `documentary`, `concert`, or Music-only `ambiguous` under the ADR 0150 `admissionPolicy` as programme projection (stored synopsis fills overview), and, for a card with no feature genre (Music alone, TV Movie alone, or no genre), also when its stored synopsis names a performance or a documentary in plain words (a title word alone and an empty or placeholder synopsis do not count; [ADR 0169](../../adr/0169-writer-only-catalog-cleanup-classification.md); writer and preview only, the detail gate and programme projection do not read those words). A short owner-reviewed list of TMDB ids with reviewed title, year and runtime is also eligible on an exact match ([ADR 0171](../../adr/0171-owner-reviewed-policy-exclusion-list.md)). A drama, a TV Movie without independent recording phrases, a missing admission and a non-movie id are not eligible |
| Record version | The admission `film_id` plus the policy kind. A superseded row is `already_applied` for Discovery and still retries the queue |
| Preview | `GET /api/admin/discovery-recovery/policy-exclude?filmId=tmdb_<id>` |
| Issuance | The execute POST carries `{filmId, idempotencyKey}` and the Access action header. A stored R2 receipt for that key replays |
| Executor lease | The resolver lease |
| Commit with CAS | One fenced D1 batch (`ownerPolicyExclude`): decision history and reject payloads, assigned-row deletes, admission `superseded` |
| Receipt | R2 `admin/actions/catalog_policy_exclude/v1/<idempotencyKey>.json`, bound to that `filmId`. A later POST of a different film with the same key is `idempotency_conflict`. A superseded admission on a later POST of the same film is `already_applied` and still retries the queue |
| What changed | Catalog current snapshot, related decisions, discovery-basis shows of those keys, and the prediction-queue membership of that film |

Not covered: bulk exclusion of the AIR-500 inventory, a schema change to `discovery_intent`, deleting personal history, moving the published EPG generation, and any production write. Shipping the capability does not authorize a live exclude.

## Transport shape

`fixtureActionRequest` shows the shape a live owner route keeps, without being one: `GET /preview` only previews; `POST /execute` only executes; any other method is 405, an unknown path 404, a non-owner principal 403 before anything else. A refused submission answers 409 for a concurrency or freshness refusal (`stale_pin`, `record_changed`, `eligibility_changed`, `idempotency_conflict`, `lease_held`, `in_progress`) and 400 otherwise. A production route built on this contract also keeps the Worker's same-origin check for non-GET requests and is subject to its own card, tests, ADR classification and owner approval. The `discovery_reconsider` routes follow this shape with a confirm step in front of the execution: `GET` previews, `POST …/confirm` issues, `POST …/reconsider` executes. Identity correction uses the same GET for the offer, then `POST …/identity-confirm` and `POST …/identity-correct`. A `discovery_reconsider` header on an identity route is 403, and an identity confirmation posted to `…/reconsider` is `confirmation_missing`. The archive apply uses the same confirm-then-execute pair and has no GET of its own: the archive preview is the dry run, `POST …/apply-confirm` issues, and `POST …/apply` executes. Rollback is the same pair. A `running` apply that has no receipt is retried, which discovery reconsideration does not do.

## MCP `admin_preview` and `admin_execute`

AIR-1089 ([ADR 0293](../../adr/0293-three-mcp-publications-and-target-tool-contract.md#admin-writes-over-mcp)). [`src/mcp-admin-actions.js`](../../../src/mcp-admin-actions.js) is the framework, [`src/mcp-tools/admin-recovery.js`](../../../src/mcp-tools/admin-recovery.js) the recovery actions, `tests/mcp-admin-actions.mjs` the acceptance. Only `/mcp/site`, after the Worker verified the path's Access audience and the configured owner. Each writer is the function behind the Admin route (`*Apply(env, body)`); the route keeps its own Origin, header and Access checks.

1. `admin_preview {action, ...}` writes nothing. It takes `action` and only the action's preview arguments (the tables below). Where the chosen change (target value or operation) is a confirm argument only, the preview is a read of the current subject, not a preview of that change: it takes no such argument and returns no eligibility or pin specific to it (for example `anticipated_bell`, `channel_favourite`). Otherwise it previews the change given. It returns the versions, revisions or pins confirm needs, where the action has them. The published description of `admin_preview` ends every action with its exact keys as `[preview: …; confirm: …]`, generated from the registry (`?` marks an optional key; confirm also takes `step` and `idempotencyKey`). An argument outside the list is refused before any read.
2. `admin_execute {action, step: "confirm", idempotencyKey, ...}` issues the confirmation. It is the writer's own confirmation where it has one; for `catalog_policy_exclude` and the prediction recovery actions the framework issues it with the same [library](#confirmation-and-issuance) and a ten minute expiry. The issued confirmation is stored in R2 at `admin/actions/mcp/v1/<idempotencyKey>.json`. A repeated confirm with the same key and arguments returns it; other arguments are `idempotency_conflict`. One exception: for the four Discovery actions the writer stores its own issuance first, so if the R2 put of this record then fails, a retry with the same key answers `idempotency_conflict`. Confirm again with a new key; the orphaned issuance cannot be run over MCP (`confirmation_missing`) and expires unused.
3. `admin_execute {action, step: "run", confirmation}` requires the stored confirmation field for field and the same action (`confirmation_missing`, `confirmation_mismatch`, `invalid_request`), then the writer takes its fresh read and compare-and-swap. The answer is the writer's receipt plus `readback`; `readback.error = readback_unavailable` means unread, not failed. After a lost reply the same call replays the receipt without a second write. After the expiry only a confirmation with proof of its own execution is replayed: the writer's receipt, or for `prediction_recovery_cancel` the `executedAt` mark in the stored record. The same target state produced by someone else is not proof (`confirmation_expired`).

| Action | Preview arguments | Confirm arguments | Compare-and-swap at run |
| --- | --- | --- | --- |
| `discovery_reconsider` | `key`, `pin?` | `key`, `pin` | decision digest ([contract](#discovery-reconsideration-discovery_reconsider1)) |
| `discovery_identity_correct` | `key`, `pin?` | `key`, `pin`, `effect`, `tmdbId`, `basis`, `supersedes?` | decision digest |
| `discovery_identity_revoke` | `key`, `requestId` | `key`, `pin`, `requestId`, `basis` | decision digest and revoke provenance |
| `discovery_identity_group_assign` | `tmdbId` | `tmdbId`, `pin`, `keys`, `basis` | per-key digest and the group barrier |
| `catalog_policy_exclude` | `filmId` | `filmId` | digest of the previewed policy and observations, then the writer's own gate |
| `prediction_recovery_intent` | `films` (comma list), `mode`, `ttlHours?` | the same and `scopeHash` | `scopeHash` and the fenced D1 batch |
| `prediction_recovery_cancel` | `cohortId` | `cohortId` | cohort state and the fenced D1 batch |

The group confirmation's `idempotencyKey` must also match the group key pattern. `queue_unreconciled` from the policy exclusion means the exclusion is durable and the queue is not reconciled yet: repeat the same `run`.

### Film and Person actions

AIR-1090, [`src/mcp-tools/admin-subjects.js`](../../../src/mcp-tools/admin-subjects.js), acceptance `tests/mcp-admin-subjects.mjs`. The writers are `filmTitleApply`, `filmMetaExecute` and `adminOwnerEditor`, the same functions the Admin routes call after their Origin, header and Access checks. None of them issues an expiring confirmation, so the framework does (ten minutes).

| Action | Preview arguments | Confirm arguments | Compare-and-swap at run | Proof of own execution |
| --- | --- | --- | --- | --- |
| `film_title_review` | `canonicalFilmId` | `canonicalFilmId`, `titleValue`, `titleMode`, `titleVersion`, `titleEffect?`, `titleBasis?` | title version and the owner-review revision ([route](admin.md#film-title-review-post-apiadminfilmsstoredidtitle-review)) | review audit entry with `requestId` = `idempotencyKey` |
| `film_metadata` | `canonicalFilmId` | `canonicalFilmId`, `metaOperation`, `expectedRevision`, `metaField?`, `metaValue?` (JSON text), `historyRef?`, `expectedRows?` (the preview's `core` rows, for `refresh`) | Film revision, or the core rows of a refresh | `film_metadata_owner_command` row with that request id and digest |
| `film_catalog` | `canonicalFilmId` | `canonicalFilmId`, `catalogOperation` (`remove`, `restore`) | the removal state and the refusal conditions of [the route](admin.md#remove-a-film-from-the-catalogue-apiadminfilmsidremoval) | decision row with `request_id` = `idempotencyKey` |
| `person_owner_command` | `personId`, `ownerOperation`, `revision`, then `ownerValue?`, `recordId?`, `keyScheme?`, `recordIds?` | the same | preview digest (the confirmation `pin`) and Person revision | the framework's `executedAt` mark |
| `person_merge` | `personIds`, `revisions` | the same | preview digest and every revision | `executedAt` |
| `person_merge_undo` | `personId` alone (lists the merges), then `revision`, `mergeId` | `personId`, `revision`, `mergeId` | preview digest and the restored revisions | `executedAt` |

The Person actions keep the Person Enrichment scope gate, the canonical authority gate and the typed refusals of the card (`refusal` repeats `error`; `progress` reports what a partly applied merge or undo stored). Only the writer states `applied`, `replayed` and `noop` are success and set `executedAt`. `skipped` (the writer route is not open) is `writer_not_open`; `unknown`, `pending`, `abandoned`, `absent` or any other state is `not_proven`. A `reject`, `reverse` or `detach` may by then have registered its decision, which the domain's own receipt settlement may still apply. After the expiry a Person confirmation with no `executedAt` mark is `confirmation_expired` even when the same effect exists: confirm again.

Not published, stay UI-only: the legacy snapshot name review and the `ownerDecision` variant of the name-review route. Neither has a preview. The first is retired in canonical authority mode, where `prefer` and `add_alias` set names; `reject`, `reverse` and `detach` above cover the second.

### Channels, settings, identity work and lid re-check (AIR-1091)

[`src/mcp-tools/admin-settings-actions.js`](../../../src/mcp-tools/admin-settings-actions.js), acceptance `tests/mcp-admin-settings-actions.mjs`. Each calls the function behind the [Admin route](admin.md) of the same action. The framework issues every confirmation (ten minutes); a replay after the run is proved by the `executedAt` mark, except the lid re-check, which needs a settled intent.

| Action | Preview arguments | Confirm arguments | Compare-and-swap at run |
| --- | --- | --- | --- |
| `channel_import` | `groups`, `entries` | the same, `sourceSha256`, `expectedRevision` | snapshot revision; the stored plan writes nothing |
| `channel_override` | `channelIds` (1 to 200) | `changes` (`[{channelId, value}]`, 1 to 200; `value`: `deny_all`, `discover`, `known_only`, `""` clears), `expectedRevision`, `note?` | snapshot revision; one batch and one new revision for the whole list |
| `channel_category` | `channelIds` (1 to 200) | `changes` (`[{channelId, value}]`, 1 to 200; `value`: a category key of the preview, `""` clears), `expectedRevision`, `note?` | snapshot revision; one batch and one new revision for the whole list |
| `catalog_enrichment_control` | none | `enrichmentControl` (`pause`, `resume`), `expectedRevision` | control `revision` |
| `catalog_enrichment_retry` | `enrichmentFilmId` | `enrichmentFilmId`, `enrichmentRows` (the preview rows without `reason`), `enrichmentPart?`, `enrichmentSource?` | status and `updatedAt` of every selected row |
| `identity_work_owner_action` | `lane`, `lids` | `lane`, `lids`, `ownerDecision`, `why`, `checkVersion?` (omit when `null`), `ledgerRows?`, `slugs?` | check document version and ledger row tokens, one batch |
| `letterboxd_lid_recheck` | `lid` | `lid` | the intent and attach fences of ADR 0217; the confirmation's `idempotencyKey` is the `requestId` |

**Channel lists.** `channel_override` and `channel_category` take a list; one entry is the ordinary case (the earlier `channelId` with `policy` / `categoryKey` form is gone, the browser routes keep their one-channel body). Preview answers the revision, the categories and the current state of every listed channel. The list is all or nothing: an unknown channel (`unknown_channel`), a repeated id (`duplicate_channel`), a malformed entry (`invalid_change`), a bad value (`invalid_policy`, `invalid_category`, `unknown_category`) or a moved revision (`stale_revision`) refuses it whole and nothing is written. `note` applies to every entry: omitted, each channel keeps its stored note (also when its value changes); a non-empty string replaces it; `""` clears it. A note belongs to a decision, so clearing a value (`value: ""`) always drops that channel's note, whatever `note` says, and a channel without a decision gets no note from an omitted one. The browser routes are unchanged: there an omitted note clears. An entry whose stored value (and, when `note` is given, stored note) already equals the request is not rewritten; the confirm preview and the run name it in `unchangedChannelIds`. A run whose every entry is already so answers `changed: false` with the current revision, so a repeat after a lost reply is safe. The cap of 200 fits the 64 KiB request and the 512 KiB answer at the longest channel names and notes (well under 400 KiB in the test of the worst case). To fit, a listed channel is compact: category keys only, notes cut to 80 characters in the preview, and a run readback without names and notes (the receipt holds the written note; it has no `note` when the request had none). D1 does not bound the cap, because the batch is four statements whatever the list length (the changes travel as one JSON parameter).

A repeat of a lid re-check run that has not settled makes progress and may ask Letterboxd and TMDB again, as a repeat of the route with the same `requestId` does. `channel_import` replaces the classification, so it takes the complete parsed playlist only; a cut list unlists the missing channels.

### Taste-profile publication (AIR-1126)

[`src/mcp-tools/admin-taste-profile.js`](../../../src/mcp-tools/admin-taste-profile.js), acceptance `tests/mcp-admin-taste-profile.mjs`; allowed by the [ADR 0293 amendment of 25 December 2026](../../adr/0293-three-mcp-publications-and-target-tool-contract.md#amendment-2026-12-25-taste-profile-publication). `taste_profile_publish` calls `publishProfile`, the function behind [`PUT /api/enrichment/profile`](enrichment.md#taste-profile-publication); the framework issues the confirmation (ten minutes).

| Step | Arguments | Answer |
| --- | --- | --- |
| preview | `profile`, `profileVersion`, `changeImpact?` | the publisher's dry run (`version`, `profileHash`, `changedFields`, `declarationSha256`, `from`), `currentVersion`, `currentProfileHash`, `scope`, `recalculation: {state: "unknown"}` |
| confirm | the same and `expectedProfileVersion` (the current version, `0` when none) | a confirmation; `stale_version` when the current version is another one |
| run | the confirmation only (the profile stays in the stored record) | `outcome: applied` or `already_published`, `readback` of the current version |

A refusal of the publisher keeps its `code` as `refusal` (`invalid_profile` for a field validation failure, which has no code). For a selective impact without its approval the refused preview carries the `declarationSha256` the owner approves. Run refuses `stale_version` when the current version moved. The version number and the pointer compare-and-swap of ADR 0031 stay the only write fence: a repeat after a lost reply, or a concurrent run of the same body, finds that number, profile hash and change impact in the current version or its lineage (32 versions) and answers `already_published` without publishing again; while it is still current the publisher also records a missing publication event. The number of predictions a publication would recalculate is not computed.

**Size.** The confirm and preview requests carry the whole profile and are capped at 64 KiB (`413`, nothing written). The publisher accepts up to 60,000 characters of profile JSON, so a large profile, in particular a Cyrillic one (two UTF-8 bytes per character, more if the client escapes it), can be valid and still not fit; publish it with `PUT /api/enrichment/profile`.

**UI-only, not published over MCP:**

- a taste profile whose preview or confirm does not fit the 64 KiB MCP request (`PUT /api/enrichment/profile`);
- a channel import whose arguments do not fit the 64 KiB MCP request (`/admin/channels`);
- setting the policy of many channels as one revision (`/admin/channels`, `POST /api/admin/channels/bulk`); over MCP `channel_override` changes at most 200 channels in one confirmed run;
- the one Letterboxd step that uploads the ZIP, the one-press import `POST /api/admin/letterboxd-archive/import` ([ADR 0292](../../adr/0292-letterboxd-archive-import-is-one-server-side-job.md)), to which no confirmation step is added. That import has no other write step; its `GET` job state is not published over MCP yet;

### Favourite channels (AIR-1125)

[`src/mcp-tools/favourites.js`](../../../src/mcp-tools/favourites.js), acceptance `tests/mcp-site-programme.mjs`. The writer is `setChannelFavourites`, the one writer of [`/api/channel-favourites`](channel-favourites.md) too. It is not an `/api/admin/` route; the owner put it in scope on 25 December 2026. The framework issues the confirmation (ten minutes); a replay after the run is proved by the `executedAt` mark.

The action takes a **list** of 1 to 200 channels (one entry is the ordinary case): one confirm, one run, one D1 batch, **all or nothing**.

| Stage | Arguments besides `action` | Answer |
| --- | --- | --- |
| preview (read of the current memberships) | `channelIds` | `channels`: `channelId`, `favourite`, `addedAt`, `name` (cut to 80 characters), `inProgramme` |
| step `confirm` | `changes` `[{channelId, value}]` (`value`: `add`, `remove`), `idempotencyKey` | the confirmation, the same rows, `changedChannelIds` and `unchangedChannelIds` |
| step `run` | `confirmation` | `outcome` (`applied`, `noop`), `changedChannelIds`, `unchangedChannelIds`, a readback of the memberships |

An entry already as asked is reported as unchanged, not refused; a list with nothing to change is `noop` without a write, so a repeat is idempotent. A replay of an executed `run` answers `replayed: true` with the current memberships. At run, a channel that is not as asked and whose membership moved since the confirmation refuses the whole list with `stale_state` and its `channelIds`. For `add` the confirmed state is "absent", so a channel added and removed again since the confirmation is not detected and is added. The ids are those `programme_search` returns. As on the route, they are not checked against the guide; the preview shows `name` and `inProgramme` so a mistyped id is visible before `confirm`. Refusals (each refuses the whole list, nothing written): `invalid_channel`, `invalid_change`, `duplicate_channel`, `stale_state`, `channel_favourites_unavailable`. The fresh read and the write batch are separate: the write is an idempotent set-state, so a simultaneous change from the site can only be overwritten by the confirmed state. A list over the 64 KiB request limit (very long multi-byte ids) is refused before anything is read; split it.

### «Особо жду» bell (AIR-1124)

`anticipated_bell` (`src/mcp-tools/owner-anticipated.js`) is an owner action outside `/api/admin/` (owner decision of 25 December 2026). It takes a **list** of 1 to 25 Films: one confirm, one run, **all or nothing**. It writes through `setAnticipationsVisible`, the list form in the module of the [`POST /api/anticipated`](anticipated.md#write) writer: every changed subscription and its Event land in one D1 batch with the same Events authority fence and witness. The cap is 25, not 200, because one Film costs about 35 D1 statements in a run (batched ones included) and D1 allows 1000 queries an invocation.

| Stage | Arguments besides `action` | Answer |
| --- | --- | --- |
| preview (read of the current bells) | `bellFilmIds` (each `tmdb_<n>`, `tmdb_tv:<n>`, Letterboxd id or `film:<id>`) | `films`: `bellFilmId`, `filmId`, `anticipated`, `subscribedAt` |
| step `confirm` | `bellChanges` `[{bellFilmId, value}]` (`value`: `on`, `off`), `idempotencyKey` | the confirmation (valid 10 minutes), the same rows, `changedFilmIds` and `unchangedFilmIds` |
| step `run` | `confirmation` | `outcome` (`applied`, `noop`), `changedFilmIds`, `unchangedFilmIds`, a readback of the bells |

Refusals (each refuses the whole list, nothing written): `invalid_request`, `invalid_change`, `duplicate_film` (two ids of one Film), `film_not_in_catalog`, `anticipated_unavailable` (also while the list is unreadable), `confirmation_expired`, and `state_changed` when a bell is no longer in the confirmed state and not already in the requested one, or a merge moved the Film. An unchanged Film publishes no Event. Repeating an executed `run` answers the current state with `replayed: true` and writes nothing, so it never undoes a later click. Compensation is the opposite value.

### Stored confirmations: owner and retention

`admin/actions/mcp/v1/<idempotencyKey>.json` is owned by the framework (`src/mcp-admin-actions.js`), which alone writes and reads it: one object per successful confirm, with the action, arguments, issued confirmation and, for framework-issued ones, `executedAt`. It is owner action data, not a projector input or a domain authority. There is no expiry or automatic deletion: objects are kept as the replay and audit record. Deleting them is a separate owner-approved operation; after deletion a `run` answers `confirmation_missing`, and no applied write is reverted.

### Adding an MCP action

In a file of `src/mcp-tools/`, call `mcpAdminAction(spec)`: `name`, `summary`, `properties` (argument schemas; one name has one schema), `preview {required, optional, read(args, env)}`, `confirm {required, optional}`, `run(confirmation, env, stored)`, `readback(confirmation, env, stored)`, and either `issue(args, env)` (the writer's own server-issued confirmation, which then enforces expiry and replay) or `capability`, `observe(args, env)` and `applied(stored, env)` (the framework issues it; `applied` answers true only on proof that this confirmation was executed, never from the target state alone). Module load must not read constants of modules bundled later. An action that cannot meet the five conditions of ADR 0293 stays UI-only.

## Presentation layer (machine to human)

The owner decides on meaning, not on internal codes. [`src/admin/actions-presentation.js`](../../../src/admin/actions-presentation.js) turns a preview or a receipt into plain Russian. It is pure: no DOM, storage, network, clock, randomness or language model, and no input reaches an external service. It never decides eligibility, authority or risk; it can only withhold an explanation, and an unexplained preview can never be confirmed. The safety logic stays in the domain contract, which contains no display text and does not depend on this layer.

### Display descriptor

Each capability version has one display descriptor, plain data registered with `createDescriptorRegistry` (a malformed or duplicate descriptor throws). The fixture's is `FIXTURE_DESCRIPTOR` in `src/admin/actions-fixture.js`.

| Field | Meaning |
| --- | --- |
| `capability`, `version` | the capability it explains |
| `healthActionCode`, `subjectKind`, `compensation` | must agree with the capability and with the typed evidence, or nothing is explained |
| `title` | the panel heading, e.g. «Проверка перед обновлением метаданных» |
| `noun` | Russian count forms: `one`, `few`, `many`, and `ofOne`, `ofMany` after «из» |
| `subjectLabel` | how a subject is named, with `{name}` for its trusted display title |
| `problem` | «Что не так» |
| `change`, `fields`, `untouched`, `effect` | «Что мы собираемся изменить»: the change, the fields that may change, what does not change, the expected effect |
| `simulation`, `simulationNote` | a simulation says so in the change section, the headline and the result |
| `externalCalls` | the sentence describing external calls; required when the capability's budget declares any, `null` otherwise |
| `risks` | at least one risk of the capability itself and what to do about it; an empty list is rejected |
| `cta` | the action button; the panel adds the count, e.g. «Смоделировать изменение (2 тестовых фильма)». A live capability names its real change here |
| `confirm` | the scope acknowledgement; must contain both `{count}` and `{names}`, so it lists the whole scope (the domain scope key is enforced independently) |

### Inputs and the explanation

`presentPreview(preview, descriptors, context)` and `presentReceipt(receipt, descriptors, context)` take the trusted read the preview was judged on: `context = {titles, issues}`, where `titles` maps a stable subject id to its display title (trusted presentation metadata, never derived from the id) and `issues` are the data health issues. Every sentence comes from the descriptor, from typed fields (status, reasons, outcomes, error codes, compensation kind, `atomic`, budget, confirmation lifetime) and from the closed copy tables:

| Table | Covers |
| --- | --- |
| `ACTION_PREVIEW_STATE_COPY`, `ACTION_PREVIEW_REASON_COPY` | every preview state and every reason `previewAction` emits, with a next step |
| `ACTION_ISSUE_REASON_COPY` | every data health issue reason: why an included record needs the action |
| `ACTION_EXCLUSION_COPY` | every data health eligibility reason and every exclusion `previewAction` adds (`no_issue`, `not_eligible`, `record_not_read`, `subject_kind_differs`, `version_unknown`), each with a reason and a safe next step |
| `ACTION_RUN_STATE_COPY`, `ACTION_OUTCOME_COPY`, `ACTION_ERROR_COPY` | every run state, record outcome and error code |
| `ACTION_REFUSAL_COPY` | every refusal, with how to fix it |
| `ACTION_COMPENSATION_COPY` | every compensation kind, never promising an automatic rollback |

The explanation follows a fixed order: «Что не так» → «Что мы собираемся изменить» → «Кого это затронет (и почему)» → «Кого пропустим (и почему)», each skipped record with a next step → «Что может пойти не так / как поступить» (non-atomic execution in plain words, concurrent changes, the capability's risks, external calls, undo, the confirmation lifetime) → the exact acknowledgement → «Что получилось» («Удалось для N из M», each record's outcome and next step; an unknown outcome says not to retry without checking; a refusal says why nothing ran and how to fix it).

### Fail closed

The whole preview is unexplainable, shown as «Невозможно достоверно объяснить действие; выполнение недоступно», with no acknowledgement and no button, when any of these holds:

- there is no descriptor for the capability version, or its compensation, subject kind or external calls disagree with the preview;
- a state, reason or exclusion code has no declared copy;
- an included record has no trusted title, no typed issue of this capability's action code and subject kind, an issue reason without copy, or evidence that is not `complete`;
- the preview is `eligible` and an excluded record has no trusted title: a confirmable scope names every subject it mentions.

A receipt with an undeclared state, refusal, outcome or error code is shown as «Невозможно достоверно объяснить результат…» and asks for a manual check before any retry. Only in a preview that cannot be confirmed anyway is an excluded record without a trusted title called «запись без проверенного названия»; no name is invented and the id is not shown in its place.

A receipt of an unfinished run (`approved`, `running`) is never shown as final: it has no «N из M» summary and no «nothing more to do», lists only the results already known, and asks to refresh the status or check later without starting the action again.

### What the primary view never shows

Stable ids, record versions, the pin, the scope key and fingerprint, the idempotency key, budget fields and limits, raw states, reasons, refusals and error codes, `atomic`, and CAS, lease or fence terms appear only inside a closed `<details>` «Технические подробности», kept in full for support. Every text, including display titles, is HTML-escaped. The stable ids stay in the action scope; display titles are presentation only.

## The panel and the demonstration page

`mountActionPanel(root, adapter)` renders the presentation of a preview in the order above, the exact contextual acknowledgement (a checkbox whose label names the count and the subjects), the action button with its count and **Проверить заново**, and the result under «Что получилось», which receives focus when it appears. The adapter supplies `descriptors`, `context()`, an optional `request()` for a fresh check over current data, `preview`, `confirm` and `execute`. The panel enables the checkbox, and after it the button, only for an `eligible` preview that the presentation layer fully explained; it decides nothing else.

`/admin/actions` is the panel as a simulator on fictional data, all in the tab's memory, under the permanent banner «Тренажёр на вымышленных данных. Реальные фильмы не меняются». Its selector, «Демонстрационные ситуации», is a test harness, not an owner workflow; each situation says what it imitates and what will be seen: two films can be updated, a failure on one film (partial), an unknown result (timeout), data that change after the check (refused, then recovered by a fresh check), and nothing to change. Films carry fictional titles («Север», «Тихая гавань», «Пустой лист», «Двойник»). The page makes no request, stores nothing, calls no model and is not linked from the owner catalogue page.

## Limb page

`/admin/limb` opens on «Требует моего внимания»: only an observation the existing reconsider gate or the existing identity offer already allows. Films have no write on this page, so they are never in that queue. A stale index, an ordinary wait, a scheduled retry and an unknown gate stay out of it. «Все состояния» shows the existing limb causes as four sentences: «Требует моего решения», «Обычный шаг не назначен», «Ожидает автоматическую обработку» and «Не удалось проверить». `stalled` is the second of those, not an owner decision: nothing automatic is scheduled and the page offers no write for that cause. The grouping is display only. It adds no capability, no button and no POST. The verdict and the queue come before the filters. Coverage above the queue is one line; the counts sit in a closed disclosure after the queue. «Обновить» rereads the published snapshot and does not start a pipeline. A stale list pin is reread once without that pin. A stale confirmation is not posted again. A quiet line offers a refresh when the displayed read is at least 60 minutes old. A successful read that finds 50 canonical films differ says the list was updated and does not ask for another refresh. A failed retry drops the selected detail and does not keep the previous action count. Returning to the tab paints the hour line and does not read. Causes are indicator buttons, not a selector. A pressed button includes that cause, an unpressed button excludes it, and releasing every button lists nothing. The number on a button is confirmed actions in the attention queue and inventory rows in the full register; the line under the buttons names both. «Найти запись» matches titles of rows already shown, including a later page, and does not query the inventory. Escape in that field clears only the local title. «Сбросить фильтры» clears it together with the server filter and returns to the attention queue, and reads the inventory again only when a server filter or the full register was showing. When the open row is filtered out, the first row still on screen becomes the explanation without moving focus and without a read. When none of the loaded rows match, the page says so and keeps «Показать ещё»; that is not a claim about the rest of the inventory. The selected record, beside the queue on a wide screen and under the row on a narrow one, states what happened, who moves next, and whether a result is known. Its action sentence follows `ownerAction` and the control on the row: a confirmed action still needs the separate confirmation inside the panel, a refused gate says there is no step now, an unchecked observation says the write has not been checked, the prediction button only reads an explanation, and a row without those buttons has no write on this page. The data-health `action.eligible` flag stays in the technical disclosure and is not presented as a confirmed write. The detail heading names the record; a jump on the selected row moves focus there without taking Arrow, Home or End off the queue. The owner explicitly approved this fourth display group on 2026-11-03 as a departure from the original three-group wireframe. The snapshot, the filters and the pipeline thresholds sit in closed disclosures after the queue.

The two discovery writes stay inside «Разобрать наблюдение» and inside the closed technical search under the queue. The open panel leads with the read assessment: action now, waiting, changes unavailable, not enough data, or the receipt. One gate that is available is the primary control and states the cost, the risk and, for identity, the before and after (`Сейчас: … → Станет: …`) before the existing two-step confirm. The other gate, and a gate that is not eligible, stays inside the closed «Почему система так решила?» and shows no confirm control. Identity assign and reject use the existing rule for `unknown_authority`: the published-EPG mode is `d1`, or the identity marker is not R2, so the write is not offered. Reconsider uses its own gate, including a stale generation (`generation_changed`) and a stale index. The page does not add a gate and does not treat `manual_review` or a health-model flag as a live writer. An unknown, partial or missing receipt is the primary result and is not success, and the page does not send the POST again by itself. A missing, stale or partial observation index is not an empty limb: the attention queue says the actions were not checked or that none are confirmed, and the full register says the absence of rows cannot be confirmed. An unreadable continuation, discovery status, resolver lease or published-EPG authority is the same kind of unchecked queue, not a verified zero. Mode `d1` is a completed check: the triage refuses an otherwise eligible reconsider with `unknown_authority` and does not offer that write. The reconsider and identity writers are unchanged. Keys, pins and digests stay under «Техническая диагностика».

## Prediction recovery

There is **no per-film queue write for a prediction**, and none is to be declared on top of the current queue. The one targeted capability is the [scoped prediction recovery intent](#scoped-prediction-recovery-intent) below, which never writes the queue. The data health model can mark a film `prediction_retry` eligible (a due or overdue retry, or a stalled film the queue does not list); that statement is not executable, and the [prediction recovery read](admin.md#prediction-recovery-get-apiadminprediction-recovery) explains the film instead, with `targetedAction.available: false` and `writer: {exists: false, decision: "no_go"}`. Every case it can report is handled by an existing mechanism or belongs to another subsystem:

| Film state | Effect a per-film queue write would have |
| --- | --- |
| Queued and ready now | None. `queueReadyIds` already returns it; only a run processes it |
| Ready, but no run for more than 24 hours | None. The cause is the external Scheduled Task, not the film |
| Future `retryAt` | It would bypass the backoff policy (1 h doubling to at most 6 h), which is a safety rule, not a delay to remove |
| Repeated failures | None. A contract rejection (`validation_error`, `parse_error`) repeats on the same input and is fixed in the caller's output; an infrastructure failure (storage, quota, time budget, model availability, lease) is fixed where it occurs; an unrecognised kind needs investigation first |
| Not current and not queued | Overwritten: the queue is a derived projection rebuilt in full by every refresh (prediction start, next, submit and complete, EPG commit, profile update, resolver checkpoint, manual reconcile), and the next refresh adds the film on its own |
| Cold film behind hot work | It would break the hot-first priority rule |
| In flight or run active | It would race the live run |
| Index inconsistent, outside the programme and catalog | The cause is the view index or the identity subsystem |

The queue object has several writers: the prediction runner's routes, and rebuilds from the EPG commit, the EPG scan, the profile update, the resolver checkpoint and `POST /api/enrichment/queue/reconcile`. Every one of them writes conditionally on the etag it read and rebuilds on conflict, carrying forward the `retries` of the queue it last read ([queue writes](prediction-runner.md#queue-writes), [ADR 0064](../../adr/0064-prediction-queue-conditional-writes.md), Accepted 2026-10-31). A retry override stored inside the queue would still be dropped by the next rebuild, because a rebuild keeps only the records of outstanding films and derives everything else. A targeted prediction writer therefore needs a durable design of its own that `refreshPredictionQueue` honours. [ADR 0165](../../adr/0165-scoped-prediction-recovery-intent.md) (Accepted) is that design; the limb panel still offers no control.

### Scoped prediction recovery intent

**Serving `film_id`** ([ADR 0245](../../adr/0245-d1-native-predictions-film-id-ownership-computed-selection-and-retirement-of-the-queue-document.md) decision 10; the marker of migration 0109). The routes, fences, idempotency and cancel are the ones below; the differences are:

- A requested id is one canonical Film: a stored spelling (`tmdb_<n>`, a Letterboxd id) through the trusted identity bridge, or the runner's `film--…` wire id. Two spellings of one Film answer `conflict/duplicate_film`. Claims of the Film that are untrusted, conflicting or second answer `identity_conflict`.
- Admission, lane and current-ness come from the planner's inspection that selection uses. `not_admitted` is a Film outside that admitted set.
- The denied tokens are the current relational version (`generatedAt|boundFingerprintHash|tasteProfileHash`) and current fingerprint generation; the intent is owned and settled by `canonical_film_id`, and `film_id` keeps the requested spelling.
- Confirm and cancel are allowed during a live run: its results are refused (`observation_moved`) only if the intents of a Film in its manifest that it has not yet settled changed.
- The 50-Film preview and confirm stay inside D1's 1,000 queries per invocation (identity and state are read set-wise).
- There is no queue: `queue.status` is `computed`, the next batch start takes the Film into its recovery slots, and confirm answers `effect: "selected_by_batch_start"`.
- `retry_exhausted` is still refused: the intent never resets the budget, and no other writer does.
- The [prediction recovery read](admin.md#prediction-recovery-get-apiadminprediction-recovery) takes its queue facts from the computed diagnostics (`snapshot.queue.status: "computed"`) and reports an exhausted budget as cause `retry_exhausted`.


Owner-only, behind the existing Cloudflare Access application ([ADR 0165](../../adr/0165-scoped-prediction-recovery-intent.md), Accepted; [AIR-477](https://trello.com/c/WhwaXRRl)). Code: [`src/prediction-recovery-intent.js`](../../../src/prediction-recovery-intent.js) (store and pure rules), [`src/admin/prediction-recovery-intent.js`](../../../src/admin/prediction-recovery-intent.js) (routes). Migration [`0024`](../../../migrations/0024_prediction_recovery_intent.sql) was applied to production on 18 Nov 2026 ([evidence](../../evidence/d1-migration/air-478-0024-apply-2026-11-18.md)). The store is installed but contains no confirmed recovery intents; owner confirmation, canary and bulk recovery require separate GOs under [AIR-478](https://trello.com/c/IbsSCRce).

An intent denies **one exact stored version** of one film: the prediction token `generatedAt|fingerprintHash|tasteProfileHash` and, in mode `fingerprint_and_prediction`, the fingerprint token `fingerprintHash|generatedAt`. The freshness rule treats that version as not current only when the caller names the film, so the ordinary queue rebuild admits the film with its ordinary lane, priority, retry record and retry budget, and the ordinary batch v2 runner scores it. The first committed new version no longer matches the token: the intent is satisfied without a write and cannot re-score the film twice.

| Route | Effect |
| --- | --- |
| `GET /api/admin/prediction-recovery-intent/preview?films=<ids>&mode=<mode>&ttlHours=<h>` | Read only (get-only bucket, SELECTs only). `films`: 1–50 distinct stored ids, comma-separated, a set (order does not matter). `mode`: `prediction_only` (default) or `fingerprint_and_prediction`. `ttlHours`: 1–168 (default 72). Answers per-film `outcome`/`reason`, `plan`, canonical identity, `lane`, `retry`, `activeIntent`; `counts`; `schema {ready, revision}`; `authority {prediction, filmPerson}` (`authority.prediction.writes` is diagnostic only: it is neither a refusal reason nor part of the scope); `runner` lease; `queue`; `budget` (films, model calls estimate, manifests estimate, `externalCalls: 0`); `scopeHash`; `confirmable` and `refusal`. |
| `GET /api/admin/prediction-recovery-intent/cohort?id=<cohortId>` | Read only. The cohort and each film's derived status: `pending`, `satisfied`, `expired`, `settled`, `cancelled`. |
| `POST /api/admin/prediction-recovery-intent/confirm` `{films, mode, ttlHours, scopeHash, idempotencyKey}` | Needs `Cf-Access-Jwt-Assertion`, the same `Origin` and `X-IPTV-Admin-Action: prediction_recovery_intent`. A known key answers `replayed` with the stored receipt only when both the `scopeHash` and the normalized request (sorted films, mode, TTL) are the stored ones; otherwise `409 idempotency_conflict`. The scope hash covers each film's outcome, identity, denied tokens, lane and retry record, the mode, TTL, recovery revision, prediction marker `mode` and Film/Person state/generation; not the marker's `writes`, the queue generation or the runner lease. `writes` is the r2-mode gate (normally `held` in mode `d1`) and does not decide anything here; the queue generation and the lease move on every step and heartbeat. Otherwise the server re-runs the preview and requires the exact `scopeHash` (`409 stale_scope` with the fresh hash), then writes one fenced D1 batch for the eligible films only and answers `201 confirmed` with the receipt (`films`, `skipped` with reasons, `expiresAt`, `revision`). |
| `POST /api/admin/prediction-recovery-intent/cancel` `{cohortId}` | Same owner headers. Closes the cohort's still-active intents in one fenced batch; a second cancel answers `already_cancelled`. A prediction the runner already committed stays. |

Per-film outcomes, in the order they are checked:

| Outcome | Reasons |
| --- | --- |
| `blocked` | `profile_missing`, `film_unreadable`, `not_admitted` (outside the admitted set the queue rebuild uses, that is the live D1 watchlist snapshot over the completed programme plus the admitted catalog, [ADR 0186](../../adr/0186-watchlist-queue-membership-is-the-current-snapshot.md): the published programme alone does not decide, so a film that left the watchlist is admitted by its current catalog key; v1 fails closed; a stored Letterboxd id is admitted through the catalog film `tmdb_<n>` of the same trusted canonical Film, [ADR 0201](../../adr/0201-recovery-admits-stored-letterboxd-id-via-catalog-film.md)), `identity_unavailable`, `identity_absent`, `identity_retired` (a redirect), `retry_exhausted` (the budget is never reset), `token_unbindable` |
| `conflict` | `identity_conflict` (an untrusted, conflicting or second trusted claim), `identity_mismatch` (the stored typed id is not the Film's trusted claim; no title/year matching), `pointer_absent`, `pointer_mismatch` (the D1 pointer or fingerprint is not the version just read), `active_intent` |
| `unchanged` | `prediction_absent`, `not_current`: the ordinary rule already queues the film |
| `eligible` | the version is current, bound and still the D1 pointer |

Ledger:

| Consumer | Authority | Before-image | Intent | Effect | Refusal |
| --- | --- | --- | --- | --- | --- |
| The freshness rule (queue rebuild, batch selection, batch and dry-run submit, held and staged items, diagnostics) | D1 `prediction_recovery_*`, read only while the prediction marker is `d1` | The denied tokens are the before-image: the pointer, the fingerprint, `prediction_lineage` and every R2 body are never touched | One row per film per cohort, `active` until cancelled, settled by a later confirmation, or past `expires_at` | The film is outstanding at the next ordinary rebuild (`queue.recoveryRevision` changes the advance gate) and is scored by the ordinary runner; the first new version satisfies the intent | `stale_scope`, `idempotency_conflict`, `recovery_schema_not_ready`, `prediction_domain_not_d1`, `recovery_scope_empty`, `recovery_cas` (a moved token, a concurrent confirmation, the 300 active-intent cap), `recovery_not_open`, `owner_required`, `recovery_unavailable` |
