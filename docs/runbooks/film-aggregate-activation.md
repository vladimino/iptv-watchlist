# FilmAggregateV1 internal route: pre-activation gates, activation plan, smoke, stop conditions and rollback (dormant; every live step needs its own owner GO)

Applies to [AIR-648](https://trello.com/c/zh0cfDWK). This page is a **plan and a checklist**. It authorizes nothing: not an apply, an activation, a route, a flag, a Scheduled Task, a live call of the aggregate, or an Access change ([authorization L0-L3](../process/authorization-and-escalation.md)). The route contract is [FilmAggregateV1](../reference/api/film-aggregate.md); the decision is [ADR 0216](../adr/0216-canonical-film-lifecycle-and-unified-read-contract.md); the readiness derivation is [ADR 0218](../adr/0218-film-lifecycle-dimensions-revision.md). **Present state is read live, never from this page or from a dated evidence page.**

## Scope: one activation, the full AIR-648 scope

AIR-648 activates the aggregate **together with stage 5 readiness** (`readFilmReadiness` / `deriveReadiness`, ADR 0218), served from the prediction domain's own verdict and trusted registry token, inside the same request budget. There is no aggregate-only activation and no route without a trusted reader: the trusted reader binding below is a **mandatory predecessor** (a reviewed offline change), not an option. The activation itself is then one read-only route registration plus its owner GO.

Delivered dormant today (scoped into the Worker bundle by `scopedFilmAggregate()`, unrouted, called by nothing): the Worker-compatible SHA-256, the typed resolver, the aggregate sections with the owner-evidence gate, the multi-alias history, the readiness derivation, the prediction-evidence reader (`beginPredictionEvidence` / `finishPredictionEvidence`, taking a `predictionReader`) and the composition `readFilmReadiness(env, input, {predictionReader})`. **The dormant handler `handleFilmAggregateRequest` calls `readFilmAggregate`, not the readiness wrapper**, so the predecessor must also change the entrypoint.

### Mandatory predecessor: the trusted `predictionReader` and the entrypoint (offline, reviewed, no route)

What the reader needs, and where it comes from in the Worker (`src/enrichment.js`, a plain script of the Worker scope, not importable offline):

| Needed by `predictionReader` | Source | Notes |
| --- | --- | --- |
| `registryToken()` | `(await fingerprintRegistryDigests()).registry` (it returns a Promise; the digest of the code constant `FINGERPRINT_TRANSITIONS`) | computed once per isolate and fixed for that isolate's lifetime: a single in-flight request never switches isolate between its two captures, so the A/B comparison guards the binding against drift (a wrapper that returns another token), not against a deploy |
| `verdictOf({pointer, fingerprint, genres, profile})` | the pure `predictionTransitionCompatibility(prediction, fingerprint, {genres}, profile, FINGERPRINT_TRANSITIONS, fingerprintTarget(), modes, transitionOptions)` with `modes = {fingerprint: PREDICTION_FINGERPRINT_MODE, prompt: PREDICTION_FINGERPRINT_MODE, profile: PREDICTION_PROFILE_MODE}` and `transitionOptions = fingerprintEvaluatorOptions(digest)`, the digest lookup being the registry digests plus the profile lineage digests of the profile the reader captured | the same rule `predictionFreshness(env, profile).work` composes; **`predictionFreshness` itself is not used**, because it also reads the recovery overlay (`predictionRecoveryOverlay(env)`, D1 statements outside the budget) |

Decisions that the predecessor's review makes explicit (no new owner architecture decision, no ADR change): (1) the verdict is the compatibility verdict only; the owner-confirmed recovery overlay that the queue consumers apply is **not** part of readiness, and if it were wanted its statements would have to be paid from the same budget (they are not free); (2) the profile the verdict judges is the profile the capture read (version, hash, lineage), never a second read; (3) the digest function is the Worker's own, so `declarationSha256` approvals verify as they do for the queue.

The entrypoint: the handler calls `readFilmReadiness(env, id, {predictionReader})` and serves the unchanged aggregate body plus the readiness object as a sibling of the sections, on this internal route only (a public consumer never sees it, and no stored dimension changes). The [reference](../reference/api/film-aggregate.md) is amended in the same change. The predecessor's tests run the **real built bundle** with the real `enrichment.js` scope, not stand-ins for the registry and the verdict, and prove: P3 to P6 against the offline verdicts, a move between the two captures, a registry token that differs between the two captures (a binding that drifts), the budget (40 shared, 2 for the evidence) and no write.

## Authorization packs (two, separate)

1. **Read GO for the preflight** (this page's gates G1 to G3): names the statements (the operator's plan), the row ceiling (`--rows`), the credentials path, how the report is recorded and where it is kept. It is an L0-style read-only observation, but it is a production read and is named by the owner or in an owner message. It authorizes nothing else, and a `pass` does not authorize the activation.
2. **Activation GO**: names the exact commit, the deployed version, the route and Access path (below), the smoke cases, the statement-count method, the stop conditions and the rollback; it restates the facts it relies on.

## Gates before the activation GO (each read live, on the day)

| # | Gate | How it is proved | A failure |
| --- | --- | --- | --- |
| G0 | `main`, the deployed Worker version and the commit the GO names agree | Git blob of the activation change; the deployment record ([deployment runbook](deployment.md)); the schema version the **GO names** is what the live contract is compared to, **not** the repository's migration head (later dormant migrations may be unapplied; they are neither required nor forbidden here) | stop |
| G1 | The migration chain the aggregate needs is applied | the preflight below, **by object, not by the version integer alone**: `schema_contract` one row at the named version; and the objects of the chain in the table below, with the exact definition of the two indexes | stop; an apply is its own operation and GO under the [window runbook](d1-migration-window-v38-v54.md), never part of the activation |
| G2 | What each section serves, and what degrades | the preflight's markers and pointers, read against the table below | route-level items stop; section-level items are observations the owner accepts in the GO |
| G3 | The size-only G1 evidence of the fact records | the preflight: records, maximum parts and bytes, records over **8 parts / 480 000 bytes**, records with more than one etag, the link index against **40 parts / 2.4 MB**, measured in SQL in one statement over a bounded slice | an over-cap record reads as `discovery_cap` (coverage `incomplete`, never a wrong answer): an observation for the owner; a range the measure cannot cover within the ceiling is a blocker (raise `--rows` within its ceiling or reconsider) |
| G4 | The migration window preserved what the evidence says it preserved | see "What the window evidence does and does not cover" | explained before the GO; today's counts never replace a missing before/after |
| G5 | No retirement depends on the activation (AIR-666 stage 5 switch) | the stage 5 switch evidence documented for AIR-666 before any production retirement | AIR-666 does not proceed |

### G1: the chain, by object (the exact text of every file was verified by the window operator against the pinned reference; the activation reads back presence, plus the exact two indexes)

| Migration | What the aggregate or its evidence relies on | Readback |
| --- | --- | --- |
| 0039 | the receipt `operation_key` column, the partial unique index `canonical_write_receipt_operation_unresolved`, the lookup index `canonical_write_receipt_operation_history` and the trigger `canonical_write_receipt_operation_key_immutable` | presence by name (the column from the table definition) |
| 0040 | `tmdb_retirement_decision_movie ON tmdb_retirement_decision (movie_id)`: the identity resolver reads retirements by movie id | **exact** definition: non-unique, non-partial, one column |
| 0041 | the table `film_identity_evidence` | presence |
| 0042 | the tables `identity_evidence_writer` and `identity_evidence_writer_change`, the unique index `identity_evidence_writer_change_writer` | presence |
| 0043 | `film_redirect_by_target ON film_redirect (to_film_id)`: the display section's owner ancestry walks redirects backwards | **exact** definition |

The reuse of evidence is explicit: the chain's apply, its per-file readbacks and the preserved tables are the [AIR-603 window evidence](../evidence/d1-migration/air-603-window-apply-2026-11-28.md) (and the ECM evidence of [AIR-638](https://trello.com/c/JyQ3UkbR) for 0042). The preflight does not re-prove them; it proves the **current** objects the aggregate depends on exist now. `EXPLAIN QUERY PLAN` of the scoped statements is not available over the preflight's read-only transport; see "The plans" below.

### G2: markers, pointers and what a section does without them (never a route refusal)

A route-level refusal is only the identity gate (`400`, `404`, `409`, `410`, `503 unavailable|identity_moved`) and `405`. Everything below degrades **one section inside a `200` answer** (`unavailable` or `unknown`, never a negative, `held` included) and is reported by the preflight as an observation that needs the owner's disposition; the Film/Person marker is the only marker that is a route blocker. The rules below are the **runtime rules of `src/film-aggregate.js`**, not new ones; where the preflight reports something the runtime does not gate on, it says so.

| State read | What the runtime section does with it | Preflight observation |
| --- | --- | --- |
| Film/Person marker (the aggregate's own `readMarker`) | `open` serves identity; anything else makes identity `unavailable` for every request | **route blocker** `film_person_marker_not_open` |
| ratings marker | `d1` and `open`: otherwise `personal` and the ratings coverage are `unavailable` and the storage-id sections state no negative | `section_degraded:personal:marker_not_served` |
| prediction marker | the `predictions` section needs `mode d1` (it reads `mode` and `generation`, **not** `writes`): a held marker still serves `predictions`. The readiness evidence additionally needs writes `open`, so a held marker makes `predictionReady` P1 `unknown` | `section_degraded:predictions:marker_not_served` (mode not `d1`); **`readiness_unproven:prediction_marker_held`** or `readiness_unproven:prediction_not_authoritative` |
| owner-review marker | `d1`, writes `open` or `held`, and every consumed row at the marker generation and valid JSON; otherwise the title is `unknown` with a typed reason and a lower tier is never reported without proof | `section_degraded:display_title:marker_not_served` |
| published EPG marker | the `availability` section needs the marker at `d1`/`open` **and a programme run id**; it reads the show rows of that run, **not** the generation table | `section_degraded:availability:marker_not_served` or `...:no_published_generation`; the generation **row** is a consistency fact, `consistency:published_generation_row_absent_not_read_by_the_section`, for the owner's disposition, not proof that the runtime degrades |
| Watchlist source marker | a membership is stated only for source `d1` with writes `open`: `epg` mode is `source_epg_mode`, a held source is `source_held` (an `unknown` membership, never a negative) | `section_degraded:watchlist:source_epg_mode` / `source_held` |
| Watchlist current pointer and snapshot | a membership needs a **complete** current snapshot: a snapshot id, a version above 0 and the snapshot's member count equal to the pointer's film count (`snapshot_incomplete` otherwise). A **negative** additionally needs no unresolved listed ids (an unresolved admission or handoff among the snapshot's members) and no alias overflow | `watchlist_membership_unproven:snapshot_incomplete`; `watchlist_negative_unproven:unresolved_listed_ids` |
| Watchlist effects drain | `effects_drained_version` below the version is **lag**: the section reports `lag: true`; it is **never** a gate on a membership or a negative (the existing route does not require drained effects) | `watchlist_projection_lag` (a number, not a verdict) |
| Watchlist projection authority | read as a value (mode `producer` or `sync`, generation, baseline version); the section reports a projection `unknown` when it is unavailable | reported only |
| the active prediction profile | exactly one, with a legacy (`NULL`) or array-of-objects lineage, or the readiness evidence is not certified (P3, P5 and P6 stay `unknown`) | `readiness_unproven:active_profile_not_single` / `active_profile_lineage_unreadable` |

The compared capture keeps the **actual safe numbers** (the Watchlist version, film count, member count, drained version and lag, the authority generations, the profile version) and **digests of the identities** that must not be printed (the Watchlist snapshot id, the published programme run id, the profile with its lineage). A different snapshot, run or lineage between the two captures is movement. Nothing here changes a contract: if the owner wanted drained effects as a gate on membership, or the generation row as a gate on availability, that would be a contract change and its own decision (neither is proposed).

### The read-only preflight (a production read; named by the Read GO)

```bash
node scripts/film-aggregate-activation-preflight-production.mjs --expect-version <the version the GO names> [--rows <cap>]
```

Credentials are the owner's `D1_BACKFILL_ACCOUNT_ID` and `D1_BACKFILL_API_TOKEN` ([credentials skill](../../.claude/skills/iptv-credentials/SKILL.md)), behind a proxy with `NODE_USE_ENV_PROXY=1`. The target is pinned to the production account and database and its identity is read back before the first statement.

- **Strict reads.** Each statement is one request whose answer must be exactly one successful statement result with a result array and real accounting (`rows_read` a non-negative integer, `rows_written` exactly 0). A missing, extra, malformed or unaccounted answer, a missing singleton row, a number that is not a non-negative safe integer or an unknown enumeration is a **controlled failure of the run (exit 2)**, never an empty table, never a zero and never a pass. A valid answer that says "empty" (an empty record range) is a real result.
- **Bounded work, enforced at the read.** Every statement is reserved against a ledger before it is sent (a **declared input estimate**, checked against the run's request and rows ceilings before the request), is `LIMIT`ed or range-bounded in SQL to its cap + 1, and its **actual D1 accounting** (`rows_read` as the endpoint reports it) is settled against its reservation after the response. Settlement **detects** an excessive scan and stops the run; it cannot **prevent** one. What bounds a scan is the SQL (the primary-key range and the `LIMIT`), asserted offline on the real schema (the plans of the preflight's own statements). The report keeps the reserved ceiling and the actual accounting apart. The **per-run envelope** is derived from the plan and printed in the report: **2 captures of 26 `SELECT` requests (52) plus the one `describe` GET that reads the database identity: 53 requests in all** (both are reported, as `selectRequests`, `describeRequests` and `totalRequests`); reserved rows read at most the sum of the declared per-statement reservations (about 2.6 million at the default `--rows 200000`: the fact-record slice and the bounded counts of up to 100 000 rows dominate; a real run is far below it). It is a ceiling for one run of the operator, **not a product cap and not the 40-statement runtime budget of the route**; observed `requests` and `rows_read` are recorded against it. Raising `--rows` (ceiling 1 000 000) is a decision the Read GO states.
- **The G1 measure.** One statement over a bounded cap + 1 slice of the fact-record key range, so the part count, the per-record sizes and the verdict are one snapshot; the sizes are computed in SQL and no key, body or etag is returned. The typed figures must also be consistent with each other and with the slice (parts without records, records above the parts, a maximum above its total, more flagged records than records are a malformed answer, not an empty range). A slice that does not fit the cap is `over_cap` and is never reported partially. **The link index** is measured over a cap + 1 prefix only: over its cap the report says over cap and carries **no** byte, part or etag total (they would describe a prefix, not the document). The ratings marker is read before and after the measure.
- **The Film/Person marker.** The aggregate's own `readMarker` is used unchanged, but it coerces raw fields with `Number` and takes the first row of a singleton, so the raw rows of its three statements are validated at this operator's binding **before** it sees them: exact cardinality, closed enumerations, non-negative safe integers, and consistency between a row count and its fields (a `generation` that is null, false, a numeric string or a second row is a controlled failure, never an open marker). A genuinely missing authority row (zero rows, null fields) is still a route blocker.
- **Two captures** are taken and compared (the digest of the actual profile and lineage included). Equal captures are **observed equality, not an atomic proof** that nothing moved; the report says so.
- **The report** holds counts, states, booleans, reasons and digests only: never a Film id, lid, movie id, fact key, rating, document body, or any text taken from the database or the command line. Exit code 0 is `pass`, 1 is `stop` (typed route-level blockers), 2 is a controlled failure.

### What the window evidence does and does not cover (G4)

The [AIR-603 record](../evidence/d1-migration/air-603-window-apply-2026-11-28.md) states the chain, the per-file commits and readbacks, and unchanged counts for `film`, `film_metadata`, `film_external_id` and `canonical_write_receipt` (the three retired tables at 0 rows are separate). **It records no before/after count for `tmdb_retirement_decision` or `film_redirect`.** The preflight reports bounded counts for six tables (`film`, `film_metadata`, `film_external_id`, `canonical_write_receipt`, `tmdb_retirement_decision`, `film_redirect`), but only the first four are marked as covered by window evidence; for the rest the report states a **new baseline for the activation window, not proof of preservation across the migration window**, and the GO records that limitation explicitly. Today's counts cannot substitute for a missing before or after.

### The plans (EXPLAIN is a separately authorized observation)

The preflight cannot run `EXPLAIN QUERY PLAN` (its transport refuses anything that is not a single `SELECT`). The plans of every aggregate and readiness statement are asserted offline on the real schema. Where the owner separately approves a narrowly scoped, read-only `EXPLAIN QUERY PLAN` path (a `SELECT`-only query, not a write), the two plans that matter in production are: the redirect walk `SELECT from_id FROM film_redirect WHERE to_film_id IN (SELECT value FROM json_each('["film:x"]'))` (expected `SEARCH film_redirect USING COVERING INDEX film_redirect_by_target`) and the retirement read `SELECT seq FROM tmdb_retirement_decision WHERE movie_id IN (SELECT value FROM json_each('["1"]'))` (expected a `SEARCH` by `tmdb_retirement_decision_movie`). That path is its own approved addition to the operator and is named in the Read GO if wanted; until then the live exact index definitions are the evidence.

## Bounds the activation inherits (no new cap, no new ceiling)

- **Statements:** one request is at most **40** D1 statements shared by the identity reads, the reserved final fence, every section and the readiness evidence (exactly **2** of them, reserved before the sections, the second capture after every section read). A section that cannot be paid is `unavailable` / `budget_exceeded`; the identity fence still runs. This runtime budget is a different quantity from the operator's per-run envelope above.
- **Rows and bytes:** every list a statement returns is capped inside the statement; ratings documents are measured and returned in one snapshot only within 40 parts / 2.4 MB (link index) and 8 parts / 480 000 bytes (a fact record).
- **Aliases:** at most 8 per scheme; with more, nothing past the cap is read and the readiness evidence is never certified.
- **Latency:** observed and recorded at the smoke, not a threshold (a threshold needs a demonstrated problem and owner approval, [AGENTS.md](../../AGENTS.md)).

### Error semantics (the actual handler)

`GET` or `HEAD` with exactly one `id`: `200` for `found` and `redirected` (all sections, plus the readiness object once the predecessor lands); `400 invalid`, `404 absent`, `409 conflict|unverified|cycle`, `410 retired`, `503 unavailable|identity_moved` carry `contract` and `identity` only. **Several or no `id`:** `400` with `{contract, identity: {verdict: "invalid", reason: "not_a_typed_id"}}` (identity-only). **Any other method:** `405` with `allow: GET, HEAD` and the body `{"error":"method_not_allowed"}` (an **error body, not identity-only**; nothing is read). `cache-control: no-store` on every answer.

## Access, consumers and the unauthorized-rejection checks

- **Path.** The route lives in the Worker `iptv`, behind the Worker-wide Cloudflare Access policy (owner only). The Worker verifies a signed Access JWT itself **only on `/mcp`**; the other routes rely on the Access policy at the edge. No Access, secret or route-permission change is part of the activation.
- **Consumer.** The owner, through an authorized Access session (the approved read path of the [Access read skill](../../.claude/skills/cloudflare-access-read/SKILL.md)); a later MCP read tool, whose Worker-side JWT check would apply, is its own consumer card. No public consumer and no consumer migration here (AIR-649, AIR-651, AIR-657, each with its own acceptance).
- **Rejection checks (after the deploy, with the activation GO):** a request with no Access credential, one with an expired or wrongly scoped credential, and a plain request to the route from outside the owner session are each **refused at the edge** (login redirect or `401`/`403`) with no route body and no Worker response of the aggregate. The check is recorded as status classes only.
- **Open for the owner:** whether the internal route should also verify the Access JWT in the Worker (as `/mcp` does) rather than rely on the edge policy alone. [Recommended: yes, as defense in depth, delivered with the predecessor and reviewed there; the edge policy stays the primary control.]

## The GET audit (the activation must register the route)

The live bundle's GET/HEAD audit **does not currently register this route** ([read side effects](../reference/api/read-side-effects.md): the handler is not routed, so the bundle audit does not see it; `tests/film-aggregate.mjs` audits the handler directly). The activation change **adds the route to the bundle audit baseline** (`tests/get-write-audit.mjs`, ADR 0107) and to the read side effects reference **before** the GO, with no effect; the registered GET and HEAD audit is part of the evidence, together with the duplicate-id and non-`GET` behavior above. A new read route must pass that audit; it never writes or repairs.

## The smoke after the activation deploy (separate owner GO, read-only)

- **Cases (named by the GO):** a `found` by `tmdb_<n>`, a `found` by lid, a `redirected` Film, an unknown id (`404`), a malformed id (`400`), a duplicate `id` (`400`) and a non-`GET` method (`405`), plus the rejection checks above.
- **Recorded per case:** the HTTP status, the verdict, each section's `status` and whether its `token` is present, the readiness rule reached, and the statement count. **No response body is exported, stored, or pasted** anywhere; only statuses, booleans and sha256 digests of the canonical section JSON are recorded.
- **Statement count method (named in the GO):** the code refuses a request above 40 statements, so telemetry **confirms**, it does not enforce. The default method is the Worker's own invocation record for the smoke requests, read-only ([observability read skill](../../.claude/skills/cloudflare-observability-read/SKILL.md)); if the D1 count per invocation is not exposed there, the GO names the bounded alternative. The offline suites assert the count on the stand-in.
- **Scoped parity:** parity is of **invariants, not of exported bodies**: a repeated request with nothing moving returns the same statuses and the same section tokens; the readiness booleans agree with the existing read-only readers the owner names for the same Films; the Film/Person marker and generation read back unchanged. The comparison goes through the Access-protected channel and is recorded as agree or disagree plus digests.
- **GET audit and fence readback:** the registered audit passes; the Film/Person marker and identity fence read back; no flag, Task, lease or schedule changed.

## Stop conditions

Stop, write nothing, and ask the owner if any of these holds: a gate fails; the preflight exits 1 or 2 or reports `state_moved_between_captures` or `ratings_marker_moved_during_measure`; the deployed version is not the commit the GO names; a rejection check does not refuse; the smoke shows any non-`SELECT` statement, an R2 or network touch, a statement count above 40, a body exported, or a section answering a negative where its authority is not served; an Access or flag change appears necessary.

## Rollback

Code only: revert the activation change and deploy, which returns the route to the previous dormant state (unrouted, no readiness served). It does **not** revert R2 or D1 data, authority markers, Cloudflare Access configuration, secrets or Task schedules, none of which the activation touches. There is no data to undo: the route writes nothing. The AIR-666 stage 5 switch evidence is recorded before any production retirement, and AIR-666 is not started on a rolled-back activation.

## Out of scope here

Any consumer migration (AIR-649, AIR-651, AIR-657), the history adapters (AIR-651), a migration apply (the window runbook), a marker or flag change, and the retirement of stored dimensions (AIR-666).
