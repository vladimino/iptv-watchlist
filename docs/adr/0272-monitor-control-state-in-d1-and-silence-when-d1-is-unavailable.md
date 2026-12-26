# ADR 0272: The Monitor keeps only its control state in D1, derives everything else, and stays silent when D1 is unavailable

**Status:** Accepted  
**Original decision date:** 2026-12-22 (Product Owner acceptance of the record, including the decisions listed below)  
**Recorded at:** 2026-12-22  
**Approval source:** [Product Owner decision of 2026-12-22, recorded by the Controller](https://github.com/vladimino/iptv-watchlist/pull/1925#issuecomment-7965601857) (ADR 0272 accepted, including the footer change of decision 7; design only)  
**Related work:** [AIR-869](https://trello.com/c/eyYLuDDN); [ADR 0095](0095-cloudflare-native-production-monitor.md); [ADR 0237](0237-d1-native-target-architecture.md); [AIR-951](https://trello.com/c/8afyVxpR) (overlapping Letterboxd monitoring work)  
**Supersedes:** None yet. It amends the records in [Dispositions](#dispositions); ADR 0095 decision 6 is superseded when the cutover is delivered.  
**Superseded by:** None  
**Amended by ADR 0310:** [ADR 0310](0310-monitor-repeats-a-failed-hourly-tick-within-the-hour.md) (Accepted 2026-12-26; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/2362#issuecomment-8098597288)): decisions 3 and 4; a tick that did not complete is repeated within the same hour, so the dead-man ping may come from a repeat and one failed tick no longer raises DOWN.

Design only. Nothing here is implemented, applied or activated.

## Context

`src/monitor.js` keeps one mutable R2 document, `monitor/state.json`, rewritten by compare-and-swap. It mixes stream snapshots and facts, open alerts, the outbox, delivery holds, domain clocks, the test cooldown and two poster markers. Confirmed in code:

- A corrupt or unknown-version document reads as empty and is overwritten, so open incidents and undelivered messages are lost silently.
- The claim orders commits but is not a send lease: a tick that reads a claimed outbox sends it again, and a `test` between claim and settle fails the settlement, so delivered messages repeat.
- The footer reads the same document for the prediction clock, the Producer clock and the poster markers.

## Owner decisions

1. When D1 is unavailable the Monitor stays silent and relies on the external dead-man check. There is no D1-independent alert.
2. Only open incidents and undelivered messages are kept. An incident is deleted after its recovery is delivered. There is no incident history.

Controller defaults, not owner decisions: open incidents and the outbox are imported once at cutover, so nothing is re-alerted or lost; `GET /api/monitor/status` keeps per-stream state and issues and stops storing per-stream facts.

## Decision

### 1. Derived or persisted

| Today in the document | Target |
| --- | --- |
| `streams[].facts`, `eventPublication`, `mode`, `updatedAt`, `outbox[].after`, `predictions.pendingCount`, `predictions.processedTotal` | Not stored. Read from the owning records on each tick, or not read by anyone |
| `epgSeen` (first time a generation was seen) | Derived: the completed run record when it names the published run, else `published_epg_generation.published_at`; when neither exists the time is unknown and EPG reads `epg_unreadable`, never "now" |
| `streams[].stream`, `state`, issue `key`, `severity`, `critical`; `overall` | A bounded status projection of the last tick on the control row (one entry per stream, no facts), owned by the tick |
| `alerts.issues`, `outbox` | One incident row per issue key, with its single pending message folded in |
| `predictions.progressAt`, `progressBasis`, `unknownSince`; `discovery.unknownSince`; the `canonicalProducer` clock | Persisted on the control row. They are observations that no authoritative record can rebuild (bounded run history, ADR 0210) |
| `legacy.ratings.supersededBy` | Persisted as one flag: it is the last **confirmed** Letterboxd selection, kept while the current one cannot be read |
| `holdUntil`, `lastDeliveryFailure`, `cancelledUndelivered`, `lastTestAt`, `heartbeatAt` | Persisted on the control row |
| `catalogPostersBaselineAt`, `catalogPostersSeenAt` | Not recreated (decision 7) |

Unknown, stale and incomplete stay derived verdicts of `MonitorPolicy`: an unreadable source raises `<stream>_unreadable`, a split or progress time that cannot be proven is `delayed`, a stale Producer clock reads `unconfirmed` in the footer, and partial coverage stays `partial`. None of them becomes a stored fact. The Monitor still writes no domain record and gains no authority over any.

### 2. Control state

Two tables, defined by a later schema-only migration (no number reserved; exact DDL belongs to that card):

- `monitor_control`: one row, inserted by the schema migration itself with `imported_at` and `import_source` empty. Contract version, the two import fields, lease token and expiry, the status projection, the clocks and flags above, delivery hold and last failure, test stamp, cancelled counter, queue sequence, `heartbeat_at`.
- `monitor_incident`: primary key is the issue key. Phase `open` or `recovering`; the current alert accounting (`first_seen_at`, `seen`, `send_count`, `last_sent_at`, `send_day`, `sends_today`, severity, critical, stream, typed metrics and their time); and at most one pending message (stable id, kind, the fields `MonitorMessage` renders, queue position).

Typed metrics, the Producer clock and the status projection may be small JSON values with a validated shape and size bound. The R2 document is not copied into D1.

One row per key is enough because at most one message per key is ever pending: a newer alert, reminder or escalation replaces it in place and keeps its id; a recovery replaces it (the replaced reminder is counted as cancelled); a recurrence before the recovery is delivered turns the row back into a fresh `open` incident and drops the recovery, as today.

A row is deleted when its recovery is delivered, when its issue clears before any delivery (counted in `cancelled_undelivered`), or when its key is retired by a change of authority. An undelivered message is kept until delivered. Nothing else is retained.

**Seeded once, never by the runtime.** The row exists from the schema apply (N2), before any runtime reads it, so a missing row is always a lost row. Restoring it is a separately approved repair, never automatic; while the R2 document is still read (until retirement), the repair also sets `import_source` to the document's import mark, and accepts an empty start if the incidents are lost too.

**Invalid state fails closed.** A missing control row, an unknown contract version or a row that does not validate means: write nothing, send nothing, send no dead-man ping, log one fixed code. A row is never treated as absent or overwritten.

### 3. One tick, one holder, replay

```mermaid
sequenceDiagram
    participant T as Hourly tick
    participant D as D1 Monitor tables
    participant S as Domain records
    participant X as Alert transport
    participant H as Dead-man service
    T->>D: Take the lease (conditional update)
    alt D1 fails, state invalid or lease held
        T--xH: No ping, no send
    else lease taken
        T->>S: Bounded reads
        T->>D: Commit incidents, messages and clocks (one batch, fenced by the lease)
        opt commit succeeded and no delivery hold
            T->>X: Send up to 5 pending messages
            T->>D: Settle by message id (fenced)
        end
        T->>D: Release the lease
        T->>H: Ping only if every state read and write succeeded
    end
```

- The lease lasts longer than the slowest tick (10 minutes against at most five 10-second sends plus reads) and shorter than the cron period. Every write carries its token, so an expired holder changes nothing. It is one column, not a scheduler.
- A delivery hold only moves forward: settlement and `test` write the later of the stored and the new `hold_until`, and neither clears a hold that has not expired. A tick therefore cannot erase a 429 hold that a concurrent test set.
- Delivery stays at-least-once. A crash or failed settlement after the transport accepted a message repeats it on a later tick with the same id. Alert accounting still moves only on successful delivery.
- `POST /api/monitor/test` changes only the test stamp and the delivery hold, each by a conditional update. It takes no lease and cannot make a tick repeat a message. It refuses when D1 is unavailable or the import has not happened.
- Alert policy, thresholds, the 6-hour reminder, the daily cap of 8 per issue, the per-tick budget of 5, the stop after 2 failures, the 429 hold, transports and message text are unchanged. There is no automatic recovery.

### 4. D1 outage

"Unavailable" means the tick could not read or write its own state, including a failed settlement. Then it raises no alert through any other path and **does not ping** the dead-man URL. Messages wait in D1. The footer treats both stored clocks as unreadable, and the status answers `stored: false` with `unavailable: true`.

If only a domain's D1 read fails while the Monitor's state works, today's behaviour stays: that stream raises `<stream>_unreadable` and the ping is sent.

The external service is therefore the only signal for a D1 outage. The owner observed that it works: the check «IPTV Watchlist - Monitor Heartbeat», period 1 hour, reported DOWN on 16 December 2026 after the `MONITOR` flag was turned off (owner's Telegram screenshot, shown on 2026-12-22). Its grace value is unknown. With a short grace, one tick that withholds the ping (one transient D1 error) raises DOWN; that is accepted noise or a grace setting for the owner, not a code change. A broken Telegram or webhook channel with a healthy D1 remains invisible to it, as today.

### 5. Reads and cost

Per tick: one control row, at most one row per issue key (a few tens, bounded by the closed key set), and a small number of conditional writes. The domain reads are unchanged except that EPG also reads the publication time by primary key. The footer and the status replace one R2 get with indexed D1 reads; neither writes.

`GET /api/monitor/status` keeps `mode`, `stored`, `readAt`, `heartbeatAt`, `heartbeatAgeMs`, `overall`, `streams[]` (`stream`, `state`, `issues`), `openIssues[]`, `outbox`, `outboxOldestAt`, `cancelledUndelivered`, delivery fields and `deadman`. It drops `streams[].facts` and `eventPublication`.

### 6. Cutover, old writers and rollback

The cutover is the deployment of the D1 runtime, so it needs the applied schema and the owner's explicit GO. There is no dual write and no fallback to R2.

The import leaves an **import mark** in R2: an empty version 1 document that keeps the two poster markers and names the source it replaced (`import_source`: that object's ETag, or `absent`). Until retirement, every tick reads the object first, under the lease, and the object alone decides:

| R2 object | Action |
| --- | --- |
| Valid document without the mark (first cutover, or written since by an older Worker) | Import it |
| The mark, equal to the stored `import_source` | Never import. Set `imported_at` if a crash left it empty |
| The mark, but `import_source` is empty or different | Fail closed |
| No object | First cutover: import as empty. Already imported: keep D1 |
| Corrupt, unknown version, or two messages for one key | Fail closed: nothing written, sent or pinged |

An import is:

1. In one batch, **replace** all incidents, messages (same ids and order), clocks, flag, hold, counters and test stamp with the document's, store `import_source` and clear `imported_at`. `needs_owner` is normalized as in ADR 0206. A queued alert with no open incident is counted as cancelled.
2. Write the mark, conditionally on that ETag (or on absence). If refused, the older writer moved: read again and repeat.
3. Set `imported_at`. No message is sent before this.

A crash after step 1 repeats it from the unchanged document; a crash after step 2 finds the mark and only finishes. The mark is never imported, so it cannot wipe incidents, and nothing has been sent from D1 before `imported_at`, so repeating cannot resurrect a delivered message.

The mark also excludes the old writer's stale state: an old tick still in flight loses its compare-and-swap, and a rolled-back Worker cannot resend old messages or recoveries. Rollback is **not** state-preserving: an older Worker starts with no incidents, re-alerts what is still wrong after its normal confirmation, sends no recovery for what cleared meanwhile and cannot see messages pending in D1. **Roll-forward re-imports:** the older Worker's tick writes a document without the mark, so the first D1 tick replaces the stale D1 state with it, keeping that Worker's own delivery accounting, and sends nothing from the old rows. Until that tick, status and footer show the old D1 rows. Setting `MONITOR=off` stops the tick and the ping, so the dead-man service reports it. The cutover card keeps one operator copy of the pre-cutover object until retirement.

**After N5, rolling back to a pre-D1 Worker is forbidden.** The import and the R2 read are gone by then, so that Worker would write a document nobody imports, and rolling forward again would reuse stale D1 rows. Rollback after N5 goes only to a D1 runtime.

Deploy overlap can repeat at most a message the old tick sent but could not settle.

### 7. Poster footer row

Without the two markers, an absent weekly checkpoint reads `lost` while the Monitor is on, and `unknown` while it is off; the first-run `grace` state is removed. The weekly cron is live, so the grace has served its purpose. The Product Owner accepted this change (approval source above). The cutover requires a valid checkpoint read back beforehand. The Monitor's own poster stream (D1 coverage) does not change.

## Dispositions

| Record | Disposition |
| --- | --- |
| [0095](0095-cloudflare-native-production-monitor.md) | **Amend** 2 and 5 (state in D1, lease, settle by id), 8 (ping only after all state operations succeeded). **Supersede** 6 (one R2 document). **Retain** 1, 3, 4, 7, 9 |
| [0097](0097-monitor-telegram-bot-api-transport.md) | **Amend** decision 6 (the hold lives on the control row). **Retain** the rest |
| [0182](0182-prediction-progress-policy-shared-by-footer-and-monitor.md) | **Amend** decision 3 (where `progressAt` and `unknownSince` are stored). **Retain** the rule |
| [0206](0206-monitor-four-states-one-reminder-interval.md) | **Amend** decision 8 (mapping applies at import; the read-side mapping retires with R2). **Retain** the rest |
| [0210](0210-prediction-no-progress-verdict-survives-live-runs.md) | **Amend** decision 3 (stored clock location). **Retain** the rest; the incident baseline stays on the incident |
| [0212](0212-monitor-telegram-text-in-short-blocks.md) | **Retain** |
| [0237](0237-d1-native-target-architecture.md) | **Retain**; this delivers its decision 8 disposition of monitor state under INV-13 |
| [0179](0179-weekly-automatic-catalog-poster-retry.md) | **Amend** the activation markers and predicates 1a and 4 (decision 7) |
| [0208](0208-producer-outcome-events-delivery-store.md) | **Amend** decision 7: `outcomeDelivery` is no longer stored or returned by the Monitor status |
| [0230](0230-events-publication-index-in-d1.md) | **Amend** the Monitor fact of its monitoring slice the same way; the index is read from D1 |
| [0244](0244-universal-film-enrichment-lifecycle-and-receipt-measured-provenance-accounting.md) | **Retain**; only its note that the poster markers stay in the document ends here |
| [0238](0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md), [0240](0240-events-are-d1-owned-relational-facts.md), [0186](0186-letterboxd-sync-and-independent-watchlist-authority.md) | **Retain**: producer recovery, Event publication and Letterboxd authority are not changed |

## Delivery graph

```mermaid
flowchart TD
    N1["N1: schema-only migration, numbered by the owner"]
    N2["N2: apply to production, owner GO"]
    N3["N3: D1 runtime, import, status and footer readers, owner GO to merge"]
    N4["N4: natural production verification"]
    N5["N5: remove import and R2 code, delete the object and copy, owner GO"]
    N1 --> N2 --> N3 --> N4 --> N5
```

N1 and N2 follow the [global schema delivery gate](../process/agent-workflow.md#global-d1-schema-delivery-from-migration-0068), including its real predecessor in the chain. N3 is one change: a state store split between R2 and D1 would be a dual authority. AIR-951 is not a prerequisite; whichever lands second rebases and keeps the other's issue keys.

## Acceptance matrix

| # | Scenario | Required result | Proof |
| --- | --- | --- | --- |
| A1 | Lease, read, commit or settle fails (each in turn) | No ping; no send unless the commit had succeeded | Offline fault injection |
| A2 | Roll forward after a rollback that opened, delivered and cleared incidents | D1 replaced by the older Worker's document; no send from stale rows, no duplicate alert | Offline with the old runtime as fixture |
| A3 | Missing control row, unknown version, invalid row | No write, send or ping; rows unchanged | Offline |
| A4 | Two concurrent ticks; expired holder writes late | One sends; the late writes change nothing | Offline on D1 stand-in |
| A5 | `test` between claim and settle, including a 429 answer; two concurrent tests | No repeated incident message; the hold survives settlement; one test sent | Offline |
| A6 | Crash after send, before settle | Same id resent; accounting once | Offline |
| A7 | Same fact and clock sequence on old and new runtime | Same messages, ids, times, cooldowns and caps | Differential replay with the old runtime as fixture |
| A8 | Recovery delivered; cleared before delivery; recurrence; retired key | Rows deleted or reopened as in decision 2 | Offline |
| A9 | Import of open, pending, held, `needs_owner` and empty documents; crash after each step | Nothing re-alerted or lost; the mark is never imported; no send before `imported_at` | Offline |
| A10 | Import of corrupt or unknown-version document | Stops, object unchanged, no ping | Offline |
| A11 | Old tick in flight and a rolled-back runtime | Old write refused or starts empty; no stale resend | Offline |
| A12 | Status and footer: normal, before import, D1 down | Specified fields; no write; D1 down is never healthy | Offline, footer visual QA |
| A13 | EPG publication time from run record, D1, neither | As decision 1 | Offline |
| A14 | Poster checkpoint absent, Monitor on and off | `lost`, `unknown` | Offline |
| A15 | Query plans and statement counts per tick and footer read | Primary key or bounded reads, no scan of a domain table | Offline |
| A16 | Natural ticks after cutover | Open issues and outbox match the pre-cutover read; fresh heartbeat; ping received | N4, read-only |
| A17 | After N5 | No code reads or writes `monitor/state.json`; object deleted | Search and owner-approved operation |

## Alternatives considered

- **A D1-independent alert or an R2 fallback when D1 is down.** Keeps today's ability to alert during a D1 outage; rejected by owner decision 1.
- **Incident history.** Rejected by owner decision 2.
- **Separate outbox table.** Not needed: at most one pending message per key.
- **The document as one D1 value.** Moves the same coupling and silent-loss risk; excluded by the card.

## Consequences

- D1 outages and invalid state become silent on the alert channel; detection depends on a third-party service.
- The tables are small and the policy stays pure; concurrent repeats close.
- Status loses per-stream facts; a diagnosis reads the owning domain's status.
- One new migration, and one temporary import path removed in N5.

## Recovery and migration boundary

This record authorizes no migration, apply, deployment, flag, secret, dead-man test, R2 write or delete. Schema and data are not reverted by a code rollback (decision 6).

## Evidence

- **Original decision:** [AIR-869](https://trello.com/c/eyYLuDDN)
- **Implementation:** N1 migration 0094 (applied to production 23 December 2026); N3 runtime [AIR-1017](https://trello.com/c/hpkolO0I) (in effect from its deployment); N5 AIR-1019 ([PR #2101](https://github.com/vladimino/iptv-watchlist/pull/2101), merged as `07dfb52`; `monitor/state.json` deleted on 24 December 2026 after a successful tick).
- **Dated verification:** dead-man alert on a missed ping, owner-observed 16 December 2026 (decision 4); current behaviour read from `main` at `22f8c8a`
- **Uncertainty:** the dead-man service's grace value; the content of the production document; that every published EPG generation has `published_at`; D1 behaviour under partial outage.

## Follow-ups

Implementation cards for N1 to N5 are registered after acceptance.
