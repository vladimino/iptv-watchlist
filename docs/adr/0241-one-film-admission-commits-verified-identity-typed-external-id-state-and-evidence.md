# ADR 0241: One Film admission commits a Film only with verified identity, typed external-id state and evidence, and every Film-creating path goes through it

**Status:** Accepted  
**Amended by ADR 0256:** [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) (Accepted 2026-12-13, option B; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1506#issuecomment-7676601959)) amends decisions 2, 3, 4, 6, 7 and 10, the acceptance rows and slices S4, S7, S8, S9 and S11 (TMDB-first admission without a Letterboxd id; the S4 reverse route cancelled); the amendment takes effect through its gated delivery (S7), the current-runtime descriptions below stand until then.  
**Amended by ADR 0255:** [ADR 0255](0255-historical-inferred-letterboxd-tmdb-pairs-are-accepted-by-a-versioned-rule-as-inferred-trusted-claims.md) (Accepted 2026-12-12, option A; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1459#issuecomment-7649975551)): decision 4, *Inferred pairs*, for the historical cohort only; slices S9 and S10 gain the independent substeps H2 and H3; S6 and all live-admission rules are retained. The original decision and its unaffected scope remain historical and binding; the amendment takes effect through its gated delivery, not by this reference alone.  
**Amended by ADR 0252:** Amended in part by [ADR 0252](0252-operation-key-history-has-no-lifetime-cap.md) (Accepted 2026-12-09; decision 7: reservations stay ordered, the commit and applied tail stay atomic, and `history_exhausted` is no longer produced; [Approval source](https://github.com/vladimino/iptv-watchlist/pull/1417#issuecomment-7561616081); accepted design only, the runtime described here is unchanged until the AIR-826 change set is delivered)  
**Original decision date:** 2026-12-05 (Product Owner, option A: Accepted, design HEAD `d4db46a`)  
**Recorded at:** 2026-12-05, from `main` `2c5a063` (code read at that head; no production readback); revised the same day after the independent architecture reviews of PR heads `b159d3b` and `bc51e61`, and accepted at design HEAD `d4db46a`  
**Approval source:** [Product Owner final disposition, option A, Accepted, 5 December 2026](https://github.com/vladimino/iptv-watchlist/pull/1248#issuecomment-7440361981), recorded by the Delivery Controller after the [final independent design review PASS](https://github.com/vladimino/iptv-watchlist/pull/1248#pullrequestreview-6203646126); the approval is for the reviewed design and not an unrestricted approval of later changes  
**Related work:** [AIR-775](https://trello.com/c/JrqUlFXd) (this record); inputs [AIR-749](https://trello.com/c/CUd1OuQ0) (accepted audit, finding "identity at admission") and [AIR-771](https://trello.com/c/JfHNRgxJ) / [ADR 0237](0237-d1-native-target-architecture.md) (INV-1 to INV-4, INV-12, INV-15, decisions 3, 8 and 10). Cards whose disposition this record only proposes: [AIR-624](https://trello.com/c/g3Ka7qFa), [AIR-697](https://trello.com/c/hgcBWBXg), [AIR-711](https://trello.com/c/f4Q3DTBX), [AIR-710](https://trello.com/c/EUgZ2PX0), [AIR-743](https://trello.com/c/4WmOiVM0). Independent of: [AIR-768](https://trello.com/c/rYrPyzwa), [AIR-769](https://trello.com/c/z96Skw6c), [AIR-772](https://trello.com/c/zUDQ3UiI), Canonical Person and Events.  
**Supersedes:** None. It **amends** the clauses listed in "Amendments to Accepted records" and takes effect only through that explicit list; the **only** Accepted records it supersedes are the trusted-claim and pre-canonical link effects of ADR 0104 and 0105 named there.  
**Superseded by:** None

## Context

[ADR 0237](0237-d1-native-target-architecture.md) already fixes the target: one permanent `film.id`, typed per-scheme external-id state (INV-2), indexed reads without external calls or writes (INV-3), explicit conflict resolution (INV-12) and preserved per-Film isolation, veto and Watchlist freshness (INV-15). Its decision 3 says a Film row is created only by admission and names one documented exception. This record does not re-decide any of that, does not weaken INV-2 and does not reopen the cancelled lid-only branches. It defines **the one admission contract** that makes the invariants true in code, and the transition to it.

### What the code at `2c5a063` does (read, not run)

Every path that can create a Film or give it an external identity, with its actual proof, and whether it is reachable, dormant, offline or a test seam. "Reachable" means the code can run when the documented marker or route is open; whether it is **activated** is a live fact that this record did not read.

| Path | Writer and proof | Creates / claims | State | Target |
| --- | --- | --- | --- | --- |
| Producer `film_facts` unit (`planFilmWrite`, `src/canonical-producers.js:141`; `writeFilmFacts`, `src/canonical-film-writers.js:307-331`; EPG units, `src/canonical-epg-producer.js`) | no `requireExisting`; the id `film:tmdb:<n>` is taken from the prefixed source key with no owner lookup and no Letterboxd state. The only guard asserts that no other Film holds the TMDB row (`:323-331`) | creates the Film, no claim of any other scheme | reachable and bundled (the writer comment: "the upsert creates the Film, as the EPG Film producer relies on") | `requireExisting: true`; an unknown key goes to admission through the durable handoff of decision 9 |
| Discovery admission (`admitDiscoveryFilms`, `planAdmissionFilm`, `src/canonical-discovery-admission-producer.js`; bounds `ADMIT_PER_CALL=10`, `SWEEP_PER_CALL=5`) | verified Discovery movie key `tmdb_<n>`; `tmdb_tv*`, unverified and TV entries refused. The owner is the trusted `tmdb` claim holder, else `film:tmdb:<n>`; a Film holding a different trusted TMDB value is `identity_collision` | the Film with the TMDB claim; the Letterboxd state is neither read nor recorded | reachable at the Film/Person route `open` | the same trigger, through the unified commit |
| Watchlist, Diary bridge, rated archive (`admitVerifiedFilm`, `src/letterboxd-admission-d1.js`, to `admitRatedFilm`, `src/film-admission.js:113-115`; owner by `resolveAdmissionFilm`, `:50-62`) | page check of `boxd.it/<lid>` plus exactly one movie TMDB id and an agreeing TMDB document (`verifyPage`, `src/letterboxd-diary-identity.js`). The owner is looked up by the **TMDB** claim only | `film:tmdb:<n>` (or the TMDB owner), trusted `tmdb` claim, the lid only as the alias `letterboxd_short_code` | reachable at the admission marker `d1` | the same proof; both claims resolved and written in one batch |
| Trusted `letterboxd` claim (`src/canonical-letterboxd-claim.js`, ADR 0184) | Ratings link, canonical TMDB ownership and absence of competing claims, re-asserted in the fenced batch | claim on an **existing** Film, creates nothing | active producer (per its header) | kept as the repair and historical path |
| **Inferred baseline import** (`admitInferredFilm` `src/letterboxd-facts.js:698`; `admitInferredAtD1` `:725`; call sites `:1020`, `:1051`) | exact original title and unique year to a TMDB candidate `n` for the export's `boxd.it` code `A`; the evidence row is `restricts` ("never proof"). **Before** the canonical batch, inside the owned attempt, `linkEffects` writes the inferred mark and the Ratings link `A` to `n` (`:1026-1061`); the canonical batch (`admitVerifiedFilm` kind `inferred_import` to `admitRatedFilm`) then writes a trusted `tmdb` claim. The link stays when the batch is refused (`refused_after_link`). Before the marker `d1` the R2 receipt of ADR 0105 is written | the Ratings link and `film:tmdb:<n>` with a trusted claim | **Reachable** only through the owner Admin archive apply (`src/admin/letterboxd-archive-apply.js`: owner assertion, same-origin `X-IPTV-Admin-Action`, signed capability confirmation with pin, `commitBaselineChunk` at `:450`) and, for the D1 path, the admission marker `d1` (`admission_closed` otherwise). Whether it is **activated** was not read | an inferred pair is a candidate only (decision 4) |
| Lid-only admission and the owner recheck (`admitLidOnlyFilm` `src/film-admission.js:280`; `src/letterboxd-lid-attach.js`; `H1_RULES` empty in `src/domain/letterboxd-lid-only-proof.js`) | dormant by construction | `film:lb:<lid>` | dormant | not activated here |
| Historical import and backfill (`writeFilm` in `src/canonical-repository.js`; `scripts/d1-backfill.mjs`, `scripts/offline-import.mjs`) | the R2 lifecycle record | including `film:<lid>` (406 historical Films, each now also holding a trusted TMDB identity, [ADR 0217](0217-source-independent-film-admission.md)) | offline, not a runtime writer | historical reconciliation only |
| `mergeFilms` (`src/canonical-mutations.js`) | owner-gated | `film_redirect` | bundled; no runtime caller found by the targeted search | explicit correction path |
| Metadata, dictionary, external ids, persons, catalog enrichment, localization | `requireExisting: true` | nothing | reachable | unchanged |

The absence of a path from this table is not evidence that none exists; it covers what the targeted search of `INSERT INTO film`, `film_external_id`, `requireExisting` and the callers of `writeFilmFacts` and `mutateFilm` found.

### Established facts that shape the design

1. **Convergence is accidental today, and owner lookup is one-sided.** TMDB-first sources create the Film with the Letterboxd state unknown. Letterboxd-first sources derive the TMDB id from the page. Both look up the owner by the **TMDB claim only** (`resolveAdmissionFilm`, `planAdmissionFilm`); a Film that holds the lid but not the movie id is not found. The mint id `film:tmdb:<n>` is only the fallback when no TMDB owner exists, so "same deterministic id" holds for new Films and not for the historical ones whose owner has another spelling (`film:<lid>`, a slug, a non-literal id). The shared guards (assertion that no foreign TMDB row exists, revision CAS, the partial unique index `film_external_id_one_trusted(scheme, value)`) stop the same *value* from living on two Films; they do not stop a **second trusted value of one single-valued scheme on the same Film**, and `planAdmissionFilm` checks that only for `tmdb`. The verified lid is attached later, in a separate batch.
2. **No code asks "which Letterboxd Film belongs to this TMDB id".** The `letterboxd.com/tmdb/<n>` shortcut appears only as a navigation link that the browser builds ([catalog reference](../reference/api/catalog.md#letterboxdurl)); nothing in the repository fetches it or records how it answers.
3. **The documented shortcut is not a read-only lookup.** As cited by the independent review of this PR (these two pages were **not** fetched in this session and are quoted as cited): Letterboxd's [Film data and import shortcut](https://letterboxd.com/about/film-data/) documents that `/tmdb/<movie id>` **forces an import if the film is absent and then redirects**; its [import policy](https://support.letterboxd.com/hc/en-us/articles/15269062752783-I-see-a-film-entry-on-TMDB-why-isn-t-it-on-Letterboxd) describes entries it does not import (Video, Adult, TV), exceptions and a manual import for residual cases. The operation has an upstream side effect on a third party's catalog.
4. **The existing page parser does not see the lid on a real page.** [AIR-678](../evidence/letterboxd/air-678-h1-real-markup-2026-11-27.md) shows the lid in `<input id="url-field-film-N" value="https://boxd.it/<lid>">` and the canonical path in `og:url`; `pageEvidence` reads `link rel=shortlink/canonical` tags real pages do not carry (`tests/letterboxd-real-markup-h1.mjs` pins this). Extending it with those fields is an ordinary change with regression fixtures.
5. **Observed populations, not completeness.** The [AIR-627 census](https://trello.com/c/IOERZ9GI#comment-6b067313f616e5e51d1db9e1) found 13 393 Films, 13 389 with a trusted TMDB movie, 4 with a TMDB TV id and no pure lid-only Film; the [AIR-659 final](https://trello.com/c/GsNNdLck#comment-6b0af974d726ee4c4f68fa50) recovered 20 of 20 with verified TMDB and lid; AIR-678 inspected 25 pages, all TMDB-linked, two of them TV. The independent review reports 21 Discovery keys whose TMDB owner has a non-literal id; that figure is quoted, not re-derived here.
6. **TMDB-first input is already a verified movie id.** Discovery refuses TV and unverified entries before admission; `tmdb` and `tmdb_tv` are separate schemes. The existing eligibility policy is `policyExcludedPresentedFilm` (`src/sources.js`, the ADR 0154 documentary and concert fences) plus the TMDB movie/TV separation and `include_adult=false` in the existing searches. Letterboxd's own import exclusions are **not** assumed identical to these, and this record creates no new product exclusion.

## Decision

### 1. One logical admission owner, reusing the existing coordinator and fenced batch

Admission is the only operation that creates a Film row. Its logical owner is the existing D1 admission coordinator ([ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md), [ADR 0217](0217-source-independent-film-admission.md) decision 5): a source supplies a **source reference** and its evidence; the coordinator verifies, decides and commits. No new resolver, queue, service or scheduler is added. The commit uses the existing fenced `mutateFilm` batch (marker generation, per-Film revision CAS, applied receipt tail, [ADR 0227](0227-commit-time-compatibility-fence-for-identity-evidence-writers.md) fence).

| Kind | Owner | Contents | Is it a Film |
| --- | --- | --- | --- |
| Source work state | the source domain | Watchlist `watchlist_admission_pending`, rated candidate rows, Discovery observation and decision | No: never searchable, never in a lifecycle process |
| Canonical control state | the coordinator | keyed receipts and intents, retries, attempt windows | No |
| Canonical facts | the Film/Person domain | Film, claims, aliases, redirects, evidence rows | Yes |

### 2. What a commit contains, and the typed states

**Amended in scope by [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) (Accepted 2026-12-13): the precondition is at least one positively verified, eligible Film identity; a TMDB-first commit writes the Film, the trusted `tmdb` claim with its source-bound proof and the single-key receipt, with no typed state, marker or debt for the unknown Letterboxd id; a LID-first or pair commit is unchanged.** Original text, superseded in that scope and kept as history: One admission commit is **one fenced batch** that writes, together: the Film row (or an update of the one existing owner); every claim verified by the proof; the evidence rows of the proof; the typed state of every scheme that is not verified; and the receipt tail. There is no later separate step that attaches a verified lid to a Film that was just admitted. The admission precondition is INV-2 as written: at least one positively verified identity and, for each scheme that is not verified, positive proof of absence.

| State | Meaning | Where it lives |
| --- | --- | --- |
| `verified` | proof rule satisfied | a trusted claim in `film_external_id` plus its evidence |
| `proven_absent` | positive proof of absence under INV-2. **No proof rule is enabled by this record** (decision 6): the state exists in the model, is fail-closed, and can be written only after a concrete affirmative proof is independently justified and its exact semantics are approved under INV-2 | when enabled, an evidence row of the ADR 0213 ledger keyed by the deterministic proposition (scheme, source id), with the proof digest and observation time; read only through an ADR 0215 decision 8 reader amendment |
| `unresolved` | timeout, rate limit, challenge, import not completed, unreadable or truncated answer, a policy refusal (which is typed evidence, not absence), unproven absence | **never persisted on a Film**; it is the receipt's retry state at the source and, if no Film exists, the pending work state |
| `conflict` | two owners, a disagreement, a ledger veto, a second trusted value | typed refusal with evidence retained (ADR 0213, 0215 decision 6, 0228, INV-12); never resolved by guess |

`unresolved` and `conflict` never create a Film and never a second one. A typed refusal is evidence of what upstream answered; it never by itself permits a mint.

### 3. Owner resolution before any mint

The commit resolves **every** verified claim to its owner set and follows `film_redirect`, then applies these rules in order:

1. owners are the Films holding a trusted, non-conflicting claim of **any** verified scheme of the input (the TMDB claim and the lid claim), after redirects. A holder that is retired, under a ledger veto, untrusted or conflicting is **not an absent owner**: it is a refusal (`conflict`, nothing written), never an empty owner set that would allow a mint;
2. **no owner** and a valid proof: mint `film:tmdb:<n>` (ADR 0217 decision 4, a stable entity key, not a current external identity). This is the only case that creates a Film;
3. **exactly one distinct owner**: reuse it irrespective of how its id is spelled (`film:<lid>`, a slug or a non-literal id) and add only the claims the proof verified;
4. **two distinct owners** (the TMDB claim on one Film, the lid on another): `conflict`, nothing written, evidence retained, owner review;
5. an owner that already holds a **different trusted value of a single-valued scheme** (`tmdb`, `letterboxd`) than the proof's: `conflict`. The partial unique index does not enforce this, so the batch asserts it explicitly: `NOT EXISTS (SELECT 1 FROM film_external_id WHERE film_id=? AND scheme=? AND value<>? AND trusted=1 AND conflicting=0)` for each single-valued scheme being claimed;
6. a trusted hit on the **input** key (an existing Film found by the TMDB id) does not settle the other claim: the lid claim is added only by verified evidence through this commit or the ADR 0184 path, and a missing lid claim on an existing Film stays a typed `missing` for readers; it does not block the Film's lifecycle and it is not manufactured.

The owner sets, the single-valued guard, retirement and veto are **re-asserted inside the fenced batch** (not only read before it), extending the TMDB assertions of `film-admission.js:~108-109` to the lid. Correction, revocation and split stay explicit, lossless and owner-gated (INV-12); nothing here merges Films.

### 4. The three admission routes

**LID-first** (Watchlist, Diary bridge, rated archive) keeps the accepted proof: redirect, complete page, no challenge, exactly one movie TMDB id agreeing with the TMDB document. The commit now includes the verified `letterboxd` claim (the proof already established the lid) under decision 3, instead of the alias alone followed by a later ADR 0184 step. The Watchlist freshness path is otherwise unchanged and has no dependency on the TMDB-first route.

**TMDB-first** (Discovery, and the durable handoff of decision 9) receives a verified movie id and needs the Letterboxd state. The operation is the documented shortcut `/tmdb/<movie id>`, which is a **resolve-or-import**: it can make Letterboxd import the film and then redirect. It is therefore modelled as a third-party operation with a side effect, not as a read-only lookup:

- **"once" means reuse of a valid settled result**: a verified relation is reused and never re-requested. A temporary or uncertain result (transport failure, pending or incomplete import, unreadable answer, a lost response to the import request) is **not** settled: it is retried under the normal bounded backoff and the shared cooldown, and a lost response is reconciled by **reading** the landing page and the current state first, never by blind replay of the import request. No permanent absence cache is created;
**Amended in scope by [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) (Accepted 2026-12-13): the automatic reverse lookup, its authorized transport and activation are cancelled (decision 5 of ADR 0256); the browser shortcut stays a user link, not proof.** Original text, superseded in that scope and kept as history: - it runs only through an **authorized transport** under a scoped activation. The shortcut being documented for a browser is not permission or capacity proof for unattended bulk calls; the authorization, the rate and the owner of that upstream side effect are an explicit gate of slice S4, and no call is made by this record or before that gate;
- it honours the existing shared `letterboxd` cooldown (a 429, 403 or challenge pauses the scope), the transport/not-now/gone/definite classes (ADR 0207 decision 4b) and yields to Watchlist checks.

A relation is **verified** only when, together: the answer lands on `/film/<slug>/` with a complete body and no challenge page; the page's own `data-tmdb-id` equals the requested id and its TMDB type is `movie`; the lid is read from the page's own `url-field-film-N` value and the `og:url` path equals the landing path; and the ledger veto and the claim predicates of ADR 0184 hold. A further `boxd.it/<lid>` hop is not required for a relation verified this way and is added only if fixtures show a mismatch the page fields cannot detect.

| Observation | State | Result |
| --- | --- | --- |
| verified relation as above | `letterboxd` verified | commit under decision 3 |
| challenge, 403, 429, timeout, 5xx, network error, import not completed or still pending | `unresolved` (temporary) | no Film, no attempt spent, cooldown and backoff |
| several candidates, slug/lid/TMDB disagree, TV/movie mismatch | `conflict` (ambiguity) | no Film; evidence retained; owner review class |
| an **explicit policy refusal** that Letterboxd documents (Video, Adult, TV, a refused import) | typed `refused` evidence, state stays `unresolved` | recorded with its class and time; **not** permission to mint and **not** proof that no lid exists: the support article allows a manual import of eligible missing movies and of Video entries with theatrical release dates, and a policy or temporary import failure does not establish absence of a pre-existing lid |
| a generic 404 or refusal, an unclassified answer | `unresolved` | **never** `proven_absent` |
| (no row enables `proven_absent`) | disabled, fail-closed | enabling needs decision 6's conditions |

**Amended in scope by [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) (Accepted 2026-12-13): a TMDB-first input with one verified, eligible TMDB movie admits the Film with the Letterboxd id unknown; it is no longer pending for a lid, and the two-verified-id path stays the LID-first path.** Original text, superseded in that scope and kept as history: The normal admission is the **two-verified-id path** (TMDB and lid both verified). A TMDB-first input whose lid is not verified creates no Film and stays pending as visible work state.

**Inferred pairs** (ADR 0104/0105) are not verification and are not allowed to attribute anything before verification. For an export item with its own code `A` and a title/year candidate `n`:

- the pair is a **candidate**. It settles only when the **original source reference `A` is itself verified**: the LID-first proof of `A` returns a TMDB id `n'`. If `n' = n` the candidate is confirmed and `A` is admitted under decision 3 (an existing Film for `n` is reused, and the lid claim is added by that evidence). If `n' ≠ n` it is a **conflict**: the candidate is refused, the candidate and the export facts are preserved as evidence, and `A` is never settled with a different lid's result;
- a reverse lookup of `n` that returns a lid `B` proves `n ↔ B`, **not** that the rating for `A` belongs to `n`. It may be used only as a cross-check and settles `A` only if `B` equals `A` (the same `boxd.it` code, or a proved short-code or redirect equivalence);
- an item with an **unknown or unproved original code** stays a candidate (`needs_review`); nothing is admitted or linked for it;
- an **existing candidate Film** for `n` is not attached to `A` without that verification;
- the **pre-canonical effect retires too**: the inferred mark and the Ratings link `A` to `n` written by `linkEffects` before the canonical batch are not written until the original reference is verified. Until then the export's rating facts stay observations keyed by `A` (INV-4); links and marks already written are preserved unchanged as lineage. This touches the Ratings domain's linking and is therefore coordinated with the personal-facts domain ADR; it is a prerequisite of the adoption slice, not an assumption.

### 5. Commit-time constraints

The batch asserts, inside the fenced commit: the marker generation; the per-Film revision CAS of every touched Film; no `film_redirect` source; the owner sets of decision 3 for each claimed scheme; the single-valued guard; the unique owner of every claim (`film_external_id_one_trusted` already enforces one trusted owner per scheme and value); the ledger veto and revocation predicates of ADR 0184 / [AIR-624](https://trello.com/c/g3Ka7qFa); retirement of a claimed TMDB movie id; the exact proof digest recorded for each claim; and **every owned attempt** of decision 7. A failed assertion fails the whole batch, rereads, re-plans (a Film that now exists becomes an existing-Film outcome) and never partially writes.

### 6. Typed absence and refusal: fail-closed, no rule enabled

**Amended in scope by [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) (Accepted 2026-12-13): no reverse lookup or negative-proof rule is needed for admission; an unknown Letterboxd id is read as `missing`, never persisted and never absence; typed refusal evidence already stored stays history.** Original text, superseded in that scope and kept as history: An explicit upstream refusal is **typed evidence** (answer class, observation time, proof-rule version and digest) and is read by humans and later rules; it is never by itself permission to mint and never proof of absence. `proven_absent` is part of the INV-2 model, but **this record enables no proof predicate**. A rule is enabled only when a concrete affirmative proof exists, is independently justified, and its specific semantics are approved under INV-2; until then the negative branch stays fail-closed and a TMDB-first input without a verified lid remains pending. Whenever a rule is later enabled it is valid only while the upstream coverage it observed is unchanged (rule change, an upstream coverage or import-policy change, a TMDB movie/TV reclassification, an owner request, or a later verified relation, which attaches to the same Film), and a withdrawal is the ledger's scoped withdrawal (ADR 0213 decision 6). Absence is per deterministic key and never "not checked" (ADR 0215 decision 8).

No hypothetical negative control is a prerequisite of anything, no research is commissioned, no new eligibility exclusion is created (decision 4 reuses `policyExcludedPresentedFilm` and the existing movie/TV separation) and no extra owner decision is requested now. If a real eligible movie that Letterboxd cannot resolve occurs, only that concrete case is raised to the owner. It stays pending, visible with a typed reason, under the existing attempt cap and the existing owner-review class. Current production behaviour is unchanged until the gate's cutover.

### 7. Cross-scheme concurrency: ordered reservation, no hold-and-wait

Receipts give one `operation_key` per row and uniqueness per `(origin, operation_key)` for unresolved rows; they are not global identity locking. The coordinator today picks the lid key before it reacquires the source. The protocol below is executable on those primitives and adds no table:

- **One namespace.** The admission keys `admission:lid:<lid>` and the new `admission:tmdb:<n>` live under **one origin** (the existing admission origin); the Discovery adoption slice moves its admissions onto it. Receipts of other origins stay as history. This is an amendment of ADR 0207 decisions 2 to 4, not a retain.
- **Total order.** Keys are ordered by the string order of the key (`admission:lid:` before `admission:tmdb:`). An attempt acquires keys in ascending order.
- **Start.** An attempt reserves the key of the identity it knows first: a LID-first attempt the lid key, a TMDB-first attempt the TMDB key. The unavoidable duplicate work is the initial independent discovery before the pair is known (a page check and a reverse lookup may both run); nothing here promises zero duplicate upstream calls.
- **Upgrade when the other key becomes known.** If it sorts after the held key, the attempt reserves it as a second receipt row for the same target (a non-blocking insert guarded by `operationHistoryCondition`) while keeping the first. If it sorts **before** the held key, the attempt **releases** the held key (the existing abandon of its own receipt), reserves the lower key and then the higher one in order. The proof it already obtained is kept in the attempt (`pendingEvidence`); only cheap reservations repeat. An attempt never waits on a lower key while holding a higher one, so no cycle of waits can form; the wait on a higher key ends when its holder commits, releases or expires.
- **A live reservation of either key is `in_flight` for the other source.** From that moment the second source makes no external call for that movie or lid. Expiry and crash use the receipt's attempt window and the existing `reconcile` (validate against current state, abandon or replay).
- **Commit.** The canonical batch asserts that **each** owned receipt is the current pending attempt of this request and marks both applied in the same batch (the applied tail is extended from one receipt to the owned set). A stale attempt writes nothing; a late writer's stale plan fails its owner and revision assertions and becomes the existing-Film outcome.
- **Per-Film isolation and systemic stop** ([ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md), [AIR-711](https://trello.com/c/f4Q3DTBX)): one Film's refusal, unreadable proof or conflict never blocks the others; a closed marker, a moved generation or a failed fence still stops the pass.

The focused offline cases (LID-first then TMDB known, TMDB-first then lid known, simultaneous, crash after the first reservation, expiry during an upgrade, lost reply, late writer) are **planned** as fixtures of slice S2; none has been run for this record, and no fairness guarantee is claimed beyond the bounded wait.

### 8. Readers

`getById`, `getByLID` and `getByTmdbId` stay ordinary indexed reads of one Film with no external call, no write and no cross-domain attribution; typed missing, conflict and unavailable are preserved. Historical reconciliation and merge logic is not hidden inside a runtime reader.

### 9. Producers, the `film_facts` bypass and the durable handoff

Every producer that writes facts about a Film uses `requireExisting: true`. The selection must match the **actual writer**, not widen it. Facts at `main` (`src/canonical-producer-workflow.js`, `planFromSealed`, `acquireSealedSnapshot`): the Producer's film targets are the **listed Watchlist ids** (`idsOf(watchlist, members, resolved)`); a programme-only EPG film "never becomes a target" (comment at the snapshot); source identity is resolved for the listed raw ids by `resolveSourceIdentities`, and a refused raw id fails the whole snapshot closed (`producer_identity_*`) **before any `film_facts` unit or receipt exists**, while `resolveSourceIdentitiesEach` (ADR 0203) answers each raw id on its own. Today a producer that never creates a Film refuses a missing one before any receipt exists (`src/canonical-producer-adapters.js:75`), so a plain refusal is not durable work. The contract:

- **Source eligibility is unchanged.** The existing sources decide what is eligible: Watchlist membership and the Discovery verified-movie admission. The Producer's owed targets and children are exactly the units its plan already derives for listed Watchlist ids; this record adds no population, no priority and no new target class. A programme member that is not listed stays outside the Producer, and no raw id or arbitrary programme member is proof of anything.
- **Selection of owed admission work** is a bounded indexed read of **eligible verified source facts**, not an anti-join of the published generation: (a) a listed Watchlist id that the identity resolution answers as verified movie or lid but with **no trusted owner** (existing-owner and missing-child cases are the Producer's ordinary units and are not admission work); (b) a Discovery verified movie key without an owner (the existing sweep). A raw Watchlist key whose identity is **unresolved or refused before planning** is not selected by the Producer at all: it stays the Watchlist's own LID-first admission work (`watchlist_admission_pending`, ADR 0232), with ADR 0228's per-raw-source isolation preserved; the whole-snapshot fail-closed on a refused id is an existing behaviour that this record neither widens nor relaxes.
- **Retry owner** is the admission coordinator (keyed receipts, attempt windows, next-due times); the unit is refused per unit (`film_person_precondition`, counted and visible).
- **Resumption.** After a successful commit the owner exists and the original film-side facts are applied by the Producer's own due selection of that generation, with the current generation and rollover witness unchanged and no false completion: a snapshot or run is not reported complete while an owed unit is outstanding. No new scheduler and no new queue are introduced. The required stage of the [ADR 0238](0238-canonical-producer-fast-recovery-on-the-existing-tick-and-unbounded-epoch-identity.md) fast recovery and the no-loss mechanism are **activation prerequisites of S8** (graph below); if the run record cannot carry an owed unit durably, the one justified addition is a typed `awaiting_admission` state on the unit's receipt, decided from the S8 design, not assumed.
- **Acceptance is no-loss and recovery, not a delay measurement:** an owed unit is neither dropped nor stuck after a failed admission, a restart and a lost reply, and it resumes after admission.

### 10. Retirement

| Replaced | Exit condition |
| --- | --- |
| The `film_facts` Film-creating branch | no producer path calls the writer without `requireExisting`, proven by the slice test and the code search, **after** the handoff of decision 9 is accepted |
| The alias-only `letterboxd_short_code` as the stand-in for a verified lid claim in readers | every verified admission writes the claim and no reader needs the alias for identity |
| The Ratings-specific bridge as a **permanent prerequisite** of a lid claim ([AIR-624](https://trello.com/c/g3Ka7qFa) scope) | the admission proof carries the claim; the bridge stays the repair path for historical Films only |
| The trusted-claim effect **and the pre-canonical Ratings-link effect** of the inferred import, and its R2 receipt branch (ADR 0105) | the inferred route yields candidates only; history is preserved |
| The Watchlist handoff and acknowledgement of [ADR 0232](0232-watchlist-admission-wakes-discovery.md) | **not retired by this record**: see decision 11 |

### 11. Watchlist freshness and the handoff

[AIR-697](https://trello.com/c/hgcBWBXg) and [ADR 0232](0232-watchlist-admission-wakes-discovery.md) are retained as written. The occurrence (the `watchlist_change` row), the acknowledgement that settles only when every relevant slot of the pinned generation is assigned or positively absent, the preserved SLA clock (`letterboxd_slot.closed_at`) and the absence of intentional waits are requirements on admission, not mechanisms it replaces. Unified admission does not replace the specialised handoff; a future simplification must prove an equivalent settle rule and the same clock before it can retire it. Because the retained schema is not active, S13 delivers it before an end-to-end SLA is claimed or the handoff is retired. The LID-first path has no dependency on the reverse lookup. The remaining coupling is indirect, through the shared `letterboxd` scope, and is handled by priority and cooldown (decision 4), not by a cap fixed here.

### 12. What is not decided here

No schema, migration, flag, Scheduled Task, backfill or cutover; no activation of any lid-only branch; no change to any card, held SQL or open PR; no repair of data that already exists; no upstream call; no change to INV-2.

## Scenario matrix

| Scenario | Outcome and mechanism |
| --- | --- |
| TMDB-first and LID-first for one new movie, simultaneously | ordered reservation: the second source is `in_flight` or replays as the existing owner; owner resolution and assertions allow one commit with both claims |
| Both ids verified | one batch writes Film (or the one owner), claims and evidence |
| Existing owner with another id spelling | reused irrespective of spelling; missing claims added by verified evidence |
| TMDB claim on one Film, lid on another | `conflict`, nothing written |
| A second trusted value of a single-valued scheme | `conflict` by the explicit assertion |
| Lid verified, TMDB proven absent | dormant lid-only branch only; not activated here |
| TMDB verified, lid not verified | no Film; pending as visible work state; no proof rule enabled (decision 6) |
| Temporary failure, import not completed, lost import response, ambiguity, policy refusal, generic 404 | no Film, no second Film; `unresolved` or `conflict`; bounded backoff and read-first reconcile, or owner review; a refusal is typed evidence only |
**Amended in scope by [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) (Accepted 2026-12-13): a verified eligible movie without a Letterboxd id is admitted TMDB-only, not pending.** Original text, superseded in that scope and kept as history: | Real eligible movie Letterboxd cannot resolve | stays pending and visible; raised as a concrete owner choice only when it occurs |
| Parallel attempts, replay, lost reply, late writer, crash mid-upgrade | keyed receipts, ordered reservation, in-batch assertions of every owned attempt, expiry and reconcile |
| Existing Film gets a verified second key | verified evidence and owner assertions only; a key held elsewhere is a conflict |
| Redirect, revocation, correction | ledger withdrawal and `film_redirect`; no arbitrary merge |
| Ordinary lookup | indexed, no write, no external call |
| Producer meets an unknown key | refused per unit; owed work selected from eligible verified source facts; never mints; unresolved raw Watchlist ids stay Watchlist admission work |
| One failed Film | other Films proceed; systemic stop preserved |
| Watchlist freshness | LID-first path unchanged; ADR 0232 occurrence, pin and clock preserved |
| Downstream facts | personal, prediction and availability facts are related to the returned `film.id`; admission neither manages nor waits for them |
| Inferred pair: unknown original code, false match, existing candidate Film | candidate only; settles only when the original code is verified; mismatch is a preserved conflict |

These rows are **planned fixtures**, not proof performed; no runtime conformance is claimed.

## Alternatives considered

- **Admit on a verified TMDB id with `lid=unresolved` as a typed state.** Rejected here: it weakens INV-2 and decision 3 of ADR 0237 for a hypothetical outage, and an owner-gated merge does not replace preventive convergence. It returns only as an explicit decision if a real case proves the strict gate cannot be satisfied, and any proof predicate needs its own approval under INV-2.
- **One shared admission-work table keyed by (scheme, value).** Rejected unless the slices find a convergence gap that indexes, receipts and ordered reservation do not close.
- **A new resolver service over the historical holders.** Rejected: contradicts reuse.
- **A mandatory `boxd.it` hop after every reverse lookup.** Not adopted without a necessity argument.
- **A research capture of the shortcut before this ADR.** Declined (see Evidence); the unresolved question is isolated to the real-case exception of decision 6.
- **Unconditional "same id" convergence without owner resolution.** Rejected: the owner of a historical Film can have another spelling.

## Consequences

Advantages: one place that creates Films and writes their identity; no window between a Film and its verified lid; owner resolution that works across schemes and spellings; the `film_facts` bypass and the inferred attribution retire; INV-2 is unchanged.

Costs and risks: the TMDB-first route is a third-party side effect that needs its own authorization, transport and cooldown; a parser extension touches code shared with the live movie path and needs regression fixtures; the ordered reservation needs an extended applied tail and focused cases; the typed-absence reader needs its own ADR 0215 amendment; the inferred-import change touches the Ratings domain's linking; the durable handoff may need one typed receipt state; the rate of new TMDB-first admissions is unknown.

## Delivery graph (no card is created, no SQL number or ADR number is reserved by this record)

Design dependencies are the decisions above. **Code** slices are offline and inert; **activation** slices each have an explicit prerequisite set, a named old-writer fence (a marker or flag that makes the replaced path refuse after cutover), a rollback boundary and their own gate. LID-first adoption is not blocked by the reverse route.

| Slice | Content | Prerequisites | Kind and boundary |
| --- | --- | --- | --- |
| S1 | parser: `pageEvidence` reads `url-field-film-N` and `og:url`; regression fixtures from the AIR-678 markup; existing outputs unchanged | none | code, inert; rollback = revert |
| S2 | owner resolution and commit of decisions 3 and 5; ordered reservation and the N-receipt applied tail of decision 7; the planned fixtures | this ADR Accepted | code, dormant; no data change |
| S3 | typed evidence family and reader (ADR 0215 amendment): `verified`, typed refusal evidence, the `proven_absent` state **modelled but with no enabled rule**, validity fields for a future rule | S2 | code, dormant |
**Amended in scope by [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) (Accepted 2026-12-13): S4 is cancelled; the dormant code already delivered is retired by decision 6 of ADR 0256.** Original text, superseded in that scope and kept as history: | S4 | reverse-route adapter: resolve-or-import model, response classification (refusal is typed evidence), authorized transport, cooldown, bounded backoff and read-first reconcile of a lost response; fixtures only | S1, S2, S3 | code, dormant; its **activation** needs the explicit authorization of the upstream side effect |
| S5 | **LID-first adoption** (Watchlist, Diary, rated archive) writing both claims in one batch | S2, S3 | activation per source; old writer fence; not blocked by S4 |
| S6 | inferred route: candidates, original-code verification, retirement of the pre-canonical link effect | S2, S5, coordination with the personal-facts ADR | activation; Admin action contract preserved |
**Amended in scope by [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) (Accepted 2026-12-13): prerequisites are S2, S3 and S5 (S4 removed); a verified eligible TMDB movie commits through the existing unified commit with the Letterboxd id unknown.** Original text, superseded in that scope and kept as history: | S7 | **TMDB-first adoption** (Discovery through the commit; requires both ids verified, otherwise pending) | S2, S3, S4 activated, S5 | activation; the real-case exception of decision 6 handled when it occurs; no negative-proof rule |
| S8 | `film_facts` with `requireExisting` and the durable handoff of decision 9 (selection from eligible verified source facts) | S7 and S5, the required stage of ADR 0238 fast recovery activated, the no-loss mechanism and its acceptance test, and the **actual handoff and acknowledgement schema of ADR 0232 delivered and active** (S13) | activation; old writer fence on the Film-creating branch; no false completion |
**Amended in scope by [ADR 0256](0256-a-verified-tmdb-movie-admits-a-film-and-the-letterboxd-id-is-added-only-by-letterboxd-first-proof.md) (Accepted 2026-12-13): prerequisites are S2 and S3 (S4 removed); the read-only reconciliation uses stored facts only, and a Film with a TMDB claim and no lid claim is not a gap by itself.** Original text, superseded in that scope and kept as history: | S9 | historical reconciliation dry run (read-only: a resolve-or-import request is **not** read-only merely because it is an HTTP GET and needs its own scoped authorization, so the dry run uses only stored facts and ADR 0184 repair candidates until S4 is authorized): collisions (historical `film:<lid>` Films, non-literal owners), Films with a TMDB claim and no lid claim (reverse proof for missing lids needs S4; ADR 0184 repair where a Ratings link exists), inferred-trusted claims; lossless, redirect and preserve | S2, S3, S4 | read-only first |
| S10 | data apply from the S9 dry run | S9 | owner-gated L2 or L3 plan with rollback |
| S11 | retirement of decision 10 items, with readers and writers proven absent | S5 to S8, S10 | per item exit condition |
| S12 | final acceptance on natural events, no manufactured faults | S11, S13 | closes the admission defect, not this ADR |
| S13 | **ADR 0232 handoff and acknowledgement schema** (the retained contract: occurrence, acknowledgement that settles when every relevant slot of the pinned generation is assigned or positively absent, the `closed_at` clock): its real outstanding schema and activation work, delivered after the foundation (S2, S3, S5) and before any end-to-end SLA claim or retirement of the handoff. It **re-scopes AIR-743 rather than duplicating it**, designed against the admission state and not the held files; the AIR-697 and AIR-711 obligations and the actual prerequisites are reconciled at decomposition | S2, S3, S5 | code then activation; owner-gated schema apply; no claim of SLA before it |

### Amendment (2026-12-08, Product Owner, simplified option A — AIR-828/S5c only)

**Approval source:** [Product Owner disposition, 8 December 2026](https://github.com/vladimino/iptv-watchlist/pull/1349#issuecomment-7513325896) (simplified option A accepted for AIR-828/S5c only).

For the rated-archive source only, the delivery graph's named old-writer fence above is satisfied by the ordinary reviewed merge and deployment of the sole-caller replacement in the existing owner Admin synchronous identity-step endpoint: after deployment the serving code contains no rated fresh-admission path but the new one. No marker/flag gate, dedicated stop/drain window, attestation, mandatory pre-deploy natural candidate or artificial canary is required. The small straggler risk is accepted explicitly: a request already in flight on the previous serving version at deploy instant may complete an old-style admission; the shared `admission:lid:<code>` reservation and both batches' keep-first/owner assertions make the next attempt attach or present rather than duplicate (the wiring fixtures prove both orders). A marker read is not claimed as a version fence. Existing protections remain unchanged: S2's atomic fences and ordered reservations, candidate CAS/intents, exact-check recovery with kept-legacy-evidence precedence, terminal guard binding, and the rollback limits (a committed unified admission is never undone by a code revert). Functional acceptance follows the next natural owner use of the existing endpoint: read the actual outcome/owner, exact proof, relevant receipts and the rating/candidate tail; already-present is not new-commit proof and leaves verification pending if no new commit occurs; no request is forced for verification. This amendment is scoped to S5c rated archive only — S5a/S5b and every other activation slice keep the delivery-graph fence requirement unchanged. All prior decisions of this record are preserved.

### Amendment (2026-12-08, Product Owner, option A — AIR-827/S5b only)

**Approval source:** [Product Owner decision, 8 December 2026](https://trello.com/c/tIMnPvrM#comment-6b17dc90fb8f937f3a6f13a7) (option A accepted for AIR-827/S5b: ordinary delivery without additional switch mechanisms, with natural production verification).

For the scheduled Diary bridge source only, the delivery graph's named old-writer fence is satisfied by the ordinary reviewed merge and deployment of the single-winner branch in the shared Diary check (`resolveAtD1`, `ratings_diary` route): after deployment the serving code admits Diary rows exclusively through the unified coordinator. No marker/flag gate, dedicated stop/drain window, attestation, mandatory pre-deploy natural candidate or artificial canary is required. The small straggler risk is accepted explicitly: a Diary check already in flight on the previous serving version at the deploy instant may complete an old-style admission; the branch predicate and the unchanged marker generation are NOT claimed as a fence against that version. Ownership and atomicity remain with the existing shared protections — the scheduled run lease, the per-lid check reservation (`checkId` + `effectGuard` asserted in the coordinator commit batch), the coordinator's ordered key reservations, and D1 constraints (unique trusted claim per scheme/value, keep-first admission row) — which make a straggler commit converge (the next attempt attaches or presents) rather than duplicate. Existing protections remain unchanged: the step budget and entry token CAS, terminal decision binding, attempt classes (transport stops uncharged), Personal-facts authority (facts are durable before the check and are not rewritten by admission), legacy pending-evidence obligations read first by the previous path, and the rollback limits (a committed unified admission is never undone by a code revert). The original acceptance plan called for the next natural applicable Diary admission: read the actual outcome/owner, both verified claims, the page-check evidence, the relevant receipts, the settled entry/link and Personal-fact correctness. See the subsequent S5b acceptance-only disposition below; no run is forced for verification. This amendment is scoped to S5b Diary bridge only — S5a and every other activation slice keep the delivery-graph fence requirement unchanged, and the S5c amendment above is not extended by it. All prior decisions of this record are preserved.
### Amendment (2026-12-08, Product Owner, simplified option A — AIR-826/S5a only)

**Approval source:** [Product Owner disposition, 8 December 2026](https://github.com/vladimino/iptv-watchlist/pull/1368#issuecomment-7516093803) (simplified option A accepted for AIR-826/S5a only).

For the Watchlist source only, the delivery graph's named old-writer fence above is satisfied by the ordinary reviewed merge and deployment of the sole-route replacement in the shared identity check: after deployment the serving code contains no Watchlist fresh-admission path but the new one. No marker/flag gate, dedicated stop/drain window, attestation, mandatory pre-deploy natural candidate or artificial canary is required. The small straggler risk is accepted explicitly: a Watchlist check already in flight on the previous serving version at the deploy instant may complete an old-style admission; the shared `admission:lid:<lid>` reservation and both writers' keep-first/owner assertions make the next attempt attach or present rather than duplicate. A marker read is not claimed as a version fence. Existing protections remain unchanged: S2's atomic fences and ordered reservations, the shared check reservation/effect guard, the caller budget, the ledger token settlement and kept legacy obligations/intent, and the rollback limits (a committed unified admission is never undone by a code revert). Functional acceptance follows the next natural Watchlist admission in an ordinary Sync slot: read the actual outcome/owner, both claims, the exact proof evidence, coherent receipts, the bridge link and the guarded ledger settlement; already-present is not new-commit proof and leaves verification pending if no new commit occurs; no request is forced for verification. This amendment is scoped to S5a Watchlist only — S5b keeps its own disposition, the S5c amendment above is unchanged, and every other activation slice keeps the delivery-graph fence requirement unchanged. All prior decisions of this record are preserved.

Existing cards, with a concrete recommendation each (no status change is made here):

- [AIR-624](https://trello.com/c/g3Ka7qFa): keep; its ledger veto, revocation and scope are required by S2 and S3, and the Ratings bridge stops being a permanent prerequisite of admission (decision 10).
- [AIR-697](https://trello.com/c/hgcBWBXg): keep as an **outstanding obligation** (SLA clock, no intentional waits, Watchlist occurrence and pin). S5 does not deliver it; it is delivered only with S13, and no end-to-end SLA is claimed before that.
- [AIR-711](https://trello.com/c/f4Q3DTBX): keep as an **outstanding obligation** (per-unit refusal, systemic fail-closed, per-raw-source isolation). S2 and S8 must not regress it and do not by themselves deliver it.
- [AIR-743](https://trello.com/c/4WmOiVM0): currently held, and ADR 0232's handoff and acknowledgement schema is **not active**. The retained contract therefore has real outstanding work: **S13** is the proposed card for it. Recommended disposition: keep AIR-743 suspended until S2, S3 and S5 provide the foundation, then re-scope it into S13 against the admission state (the held `0058`/`0059` files are not reused as written); S8 and the retirement of the handoff depend on it. No card or SQL changes are made here.
- [AIR-710](https://trello.com/c/EUgZ2PX0): the held `0060` file rebuilds the producer outcome table for ADR 0228 decision 17 repair counters. It is not the vehicle for decision 9's owed unit; keep suspended, and design any durable owed state in S8 from the actual need.

## Amendments to Accepted records (in effect since the 2026-12-05 acceptance, through this list only)

| Record | Clause | Disposition |
| --- | --- | --- |
| [ADR 0237](0237-d1-native-target-architecture.md) | INV-2, decision 3, decision 8 | **Retain**; this record realizes decision 3 and the retirement of the `film_facts` exception |
| [ADR 0207](0207-letterboxd-admissions-coordinated-in-d1-only.md) | decisions 2, 3, 4 | **Amend**: the common operation key set gains `admission:tmdb:<n>`, both keys live under one origin, and the reservation order and upgrade rule of decision 7 replace the single per-lid guard for attempts that learn a second key. Decision 4b classes are retained |
| [ADR 0217](0217-source-independent-film-admission.md) | decision 5 (per-lid guard), decisions 5b and 9 (inferred route) | **Amend** only those clauses; H1, the dormant lid-only branch and decision 8d (the minting fence in `writeFilmFacts`, kept as defence in depth) are **retained**; no reactivation |
| [ADR 0184](0184-ratings-confirmed-letterboxd-claim-on-existing-film.md) | claim planner, ledger veto | **Retain** veto, revocation and explicit scope; **amend**: a lid verified by the admission proof may be claimed in the admission batch |
| [ADR 0166](0166-diary-rated-only-identity-bridge.md) | the alias-only decision | **Amend** (the deferred claim is written at admission) |
| [ADR 0213](0213-film-identity-evidence-ledger.md), [ADR 0215](0215-identity-evidence-full-model.md) | decisions 3 and 8 | **Retain**; **amend** with the typed-absence and refusal evidence family, its validity and its reader |
| [ADR 0104](0104-inferred-letterboxd-identity.md), [ADR 0105](0105-live-catalog-input-and-tmdb-search-admission.md) | the trusted-claim effect and the pre-canonical link effect | **Supersede those effects only**; inferred marks and evidence are preserved |
| [ADR 0232](0232-watchlist-admission-wakes-discovery.md) | all | **Retain** (not replaced; decision 11); its handoff and acknowledgement schema is not yet active and is delivered by S13 |
| [ADR 0216](0216-canonical-film-lifecycle-and-unified-read-contract.md), [ADR 0186](0186-letterboxd-sync-and-independent-watchlist-authority.md), [ADR 0222](0222-letterboxd-import-coordination-documents-in-d1.md), [ADR 0227](0227-commit-time-compatibility-fence-for-identity-evidence-writers.md), [ADR 0228](0228-per-film-identity-isolation-in-the-canonical-producer-pass.md) | all | **Retain** |

## Current and target

```mermaid
flowchart TD
    disc["Discovery admission"] -->|"owner by TMDB claim, else film tmdb n"| film[("Film")]
    ff["Producer film_facts unit for an EPG film"] -->|"no requireExisting, may create"| film
    lbf["Watchlist, Diary, rated archive"] -->|"page check, TMDB claim, lid only as alias"| film
    inf["Inferred import, owner Admin action"] -->|"Ratings link first, then trusted TMDB claim"| film
    film -->|"verified lid added later, separate batch"| lidclaim["letterboxd claim, ADR 0184"]
```

```mermaid
flowchart TD
    lid["LID-first: Watchlist, Diary, rated archive"] --> adm["Admission coordinator, ordered keys"]
    tmdb["TMDB-first: Discovery"] --> adm
    inf["Inferred pair: candidate only"] -->|"original code verified first"| adm
    unk["Producer unit for an unknown Film"] -->|"refused per unit, owed"| sel["Selection from eligible verified source facts"]
    sel --> adm
    adm --> own{"owner sets of all verified claims"}
    own -->|"one owner, any id spelling"| attach["same film.id: add verified claims"]
    own -->|"no owner and valid proof"| mint["mint film tmdb n"]
    own -->|"two owners or second trusted value"| conf["conflict, nothing written"]
    own -->|"unresolved, refusal evidence, or lid not verified"| work["pending work state, no Film"]
    attach --> batch["one fenced batch: claims, evidence, typed state, receipts"]
    mint --> batch
    batch --> film2[("Film: one film.id")]
    film2 -->|"owner now exists"| prod["Producers: requireExisting, resume owed units"]
```

## Recovery and migration boundary

This record is documentation only; reverting it is an ordinary reviewed documentation revert and changes no data. It authorizes no schema apply, migration, flag, Scheduled Task, backfill, cutover, upstream call, import request, retry or lease reset. Each activation slice has its own recovery boundary and old-writer fence; a code rollback never reverts D1 or R2 data or markers. Existing behaviour, including the Film/Person authority and every Accepted fence, stays until a gated cutover.

## Evidence

- **Original decision:** Accepted 2026-12-05 by the Product Owner, option A, recorded by the Delivery Controller ([comment](https://github.com/vladimino/iptv-watchlist/pull/1248#issuecomment-7440361981)). Review provenance on [AIR-775](https://trello.com/c/JrqUlFXd), kept distinct: the Coordinator's Concept Review (direction level PASS); the owner's feedback, relayed by the Coordinator, that rejected a redundant research brief and pointed at existing code and audits; the Coordinator's instruction to advance to this ADR; and the independent architecture review of this PR at head `b159d3b` (HOLD, with blocking findings now addressed here). The owner's decision on this ADR is the linked comment, and it authorizes implementation of the approved design only, not any production activation, migration, backfill, upstream resolve-or-import, data apply or other named operational gate (each slice keeps its own gate).
- **Implementation:** none yet. Acceptance authorizes implementation, tests and delivery of the approved S1 to S13 graph through the ordinary routine delivery path, with the activation gates of the delivery graph unchanged.
- **Dated verification:** offline code reading at `main` `2c5a063`; [AIR-678 real-markup evidence](../evidence/letterboxd/air-678-h1-real-markup-2026-11-27.md); the AIR-627 and AIR-659 results quoted from their Trello comments; the two Letterboxd documentation pages as cited by the review and **not fetched** here. No production readback, no upstream call. GitHub Mermaid rendering QA passed on the reviewed head `d4db46a` and the post-merge head, and exact-HEAD CI is recorded on the PR; neither is a runtime conformance claim.
- **Uncertainty:** the activation of the inferred import and of every admission marker (live facts, not read); how Letterboxd answers a refused or pending import (no recorded evidence); whether a real eligible movie exists that Letterboxd cannot resolve; the rate of new TMDB-first admissions; whether the durable handoff needs the typed `awaiting_admission` state; the planned fixtures have not been run.

## Follow-ups

Delivery cards are registered only after acceptance, one slice at a time (S1 to S13). AIR-768, AIR-769, Canonical Person, Events and AIR-772 recovery stay independent and unblocked.

### Amendment (2026-12-08, Product Owner, code-based acceptance — AIR-827/S5b only)

**Status: Accepted.** **Approval source:** [Product Owner decision, 8 December 2026](https://github.com/vladimino/iptv-watchlist/pull/1367#issuecomment-7523590471). The owner accepts AIR-827 on independent real-schema implementation review, exact-head passing CI, successful merge/deploy, L0 smoke and the healthy ordinary post-deploy Diary cycle. The rare first natural applicable Diary admission is not a closure prerequisite: it remains an unobserved production effect and a nonblocking operational observation, not a proven live unified write. The original observation criteria and stop/investigate behavior remain valid when the case naturally occurs. Do not manufacture a candidate, force a run, or modify existing identities to obtain it. This changes acceptance only for S5b; all technical invariants, the previously accepted fence disposition and all other slices' gates remain unchanged.
