# AIR-897: X2 offline traces and the bounded read-only observation envelope (O1, O3) with the O2 alignment to D8b

Captured 12 Dec 2026 (UTC) on main `4f9303c6835e811c3f6258631331e35ddd8c2f86`. Level L0: repository code, schema and tests only. **No production read or write**, no live statement was run, nothing here authorizes one. This continues the [X2 coverage evidence](air-897-x2-model-metadata-coverage-2026-12-11.md) (delivered in PR #1458, second review PASS, X2 still **OPEN**) at the Controller's next step on the card: a concrete envelope for the observations X2 needs, and the two offline traces the Controller asked for. No new operator, no schema, no runtime wiring, no new dependency on D6 or D8b.

## 1. Offline trace: how `original` reaches `film.original_title`

| Step | Location | Fact |
| --- | --- | --- |
| Acquisition | `src/discovery.js:389-407` (`movieTitleSource`, `catalogFilmFromDetail`) | The TMDB detail (`ru-RU` request with `translations`) is read once. A Russian title is claimed only when the response lists a `ru` translation equal to `movie.title`. The proof carries `originalTitle` = the response's own `original_title`, "never the legacy `candidate.title` fallback". The record's presentation field `original` is `movie.original_title \|\| candidate.title`, an R2 display record, and may be the EPG candidate. |
| Admission input | `src/canonical-discovery-admission-producer.js:142-158` (`admissionInput`, `titleSourceOf`) | With an explicit, Russian, tmdb-sourced proof the admission title **is** `titleSource.originalTitle`; without the proof it is the entry's localized `title`. Tests: `tests/discovery-title-source.mjs:105-118`, `:215`. |
| Canonical write | `planAdmissionFilm` (`:55-58`) and `writeUnit` -> `mutateFilm` (`:66`) | Only fills a missing `film.original_title` (`needsTitle`), then `mutateFilm` stores it (`src/canonical-mutations.js:267`, `COALESCE(excluded.original_title, film.original_title)`). |

Result: a Film admitted by Discovery with an explicit Russian proof carries the TMDB `original_title` as its `film.original_title`. A Discovery Film without the proof, and any Film admitted from another source (`src/film-admission.js`, `src/film-admission-unified.js`) or later changed by a ranked writer, carries the admitted or fallback title, which is not equivalent to the original. Nothing stored on the `film` row says which case applies: the proof lives in the admission evidence and the receipt, not in a column the adapter reads. **G2 is therefore not closed universally**, and it is not a gap of every writer. Not proposed: redefining `original` as the admitted title, a new producer, or a new fetch. Direction recorded by the Controller and unchanged here: reuse the TMDB detail the Enrichment `core` part already fetches and the existing canonical Film writer with its owner precedence; whether and how is a decision for Enrichment and the Coordinator, not made in this card.

Limit: what the admission evidence and receipt store per Film (and whether an aggregate can read it without opening payloads) was not traced to the end. O3 below is therefore scoped to what is stored on `film` and `film_dimension`.

## 2. Offline trace: the real canonical boundary of the legacy EPG credits path

`src/canonical-producer-workflow.js:230-287` builds credit units from `peopleOf(film)`: the `directors` and `actors` lists of each published EPG film body (`byFilm`), keeping only entries whose id is a canonical person id. Units are `{personId, role}` pairs per Film, with the guards of the resolved identity. `:1049-1057` passes them (`persons`, `credits`, `personRows`) into the pass that goes through the canonical writers (`buildEpgPlan`, `runEpgProducerPass`); a Film body is read from the sealed published generation, not from the D1 admission payload. The D1 admission payload is not a credits source and must not be counted as canonical credits. The path runs only under the Film/Person marker `d1`/`open` and `env.PRODUCER_WORKFLOW` from the hourly `reconcileProducerChain`, dormant otherwise ([scheduling and orchestration](../../architecture/scheduling-and-orchestration.md), ADR 0141); the live state of those gates is a runtime read, not asserted here.

Consequence for O2: the cast an EPG body carries is whatever the body's `actors` list holds (a Letterboxd page parse keeps ten unless asked otherwise, `src/sources.js:366`; the Discovery projection keeps ten, `src/discovery.js:386`), and it reaches `film_person_credit` only through this producer. ADR 0244 names it: "EPG credits and person units from `peopleOf`: Film credits retire after C1 `credits` parity with full supported credits and Person fairness" (parity census). Whether a given Film's stored cast came from this path or from Enrichment is not recorded on the credit row.

## 3. O2 is the D8b census, not a second one

[AIR-817](https://trello.com/c/Rqg2B3EJ) (ADR 0244 D8b: "Full credits parity (census) and EPG credits retirement") measures exactly the O2 question: per Film, the current credits plan against stored credits. X2 consumes its result; it does not run or specify a parallel census. What X2 needs from that census, to be stated as acceptance input to the D8b owner, not as a prerequisite or a gate on D6/D8b:

- Plan identity: current `sourceVersion` and epoch, digest and `total` of the persisted `expected_json` chunk rows, superseded slots (`superseded_plan`) excluded.
- Pair coverage: every expected `(person_id, role)` pair against `film_person_credit`, with the count of missing and extra pairs per Film class, not a credit count and not "one slot `complete`".
- Typed gaps and absence from the plan (`gaps`, for example `directors_not_recognized`, `credits_namespace_not_applicable`), reported apart from "no plan yet" (no `credits` rows) and "plan incomplete".
- Aggregate output only (no Film id, title or name), with the snapshot or watermark it was read at.

If D8b's census lacks one of these, that is a concrete gap to raise with its owner, not a reason to add a census here. D6 catch-up progress is not X2 evidence.

## 4. Envelope O1: digest-bound proof of year, runtime, synopsis and genres

Question: for each of the four facts, how many Films are `present` and `bound` (a field row whose digest equals the digest of the normalized stored value), `present` and `unproven` (a value and no field row), `missing`, or `unknown` (`provenance_mismatch`). Row presence is not `bound` proof.

**Method (reuse, no new classification).** Run the adapter's own addressed statements and pure logic: `READ_STATEMENTS.film`, `.metadata`, `.fieldRows` and `.revision` of `src/prediction-model-input.js` for each page, and `buildModelInput` (exported, pure) with `normalizeValue` and `valueDigest` of `src/film-metadata-provenance.js:46-56`, taking only the four scalar facts of the result (the credit output of that call is ignored). Nothing is re-derived in SQL; no SHA is computed in SQL.

| Item | Specification |
| --- | --- |
| Denominator | Canonical Films that are not a redirect source: `film` rows with no `film_redirect.from_id` equal to the id. Reported with the total `film` and `film_metadata` counts and cross-read against the Film total of the existing read-only `--status` of `scripts/catalog-enrichment-universal-production.mjs` (D6 evidence, [air-814 plan](../catalog-enrichment/air-814-d6-operation-plan-2026-12-08.md)) so the two denominators agree or the difference is explained. Identity-refused Films (conflict, retirement) are classified by the same pages but reported separately, because X2 is not an identity census. |
| Pre-read bound (one statement) | `SELECT COUNT(*) AS films, (SELECT COUNT(*) FROM film_metadata) AS metadata_rows, (SELECT COALESCE(SUM(LENGTH(synopsis)+LENGTH(genres_json)),0) FROM film_metadata) AS payload_bytes, (SELECT COUNT(*) FROM film_metadata_field) AS field_rows FROM film`. It fixes the exact rows and bytes of the main read before it starts. If the plan cannot be stated from it, stop and report; no threshold is set in advance here. |
| Paging | Keyset by `film.id` (`id > ? ORDER BY id LIMIT 50`; 50 is the adapter's `FILM_CHUNK`, an engineering batch size, not a limit), one page at a time, no OFFSET. |
| Statements per page | key page 1, addressed `film` 1, `film_metadata` 1, `film_metadata_field` 1, `canonical_revision` 1 before and 1 after (the adapter's own witness order): 6 statements, so `6 x ceil(films/50)` in total plus the pre-read. |
| Rows and bytes | Rows read per page about `50 + 50 + 50 x (<= 6 field rows per Film) + 2 x 50 revisions`; total rows `~ films + metadata_rows + field_rows + 2 x films`; result bytes dominated by `payload_bytes` plus fixed per-row overhead. The exact numbers come from the pre-read; no estimate is claimed here. |
| Consistency | Not one atomic snapshot (D1 offers none across statements here). Each page carries the adapter's revision witness (token read before and after the Film rows); a Film whose revision moved is re-read once and, if it moves again, counted `moved` and excluded from the proof counts, never guessed. The Film/Person marker generation is read before the first and after the last page; a change invalidates the run. The result is page-consistent and dated, and states whether the D6 catch-up was open (from `--status`), because an open pass means the population is still moving. An atomic alternative exists (the fenced bulk capture of the V1 runner, [AIR-763](https://trello.com/c/ETPLQq6T), into a local replica) but copies every synopsis; it is the choice only if page-consistency is rejected. |
| Output | Counts by fact and proof only (`bound`, `unproven`, `missing` with reason, `unknown` with reason), `moved`, redirects excluded, identity-refused. No Film id, title, synopsis, name or digest value. |
| Writes | None. SELECT-only; the statement texts and the operator digest are pinned in the authorization request, in the pattern of the other read-only operators (strict D1 REST adapter). A new operator is a separate card; this PR delivers none. |

## 5. Envelope O3: characterize the provenance and exposure of `original`

Diagnostic only. It cannot establish that a value is the original-language title, and equality to the display title proves nothing (normal when the display title is the original). It answers how much of the population rests on which stored provenance.

| Item | Specification |
| --- | --- |
| Statement A | One aggregate over `film f LEFT JOIN film_dimension d ON d.film_id=f.id AND d.dimension='identity'` (primary key `(film_id, dimension)`), excluding redirect sources, grouped by `COALESCE(json_extract(d.provenance_json,'$.titleSource.source'),'(none)')` and by `original_title` NULL or blank versus present. `provenance_json.titleSource` is the ranking provenance read by `titleSourceOf` in `src/canonical-film-writers.js:47`. |
| Statement B (optional exposure indicator) | The count of present `original_title` values containing no Latin letter, labelled a non-proof indicator of exposure to a localized or fallback title; it is never used to assert language. |
| Cost | Rows read about `films` (one primary-key probe per Film into `film_dimension`); the pre-read count of section 4 gives the exact number. Two aggregate statements, no pages, no payload bytes beyond `provenance_json` of the identity row. |
| Consistency | A single aggregate statement is one read; dated, not related to the O1 pages. |
| Limit stated up front | A Film admitted by Discovery with the explicit proof (section 1) is not distinguishable on the `film` or `film_dimension` rows: the proof is in the admission evidence and receipt, which this envelope does not open. O3 can therefore show the `titleSource` distribution and the blank rate, not the TMDB-backed share. Closing that needs a separate trace of what the admission receipt stores per Film and a bounded read of it, and it is not specified here. |
| Output | Counts only. |

## 6. Authorization boundary and what remains open

- Every statement above is a SELECT, but a production read of D1 needs the Controller's explicit authorization naming the statements and the operator digest; none is given by this page or by the card. Nothing was run.
- Exact rows, bytes and latency are unknown until the pre-read count is executed; they are not estimated here.
- Open, to be settled with the observation handoff and not by this PR: whether the producer gates of section 2 are open in production and on how many Films the EPG path actually wrote credits; what the admission receipt stores about the title proof; the D8b census output format against the section 3 inputs.
- X2 stays open. O1 and O2 evidence plus a resolved `original` contract are the acceptance conditions, not these counts alone and not a threshold. No new prerequisite is added to P11 and no retirement dependency is introduced.

Documentation impact: this page, the [prediction evidence index](README.md) and the [evidence registry](../README.md); the [model-input reference](../../reference/domain/prediction-model-input.md) G2 and X2 paragraphs. No ADR, schema, runtime, Mermaid or runbook change.

[Registry](../README.md). No production write or read is authorized.
