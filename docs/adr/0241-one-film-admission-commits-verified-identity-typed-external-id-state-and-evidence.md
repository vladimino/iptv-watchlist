# ADR 0241: One Film admission commits a Film only with verified identity, typed external-id state and evidence, and every Film-creating path goes through it

**Status:** Proposed  
**Original decision date:** not decided  
**Recorded at:** 2026-12-05, from `main` `2c5a063` (code read at that head; no production readback)  
**Approval source:** not documented (the ADR merge gate applies: this record must stay `Proposed` and unmerged until the Product Owner's ADR-specific decision is recorded by the Delivery Controller)  
**Related work:** [AIR-775](https://trello.com/c/JrqUlFXd) (this record; Concept Review outcome and owner feedback are on that card); inputs [AIR-749](https://trello.com/c/CUd1OuQ0) (accepted audit, finding "identity at admission") and [AIR-771](https://trello.com/c/JfHNRgxJ) / [ADR 0237](0237-d1-native-target-architecture.md) (INV-1 to INV-4, INV-12, INV-15, decisions 3, 8 and 10). Cards whose disposition this record only proposes: [AIR-624](https://trello.com/c/g3Ka7qFa), [AIR-697](https://trello.com/c/hgcBWBXg), [AIR-711](https://trello.com/c/f4Q3DTBX), [AIR-710](https://trello.com/c/EUgZ2PX0), [AIR-743](https://trello.com/c/4WmOiVM0). Independent of: [AIR-768](https://trello.com/c/rYrPyzwa), [AIR-769](https://trello.com/c/z96Skw6c), [AIR-772](https://trello.com/c/zUDQ3UiI), Canonical Person and Events.  
**Supersedes:** None. As accepted it **amends** the clauses listed in "Amendments to Accepted records" and takes effect only through that explicit list.  
**Superseded by:** None

## Context

[ADR 0237](0237-d1-native-target-architecture.md) already fixes the target: one permanent `film.id`, typed per-scheme external-id state (INV-2), indexed reads without external calls or writes (INV-3), explicit conflict resolution (INV-12) and preserved per-Film isolation, veto and Watchlist freshness (INV-15). Its decision 3 says a Film row is created only by admission and names one documented exception. This record does not re-decide any of that and does not reopen the cancelled lid-only branches. It defines **the one admission contract** that makes the invariants true in code, and the transition to it.

### What the code at `2c5a063` does (read, not run)

Every path that can create a Film or give it an external identity, with its actual proof, and whether it is live, dormant, offline or a test seam. "Live" means reachable when the documented marker or route is open; activation is not verified here.

| Path | Writer and proof | Creates / claims | State | Target |
| --- | --- | --- | --- | --- |
| Producer `film_facts` unit (`planFilmWrite`, `src/canonical-producers.js:141`; `writeFilmFacts`, `src/canonical-film-writers.js:307-331`; EPG units, `src/canonical-epg-producer.js`) | no `requireExisting`; the id `film:tmdb:<n>` is taken from the prefixed source key with no owner lookup and no Letterboxd state. The only guard asserts that no other Film holds the TMDB row (`:323-331`) | creates the Film, no claim of any other scheme | live, bundled (the writer comment: "the upsert creates the Film, as the EPG Film producer relies on") | `requireExisting: true`; an unknown key goes to admission |
| Discovery admission (`admitDiscoveryFilms`, `src/canonical-discovery-admission-producer.js`; bounds `ADMIT_PER_CALL=10`, `SWEEP_PER_CALL=5`) | verified Discovery movie key `tmdb_<n>`; `tmdb_tv*`, unverified and TV entries refused | `film:tmdb:<n>` with the TMDB claim; the Letterboxd state is neither read nor recorded | live at the Film/Person route `open` | the same trigger, through the unified commit with a typed Letterboxd state |
| Watchlist, Diary bridge, rated archive (`admitVerifiedFilm` in `src/letterboxd-admission-d1.js` to `admitRatedFilm`, `src/film-admission.js:113-115`) | page check of `boxd.it/<lid>` plus exactly one movie TMDB id and an agreeing TMDB document (`verifyPage`, `src/letterboxd-diary-identity.js`) | `film:tmdb:<n>`, trusted `tmdb` claim, the lid only as the alias `letterboxd_short_code` | live at the admission marker `d1` | the same proof; the verified `letterboxd` claim is written in the same batch |
| Trusted `letterboxd` claim (`src/canonical-letterboxd-claim.js`, ADR 0184) | Ratings link, canonical TMDB ownership and absence of competing claims, re-asserted in the fenced batch | claim on an **existing** Film, creates nothing | active producer | kept as the repair and historical path; no longer the only way a verified lid becomes a claim |
| **Inferred baseline import** (`admitInferredFilm` `src/letterboxd-facts.js:698`; `admitInferredAtD1` `:725`; call sites `:1020`, `:1051`; entry: owner Admin archive apply, `src/admin/letterboxd-archive-apply.js:450`) | exact original title and unique year to a TMDB candidate; the evidence row is `restricts` ("never proof", ADR 0213). In the D1 mode it reaches `admitVerifiedFilm` (kind `inferred_import`) and then `admitRatedFilm`, which writes a **trusted** `tmdb` claim. Before `d1` it writes the R2 receipt of ADR 0105 | `film:tmdb:<n>` with a trusted claim | owner-initiated, conditional on the marker; its internal gating was not read in full and must be read back before any statement that it is or is not active | an inferred pair is never a verified claim (INV-2): it stays a candidate until a verified link exists |
| Lid-only admission and the owner recheck (`admitLidOnlyFilm` `src/film-admission.js:280`; `src/letterboxd-lid-attach.js`; `H1_RULES` empty in `src/domain/letterboxd-lid-only-proof.js`) | dormant by construction | `film:lb:<lid>` | dormant | not activated here |
| Historical import and backfill (`writeFilm` in `src/canonical-repository.js`; `scripts/d1-backfill.mjs`, `scripts/offline-import.mjs`) | the R2 lifecycle record | including `film:<lid>` | offline, not a runtime writer | historical reconciliation only |
| `mergeFilms` (`src/canonical-mutations.js`) | owner-gated | `film_redirect` | bundled, no runtime caller found | explicit correction path |
| Metadata, dictionary, external ids, persons, catalog enrichment, localization | `requireExisting: true` | nothing | live | unchanged |

The absence of a path from this table is not evidence that no such path exists; the table covers what the targeted search of `INSERT INTO film`, `film_external_id`, `requireExisting` and the callers of `writeFilmFacts` and `mutateFilm` found.

### Established facts that shape the design

1. **Convergence is accidental today.** TMDB-first sources (Discovery, `film_facts`) create `film:tmdb:<n>` with the Letterboxd state unknown. Letterboxd-first sources derive the TMDB id from the page and so reach the **same deterministic id**, and the shared guards (assertion that no foreign TMDB row exists, revision CAS, the partial unique index `film_external_id_one_trusted`) make two simultaneous writers produce one Film. The verified lid is attached **later**, in a separate batch (ADR 0184 or the alias), so there is a window between the Film and its verified lid.
2. **No code asks "which Letterboxd Film belongs to this TMDB id".** `letterboxd.com/tmdb/<n>` appears only as a navigation link that the browser builds and nothing fetches ([catalog reference](../reference/api/catalog.md#letterboxdurl)); its behaviour is not recorded anywhere in the repository.
3. **The existing page parser does not see the lid on a real page.** [AIR-678](../evidence/letterboxd/air-678-h1-real-markup-2026-11-27.md) shows the lid in `<input id="url-field-film-N" value="https://boxd.it/<lid>">` and the canonical path in `og:url`; `pageEvidence` reads `link rel=shortlink/canonical` tags real pages do not carry (`tests/letterboxd-real-markup-h1.mjs` pins this). The movie path tolerates it through the redirect hop (ADR 0090). Extending `pageEvidence` with those two fields is an ordinary change with regression fixtures, not research.
4. **Observed populations, not completeness.** Per the owner feedback on AIR-775: the [AIR-627 census](https://trello.com/c/IOERZ9GI#comment-6b067313f616e5e51d1db9e1) found 13 393 Films, 13 389 with a trusted TMDB movie, 4 with a TMDB TV id and no pure lid-only Film; the [AIR-659 final](https://trello.com/c/GsNNdLck#comment-6b0af974d726ee4c4f68fa50) recovered 20 of 20 with verified TMDB and lid; AIR-678 inspected 25 pages, all TMDB-linked, two of them TV. This describes the observed data and is not proof that no Letterboxd film lacks TMDB.
5. **TMDB-first input is already a verified movie id.** Discovery refuses TV and unverified entries before admission; the movie/TV namespaces are separate schemes (`tmdb` and `tmdb_tv`). No further TMDB check is added.

### The single new condition

Everything above is reuse. The one specifically new question is the result of a reverse lookup `letterboxd.com/tmdb/<verified movie id>` for a real TMDB movie **without** a confirmed Letterboxd relation. No stored evidence says what an authoritative negative answer looks like. A missing mapping is not the absence of the Film, and "unknown" is not `proven_absent`. This record does not invent "404 means absence" and does not weaken INV-2; it isolates this one question as an explicit pre-activation condition of the affected gate (decision 6, delivery slice S7).

## Decision

### 1. One logical admission owner, reusing the existing coordinator and fenced batch

Admission is the only operation that creates a Film row. Its logical owner is the existing D1 admission coordinator ([ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md), [ADR 0217](0217-source-independent-film-admission.md) decision 5): a source supplies a **source reference** and its evidence; the coordinator verifies, decides and commits. No new resolver, queue or service is added. The commit uses the existing fenced `mutateFilm` batch (marker generation, per-Film revision CAS, applied receipt tail, [ADR 0227](0227-commit-time-compatibility-fence-for-identity-evidence-writers.md) fence).

Two kinds of state stay separate:

| Kind | Owner | Contents | Is it a Film |
| --- | --- | --- | --- |
| Source work state | the source domain | Watchlist `watchlist_admission_pending`, rated candidate rows, Discovery observation and decision | No: never searchable, never in a lifecycle process |
| Canonical control state | the coordinator | keyed receipts and intents (`admission:lid:<lid>`, the Discovery receipt), retries, reservations | No |
| Canonical facts | the Film/Person domain | Film, claims, aliases, redirects, evidence rows | Yes |

### 2. What a commit contains

One admission commit is **one fenced batch** that writes, together: the Film row; every claim verified by the proof (the TMDB claim and, when verified, the `letterboxd` claim); the evidence rows of the proof; the typed state of every scheme that is not verified; and the receipt tail. There is no later separate step that attaches a verified lid to a Film that was just admitted. The admission precondition is INV-2 as written: at least one positively verified identity and, for each scheme that is not verified, positive proof of absence.

Per-scheme states and where they live (physical names are not fixed here):

| State | Meaning | Where it lives |
| --- | --- | --- |
| `verified` | proof rule satisfied | a trusted claim in `film_external_id` plus its evidence |
| `proven_absent` | a positive proof of absence under a recorded proof-rule version | an evidence row of the ADR 0213 ledger keyed by the deterministic proposition (scheme, source id), carrying the proof digest; read only through a new reader amendment (ADR 0215 decision 8) |
| `unresolved` | timeout, rate limit, challenge, unreadable or truncated answer, unproven absence | **never persisted on a Film**; it is the receipt's retry state at the source and, if no Film exists, the pending work state |
| `conflict` | two owners, disagreement, ledger veto | typed refusal with evidence retained (ADR 0213, 0215 decision 6, 0228, INV-12); never resolved by guess |

`unresolved` and `conflict` never create a Film and never a second one.

### 3. Existing Film versus new Film

- A key that already resolves (any trusted claim, through `getById`, `getByLID`, `getByTmdbId`, redirects followed) is an **existing Film**: the resolution is an indexed read with no external call, lifecycle is not blocked, and a new key or a new attempt never changes `film.id`. Attaching a second key of an existing Film is allowed only by verified cross-scheme evidence plus the atomic owner assertions of decision 5; a key held by another Film is the typed `tmdb_on_other_film` or lid conflict for owner review, never a silent attach and never an automatic merge.
- A key that resolves to nothing is a **new Film candidate** and enters the identity-first admission below.

### 4. The three admission routes

**LID-first** (Watchlist, Diary bridge, rated archive) keeps the accepted proof: redirect, complete page, no challenge, exactly one movie TMDB id agreeing with the TMDB document. The commit now includes the verified `letterboxd` claim (the proof already established the lid), instead of the alias alone followed by a later ADR 0184 step. The Watchlist freshness path is otherwise unchanged.

**TMDB-first** (Discovery, and any producer that meets an unknown TMDB movie key) receives a verified movie id. The Letterboxd state is obtained by one reverse lookup of `letterboxd.com/tmdb/<id>`, using the existing `parseBoxdCode`, `pageEvidence` and `attr` helpers extended for `url-field-film-N` and `og:url`, the existing challenge detector and the existing transport/not-now/gone/definite classes ([ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md) decision 4b). A positive relation requires, together:

1. the answer lands on `/film/<slug>/` with a complete body and no challenge page;
2. the page's own `data-tmdb-id` equals the requested id and its TMDB type is `movie`;
3. the lid is read from the page's own `url-field-film-N` value and the `og:url` path equals the landing path;
4. the ledger veto and the claim predicates of ADR 0184 hold (no lid claim on another Film, no untrusted or conflicting claim, `canonical_identity` null or `tmdb:<n>`).

A further `boxd.it/<lid>` hop is **not required** for a relation verified this way; it is added only if conformance fixtures show a mismatch the page fields cannot detect. Outcomes:

| Observation | State | Result |
| --- | --- | --- |
| rule above holds | `letterboxd` verified | commit Film, TMDB claim and lid claim together |
| challenge, 403, 429, timeout, 5xx, network error | `unresolved` (unavailable) | no Film, no attempt spent, shared cooldown and backoff |
| several candidates, slug/lid/TMDB disagree, TV/movie mismatch | `conflict` or ambiguous | no Film; evidence retained; owner review class |
| a response that is not a positive relation and whose negative semantics is not proven | `unresolved` (unproven absence) | no Film; **never** `proven_absent` |
| an authoritative negative response proven by the pre-activation condition below | `proven_absent` | commit with typed absence evidence |

**Inferred pairs** (title and year, ADR 0104/0105) are not verification. They stay candidates: the coordinator may use one as the *query* to a verified route (LID-first page check or the reverse lookup) and admits only the verified result. The trusted-claim effect of the D1 path and the R2 receipt branch retire (decision 10). The `inferred` marks and evidence already recorded on records are preserved unchanged.

### 5. Commit-time constraints

The batch asserts, inside the fenced commit and not only at read time: the marker generation; the per-Film revision CAS; no `film_redirect` source; no row of a claimed key held by another Film or untrusted or conflicting (extending the existing TMDB assertions to the lid); the unique owner of every claim (`film_external_id_one_trusted` already enforces one trusted owner per scheme and value); the ledger veto and revocation predicates of ADR 0184 / [AIR-624](https://trello.com/c/g3Ka7qFa); the exact proof digest recorded for each claim; and the applied receipt. A failed assertion fails the whole batch, rereads, re-plans (a Film that now exists becomes an **existing Film** outcome) and never partially writes. The Film id of a movie stays the stable key `film:tmdb:<n>` (ADR 0217 decision 4: an entity key, not a current external identity), so independent sources converge on one id before either commits.

### 6. Typed absence, reuse, expiry and revocation

A `proven_absent` record is evidence, not a permanent truth: it carries the proof-rule version and digest, is reused instead of repeating the external call while that version holds, is superseded only through the explicit claim path (a later verified relation attaches to the same Film; it is not a second Film), can be withdrawn by the ledger's scoped withdrawal (ADR 0213 decision 6), and is invalid when the proof-rule version changes. Absence is per deterministic key and never "not checked" (ADR 0215 decision 8). Whether a persisted record is needed for `unresolved` results is **not** claimed: the receipt's next-due time already carries the retry schedule, and no extra materialized state is introduced for it.

**Pre-activation condition (explicitly unverified).** For a real TMDB movie without a confirmed Letterboxd relation, the semantics of an authoritative negative response to `letterboxd.com/tmdb/<id>` is not established by any recorded evidence. It is required only to activate the strict TMDB-first gate for the case "no relation exists". Until it is established, that case is `unresolved` and remains a visible pending state with a typed reason, the existing attempt cap and the existing owner-review class; it is not silently indefinite and it is not a product decision to leave Films pending. If engineering verification of the normal route finds a confirmed valid TMDB movie that has no resolvable lid and existing evidence does not settle it, only that concrete problem is raised, with the minimal way to settle it. Current production behaviour is unchanged until the gate's cutover.

### 7. Cross-scheme concurrency and recovery

- **One key per attempt, both keys before the batch.** The coordinator's common operation key `admission:lid:<lid>` is kept; a TMDB-first attempt uses `admission:tmdb:<n>`. An attempt that learns the other key reserves it too before the canonical batch, always acquiring the TMDB key first, then the lid key (a fixed order, so two attempts cannot wait on each other). A live reservation of either key is `in_flight` for the other source, which therefore makes no second external call for the same movie or lid; an expired one is reconciled as today (receipt `reconcile`, validate against current state, abandon or replay).
- **Lost reply and late writer.** The receipt tail and revision CAS settle a replay; a stale plan after an attach or a redirect fails its assertions and becomes the existing-Film outcome.
- **Per-Film isolation and systemic stop** ([ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md), [AIR-711](https://trello.com/c/f4Q3DTBX)): one Film's refusal, unreadable proof or conflict never blocks the others; a closed marker, a moved generation or a failed fence still stops the pass.

No new materialized coordination table is introduced. The only state beyond the existing receipts, claims and ledger is the typed absence evidence row of decision 2, and it is justified by exactly one need: not repeating an external proof that a valid rule already settled. It retires with the proof rule version, not with a schedule.

### 8. Readers

`getById`, `getByLID` and `getByTmdbId` stay ordinary indexed reads of one Film with no external call, no write and no cross-domain attribution; typed missing, conflict and unavailable are preserved. The historical reconciliation and merge logic is not hidden inside a runtime reader.

### 9. Producers and the `film_facts` bypass

Every producer that writes facts about a Film uses `requireExisting: true`. The `film_facts` unit refuses an unknown key per unit (`film_person_precondition`, counted and visible, per-Film isolation preserved) and the unknown key is picked up by admission. Before this change reaches production, the delivery slice measures whether EPG-origin units for a movie not yet admitted would be delayed behind the Discovery admission sweep, and records it; the claim that admission always precedes the EPG facts is **not** made here.

### 10. Retirement

| Replaced | Exit condition |
| --- | --- |
| The `film_facts` Film-creating branch (decision 9) | no producer path calls the writer without `requireExisting`, proven by the delivery slice test and the code search |
| The alias-only `letterboxd_short_code` as the stand-in for a verified lid claim in readers | every verified admission writes the claim and no reader needs the alias for identity |
| The Ratings-specific bridge as a **permanent prerequisite** of a lid claim ([AIR-624](https://trello.com/c/g3Ka7qFa) scope) | the admission proof carries the claim; the bridge remains the repair path for historical Films only |
| The trusted-claim effect of the inferred import (D1) and its R2 receipt branch (ADR 0105 `verified-films.json`) | the inferred route yields only candidates; history is preserved |
| The specialized Watchlist handoff/ack and the separate raw-source-id repair/held schema ([AIR-743](https://trello.com/c/4WmOiVM0), [AIR-710](https://trello.com/c/EUgZ2PX0)) | reviewed against the single commit: kept where they still serve the freshness contract or per-Film recovery, retired where the single admission makes them redundant; a simplification may not weaken the SLA |

### 11. Watchlist freshness and shared resources

[AIR-697](https://trello.com/c/hgcBWBXg) is kept: at most ten minutes from a normal Sync for a small Watchlist addition to reach identity, core metadata and current availability or a correct absence, with no promise during an outage or a mass import. The LID-first path has no dependency on the reverse lookup. The remaining coupling is indirect: both use the `letterboxd` upstream scope. Reverse lookups therefore yield to a Watchlist check, honour the shared cooldown (a 429, 403 or challenge pauses the scope; a 404 or 5xx does not) and run at a rate chosen at implementation from measured evidence, not as an ADR constant.

### 12. What is not decided here

No schema, migration, flag, Scheduled Task, backfill or cutover; no activation of any lid-only branch; no change to any card, held SQL or open PR; no repair of data that already exists; no change to INV-2.

## Scenario matrix

| Scenario | Outcome and mechanism |
| --- | --- |
| TMDB-first and LID-first for one new movie, simultaneously | both target `film:tmdb:<n>`; reservation makes the second source wait (`in_flight`) or replay as the existing Film; assertions and the unique index allow one commit with both claims |
| Both ids verified | one batch writes Film, TMDB claim, lid claim and evidence |
| Lid verified, TMDB proven absent | dormant lid-only branch only; not activated here |
| TMDB verified, lid proven absent | admitted with the typed absence evidence, only after the pre-activation condition |
| Temporary failure, ambiguous or conflicting answer, unproven absence | no Film, no second Film; typed `unresolved` or `conflict`; retry or owner review |
| Parallel attempts, replay, lost reply, late writer | keyed receipts, reservation in a fixed order, CAS and in-batch assertions; stale plan becomes the existing-Film outcome |
| Existing Film gets a verified second key | verified evidence and owner assertions only; a key held elsewhere is `tmdb_on_other_film` or a lid conflict |
| Redirect, revocation, correction | ledger withdrawal and `film_redirect`; no arbitrary merge; INV-12 |
| Ordinary lookup | indexed, no write, no external call |
| Producer meets an unknown key | refused per unit; goes to admission; never mints |
| One failed Film | other Films proceed; systemic stop preserved |
| Watchlist freshness | LID-first path unchanged; reverse lookups yield and honour cooldown |
| Downstream facts | personal, prediction and availability facts are related to the returned `film.id`; admission neither manages nor waits for them |
| Inferred pair | candidate only; admitted after a verified route |

Offline fixtures, not production runs, prove each row; no runtime conformance is claimed.

## Alternatives considered

- **Admit on a verified TMDB id with `lid=unresolved` as a typed state.** Rejected here: it weakens INV-2 and decision 3 of ADR 0237 for a hypothetical outage, and an owner-gated merge does not replace preventive convergence. It would come back only as an explicit decision backed by evidence that the strict gate cannot be satisfied.
- **One shared admission-work table keyed by (scheme, value).** Rejected unless the delivery slices find a convergence gap that indexes, receipts and reservation do not close; it adds materialized state and a migration of every source.
- **A new resolver service over the historical holders.** Rejected: contradicts reuse (AIR-775 scope).
- **A mandatory `boxd.it` hop after every reverse lookup.** Not adopted without a necessity argument (decision 4).
- **Research capture of `/tmdb/<id>` before the ADR.** Declined by the owner feedback on the card; the question stays an explicit pre-activation condition of one gate.

## Consequences

Advantages: one place that creates Films and writes their identity; no window between a Film and its verified lid; the `film_facts` bypass and the inferred trusted claim retire; the reverse route reuses existing helpers; INV-2 is unchanged.

Costs and risks: the TMDB-first gate depends on a reverse lookup whose negative semantics is unproven, so the "no relation" case stays pending (visible and capped) until the condition is met; a parser extension touches code shared with the live movie path and needs regression fixtures; a fixed two-key reservation order must be implemented and tested; the typed-absence reader needs its own ADR 0215 amendment; the interaction with the Discovery sweep timing for EPG-origin units is unmeasured.

## Delivery graph (no card is created, no SQL number or ADR number is reserved by this record)

Design dependencies are the decisions above; implementation and activation dependencies are the prerequisites below. Each slice is atomic, separately reviewed, and every production-affecting step keeps its own gate.

| Slice | Content | Prerequisites | Boundary |
| --- | --- | --- | --- |
| S1 Parser and fixtures | extend `pageEvidence` for `url-field-film-N` and `og:url`; regression fixtures from the AIR-678 markup; no change to existing outputs | none | offline, inert; rollback = code revert |
| S2 Admission commit | one fenced batch for Film, claims, evidence, typed state; fixtures for all scenario rows | S1 for the route; this ADR Accepted | offline and dormant; no data change |
| S3 Reverse-lookup route | normal-route verification of the positive relation, transport, ambiguity and cooldown classes; reservation of both keys | S1, S2 | dormant until its gate; no upstream call in tests |
| S4 Typed absence reader | ADR 0215 reader amendment and evidence family | S2 | its own ADR step; dormant |
| S5 Source adoption, one source per card | LID-first with in-batch claim; Discovery through the commit; inferred as candidate | S2, S3 | each behind its own marker or flag, owner-gated activation |
| S6 Bypass retirement | `film_facts` with `requireExisting`; measurement of EPG-unit delay | S5 for Discovery | live behaviour change; gated writer cutover |
| S7 Strict gate pre-activation | establish the authoritative negative semantics for a valid movie without a lid, only if the happy path leaves such a case | S3 | explicit unverified condition; any external access needs its own authorization |
| S8 Historical reconciliation | dry run of Films with a trusted TMDB claim and no lid claim, inferred-trusted claims, duplicate Films; lossless, redirect and preserve | S2 | read-only first; no promise to fix existing data in this ADR |
| S9 Data apply | owner-gated writes from the S8 dry run | S8 | L2 or L3 plan |
| S10 Retirement | decision 10 items, with readers and writers proven absent | S5, S6, S9 | per item exit condition |
| S11 Final acceptance | natural events, no manufactured faults | S10 | closes the admission defect, not this ADR |

Existing cards that fit (proposal only, no status change): [AIR-624](https://trello.com/c/g3Ka7qFa) (veto and revocation preserved in S2/S3), [AIR-697](https://trello.com/c/hgcBWBXg) (SLA requirement for S5), [AIR-711](https://trello.com/c/f4Q3DTBX) (isolation requirement), [AIR-710](https://trello.com/c/EUgZ2PX0) and [AIR-743](https://trello.com/c/4WmOiVM0) (to be re-examined against S2 and decision 10 before they are used; their necessity is not asserted here).

## Amendments to Accepted records (take effect on acceptance)

| Record | Clause | Disposition |
| --- | --- | --- |
| [ADR 0237](0237-d1-native-target-architecture.md) | INV-2, decision 3, decision 8 | **Retain**; this record realizes decision 3 and the retirement of the `film_facts` exception |
| [ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md) | decisions 2, 3, 4 | **Retain**; extend the common operation key with `admission:tmdb:<n>` and the two-key reservation order |
| [ADR 0217](0217-source-independent-film-admission.md) | decisions 2, 3 (H1, typed TMDB states), 5, 9 | **Retain** H1 and the dormant lid-only branch untouched; **amend** decision 5/9 only for the inferred route and the in-batch claim; no reactivation |
| [ADR 0184](0184-ratings-confirmed-letterboxd-claim-on-existing-film.md) | claim planner, ledger veto | **Retain** veto, revocation and explicit scope; **amend**: a lid verified by the admission proof may be claimed in the admission batch |
| [ADR 0166](0166-diary-rated-only-identity-bridge.md) | the alias-only decision | **Amend** (the deferred claim is now written at admission) |
| [ADR 0213](0213-film-identity-evidence-ledger.md), [ADR 0215](0215-identity-evidence-full-model.md) | decisions 3 and 8 | **Retain**; **amend** with the typed-absence evidence family and its reader |
| [ADR 0104](0104-inferred-letterboxd-identity.md), [ADR 0105](0105-live-catalog-input-and-tmdb-search-admission.md) | trusted-claim effect of admission | **Supersede that effect only**; inferred marks and evidence preserved |
| [ADR 0216](0216-canonical-film-lifecycle-and-unified-read-contract.md), [ADR 0186](0186-letterboxd-sync-and-independent-watchlist-authority.md), [ADR 0222](0222-letterboxd-import-coordination-documents-in-d1.md), [ADR 0227](0227-commit-time-compatibility-fence-for-identity-evidence-writers.md), [ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md), [ADR 0232](0232-watchlist-admission-wakes-discovery.md) | all | **Retain** |

## Current and target

```mermaid
flowchart TD
    disc["Discovery admission"] --> film[("Film: film tmdb n")]
    ff["Producer film_facts unit"] -->|"no requireExisting, may create"| film
    lbf["Watchlist, Diary, rated archive"] -->|"page check, TMDB claim, lid as alias"| film
    inf["Inferred import"] -->|"trusted TMDB claim from title and year"| film
    film -->|"verified lid added later, separate batch"| lidclaim["letterboxd claim, ADR 0184"]
```

```mermaid
flowchart TD
    src["Any source: source reference and evidence"] --> adm["Admission coordinator"]
    adm --> exist{"key resolves to an existing Film"}
    exist -->|"yes, indexed read"| same["same film.id, no external call"]
    exist -->|"no"| proof["verify: LID-first page check or TMDB-first reverse lookup"]
    proof -->|"unresolved or conflict"| work["source work state, no Film"]
    proof -->|"verified, typed absence only when proven"| batch["one fenced batch: Film, claims, evidence, receipt"]
    batch --> film2[("Film: one film.id")]
    prod["Producers: requireExisting"] --> film2
    inf2["Inferred pair"] -->|"query only"| proof
```

## Recovery and migration boundary

This record is documentation only; reverting it is an ordinary reviewed documentation revert and changes no data. It authorizes no schema apply, migration, flag, Scheduled Task, backfill, cutover, upstream call, retry or lease reset. Each delivery slice has its own recovery boundary; a code rollback never reverts D1 or R2 data or markers. Existing behaviour, including the Film/Person authority and every Accepted fence, stays until a gated cutover.

## Evidence

- **Original decision:** not decided; direction and feedback on [AIR-775](https://trello.com/c/JrqUlFXd) (Concept Review PASS at direction level; owner feedback that withdrew the research brief and directed this ADR).
- **Implementation:** none.
- **Dated verification:** offline code reading at `main` `2c5a063`; [AIR-678 real-markup evidence](../evidence/letterboxd/air-678-h1-real-markup-2026-11-27.md); the AIR-627 and AIR-659 results quoted above from their Trello comments. No production readback and no upstream call.
- **Uncertainty:** the authoritative negative response of the reverse route (decision 6); the internal gating of the inferred import (not read in full); whether EPG-origin units for an unadmitted movie would be delayed by decision 9; the rate of new TMDB-first admissions (no metric in the repository); whether `AIR-710` and `AIR-743` remain necessary.

## Follow-ups

Delivery cards are registered only after acceptance, one slice at a time (S1 to S11). AIR-768, AIR-769, Canonical Person, Events and AIR-772 recovery stay independent and unblocked.
