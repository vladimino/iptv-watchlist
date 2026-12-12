# AIR-897: X2 offline traces and the bounded read-only observation envelope (O1, O3) with the O2 alignment to D8b

Captured 12 Dec 2026 (UTC) on main `4f9303c6835e811c3f6258631331e35ddd8c2f86`. Level L0: repository code, schema and tests only. **No production read or write**, no live statement was run, nothing here authorizes one. This continues the [X2 coverage evidence](air-897-x2-model-metadata-coverage-2026-12-11.md) (delivered in PR #1458, second review PASS, X2 still **OPEN**) at the Controller's next step on the card: a concrete envelope for the observations X2 needs, and the two offline traces the Controller asked for. No new operator, no schema, no runtime wiring, no new dependency on D6 or D8b.

## 1. Offline trace: how `original` reaches `film.original_title`

| Step | Location | Fact |
| --- | --- | --- |
| Acquisition | `src/discovery.js:389-407` (`movieTitleSource`, `catalogFilmFromDetail`) | The TMDB detail (`ru-RU` request with `translations`) is read once. A Russian title is claimed only when the response lists a `ru` translation equal to `movie.title`. The proof carries `originalTitle` = the response's own `original_title`, "never the legacy `candidate.title` fallback". The record's presentation field `original` is `movie.original_title \|\| candidate.title`, an R2 display record, and may be the EPG candidate. |
| Admission input | `src/canonical-discovery-admission-producer.js:142-158` (`admissionInput`, `titleSourceOf`) | With an explicit, Russian, tmdb-sourced proof the admission title **is** `titleSource.originalTitle`; without the proof it is the entry's localized `title`. Tests: `tests/discovery-title-source.mjs:105-118`, `:215`. |
| Canonical write | `planAdmissionFilm` (`:55-58`) and `writeUnit` -> `mutateFilm` (`:66`) | Fill-only: `planAdmissionFilm` writes the title only when the stored `film.original_title` is missing (`needsTitle`), so a valid proof does not attest a pre-existing non-blank value; then `mutateFilm` stores it (`src/canonical-mutations.js:267`, `COALESCE(excluded.original_title, film.original_title)`). |

Result: a Film **newly** admitted by Discovery (or whose title was missing) with an explicit Russian proof that includes `originalTitle` carries the TMDB `original_title`; a proof without `originalTitle` leaves it null (real test `tests/discovery-title-source.mjs:215`), and a value that was already non-blank is not attested by the proof. A Discovery Film without the proof, and any Film admitted from another source (`src/film-admission.js`, `src/film-admission-unified.js`) or later changed by a ranked writer, may carry the admitted or fallback title (not equivalent to the original) or a true original title supplied by another admission or ranked writer; the row does not say which. Nothing stored on the `film` row says which case applies: the proof is not stored on a column the adapter reads. Per `canonical-discovery-admission-producer.js:12,27-35,116-124` the receipt stores operation, origin, target, digests, revisions and state, no payload or title, and the digest covers `tmdbId` and `title` only, not `titleSource`; so a receipt does not prove title provenance, and any proof lives only in the current admission payload evidence, which is not a stored per-Film provenance record. **G2 is therefore not closed universally**, and it is not a gap of every writer. Not proposed: redefining `original` as the admitted title, a new producer, or a new fetch. Direction recorded by the Controller and unchanged here: reuse the TMDB detail the Enrichment `core` part already fetches and the existing canonical Film writer with its owner precedence; whether and how is a decision for Enrichment and the Coordinator, not made in this card.

Limit: what the current admission payload evidence holds per Film, and whether an aggregate can read it without opening payloads, was not traced; the receipt is traced above and does not hold the proof. O3 below is therefore scoped to what is stored on `film` and `film_dimension`.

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

## 4. Envelope O1: scalar-only population audit of year, runtime, synopsis and genres

Question: for each of the four facts, how many Films are `present`/`bound` (a field row whose digest equals the digest of the normalized stored value), `present`/`unproven` (a value and no field row), `missing`, or `unknown` (`provenance_mismatch`). Row presence is not `bound` proof.

**Scope decision (Controller review of `68cce2b`).** This is a **scalar-only population diagnostic**, not the P3 model-input read. `readChunk` (`src/prediction-model-input.js:278-326`) also resolves redirects, reads the typed identity read-set before and after (`catalogFilmIdentityProofs`, including retirement and claim evidence that moves independently of the Film revision), credits, titles and Person revisions, and `buildModelInput` needs a shaped snapshot (`tmdb.state`, `title.state`, `fieldRows[field].valueDigest`). None of that is fetched here. The result therefore says nothing about identity eligibility: **the identity-eligible subset (Films the full reader would not refuse as `identity_conflict` or retired) is explicitly deferred** until the identity evidence is joined by a separate, approved step. Identity-refused Films are not classified or reported by this audit, and the report must say so.

**Mapping (no SQL classification, no SHA in SQL).** Per page the audit reads the adapter's own `READ_STATEMENTS.metadata` (`film_id, year, runtime, genres_json, url, synopsis, poster, people_version`), `.fieldRows` (`film_id, field, tier, source, value_digest, ...`) and `.revision`, plus `.film` only for existence. For each Film it builds the minimal snapshot and calls the exported pure `buildModelInput`; only the four scalar facts are read from the result and the rest is ignored:

```text
snapshot = { filmId, view:{originalTitle:null}, unreadable:[],
  metadata: row ? {year, runtime, genres:JSON.parse(genres_json||'[]') (parse error -> []), url, synopsis, poster, peopleVersion} : null,
  fieldRows: { [row.field]: {valueDigest:row.value_digest, tier, source, observedAt, updatedAt} } | null (film_metadata_field table absent: noTable),
  credits: [], title:{value:null,state:'ok'}, tmdb:{state:'missing',id:null} }
out[fact] = buildModelInput(snapshot).fields[fact]   // state, proof, reason
```

The fixture dry-run to attach to the observation handoff feeds this mapping synthetic pages (bound, unproven, missing, digest mismatch, no metadata row, absent table, a Film deleted between pages) and checks the counts; it needs no production access and is part of the future operator card, not delivered here. **A page statement that throws is a read failure: the page is retried once, then its Films are counted `read_failed`; no fact is ever reported `missing` for a Film whose rows were not read.**

**Population and the pinned stop.** Redirect sources are excluded by the same table the adapter resolves (`film_redirect.from_id`), with the count reported. The pre-read pins `high_water = MAX(film.id)`, the Film count `N0` and the allowances below; pages read `id > ? AND id <= high_water` only, so an admission after the pre-read cannot extend the run. Rows are accounted separately and never merged into the proof counts: `in_scope` (read and classified), `new_after_high_water` (one closing `COUNT(*) WHERE id > high_water`), `deleted_or_vanished` (key page returned the id, the addressed read did not), `moved` (revision changed between the opening and closing token, re-read once, then excluded), `redirect_excluded`, `read_failed`. The run stops, reporting a partial result with the last key, as soon as the statement, row or byte count would cross the agreed allowance below.

**Pre-read (one statement, itself a scan).**

```sql
SELECT (SELECT COUNT(*) FROM film) AS films, (SELECT MAX(id) FROM film) AS high_water,
  (SELECT COUNT(*) FROM film_metadata) AS metadata_rows, (SELECT COUNT(*) FROM film_metadata_field) AS field_rows,
  (SELECT COALESCE(SUM(COALESCE(LENGTH(CAST(synopsis AS BLOB)),0)+COALESCE(LENGTH(CAST(genres_json AS BLOB)),0)+COALESCE(LENGTH(CAST(url AS BLOB)),0)+COALESCE(LENGTH(CAST(poster AS BLOB)),0)),0) FROM film_metadata) AS text_bytes
```

`text_bytes` is the UTF-8 byte total of the four text columns the page statement selects (NULL-safe per column, so a NULL `genres_json` does not drop a non-NULL `synopsis`); a narrower projection (`year, runtime, genres_json, synopsis` and the field rows) is acceptable and then the sum covers exactly those. It is raw column payload, **not** the response size (JSON and per-row overhead are on top) and **not** D1 `rows_read`, which the response meta reports and the audit records per statement. The pre-read is a scan of `film_metadata` and `film_metadata_field`, and on a moving population it is an estimate, not the exact future cost. If any figure cannot be stated, or the plan below exceeds what the Controller approves, the run stops after the pre-read (a preflight-only outcome) and a fixed envelope is approved from its numbers; this page sets no product cap.

**Conservative maximum accounting (illustrative, not an approved maximum; the executable figures are derived from the preflight and approved separately).** It omits the existence read (`READ_STATEMENTS.film`, one per page), the final key read, failed-page retries, the D6 `--status` read and redirect accounting, all of which an executable plan must count; `high_water` excludes only ids above the bound, so a fixed total of keys, pages and requests is enforced independently of it; the preflight cannot predict exact `rows_read` or JSON bytes and REST meta is only known after a read, so each next bounded request reserves a conservative allowance and the run stops on an actual overrun or unknown. For `N0` Films at page size 50 (`P = ceil(N0/50)`), chosen seam = scalar-only:

| Item | Maximum |
| --- | --- |
| Statements | 1 pre-read + `P x 5` (key page, `film_metadata`, `film_metadata_field`, `canonical_revision` before, `canonical_revision` after) + 1 closing `COUNT(*)` beyond `high_water` + 2 marker-generation reads (start and end; no per-page gate read, because this seam does not call `readChunk`) + a bounded re-read of moved Films: at most `ceil(0.05 x N0 / 50) x 4` statements (a 5% allowance; beyond it the run stops) |
| Rows (upper bound) | `N0` key rows + `metadata_rows` + `field_rows` + `2 x N0` revision rows + re-read allowance; the pre-read adds a scan of `film`, `film_metadata` and `film_metadata_field` |
| Bytes | `text_bytes` + about `150 B` per field row and about `60 B` per revision row (raw), plus response overhead to be measured on the first page and recorded, not guessed |
| Reported actuals | statements run, `rows_read`, `rows_returned`, raw bytes, elapsed, per phase; the run stops before crossing the approved figures |

**Consistency.** Not one atomic snapshot. The revision witness is read before and after each page's rows (adapter order). The Film/Person marker generation is read at the start and the end; a change invalidates the run. The result is page-consistent and dated, and states whether the D6 catch-up was open (from `--status`). An atomic alternative (the fenced bulk capture of the V1 runner, [AIR-763](https://trello.com/c/ETPLQq6T), into a local replica) copies every synopsis and is the choice only if page-consistency is rejected. The Film total is cross-read with the Film total of the existing `--status` of `scripts/catalog-enrichment-universal-production.mjs` ([air-814 plan](../catalog-enrichment/air-814-d6-operation-plan-2026-12-08.md)) so the denominators agree or the difference is explained.

**Output and writes.** Counts only, by fact and proof (`bound`, `unproven`, `missing` with reason, `unknown` with reason) plus the row accounting above; no Film id, title, synopsis, name or digest value. SELECT-only; the statement texts and the operator digest are pinned in the authorization request. A new operator is a separate card; this PR delivers none.

## 5. Envelope O3: characterize the provenance and exposure of `original`

Diagnostic only. It cannot establish that a value is the original-language title, and equality to the display title proves nothing (normal when the display title is the original). It answers how much of the population rests on which stored provenance.

| Item | Specification |
| --- | --- |
| Statement A | One aggregate over `film f LEFT JOIN film_dimension d ON d.film_id=f.id AND d.dimension='identity'` (primary key `(film_id, dimension)`), excluding redirect sources, grouped by `COALESCE(json_extract(d.provenance_json,'$.titleSource.source'),'(none)')` and by `original_title` NULL or blank versus present. `provenance_json.titleSource` is the ranking provenance read by `titleSourceOf` in `src/canonical-film-writers.js:47`. |
| Statement B (optional exposure indicator) | The count of present `original_title` values containing no Latin letter, labelled a non-proof indicator of exposure to a localized or fallback title; it is never used to assert language. |
| Cost | Rows read are about the Film count (one primary-key probe per Film into `film_dimension`), an estimate from the section 4 pre-read count on a moving population, not an exact future cost; the approved allowance and the reported actuals (`rows_read` from the response meta) govern, with the same stop rule. Two aggregate statements, no pages, no payload bytes beyond `provenance_json` of the identity row. |
| Consistency | A single aggregate statement is one read; dated, not related to the O1 pages. |
| Limit stated up front | A Film admitted by Discovery with the explicit proof (section 1) is not distinguishable on the `film` or `film_dimension` rows: the proof is at most in the admission payload evidence (the receipt holds digests, not the proof), which this envelope does not open. O3 can therefore show the `titleSource` distribution and the blank rate, not the TMDB-backed share. Closing that needs a separate trace of what the admission receipt stores per Film and a bounded read of it, and it is not specified here. |
| Output | Counts only. |

## 6. Authorization boundary and what remains open

- Every statement above is a SELECT, but a production read of D1 needs the Controller's explicit authorization naming the statements and the operator digest; none is given by this page or by the card. Nothing was run.
- Rows, bytes and latency are unknown until the pre-read is executed; section 4 gives conservative maxima as formulas in `N0`, not measurements, and actuals are reported against an approved allowance.
- Open, to be settled with the observation handoff and not by this PR: whether the producer gates of section 2 are open in production and on how many Films the EPG path actually wrote credits; the D8b census output format against the section 3 inputs.
- X2 stays open. O1 and O2 evidence plus a resolved `original` contract are the acceptance conditions, not these counts alone and not a threshold. No new prerequisite is added to P11 and no retirement dependency is introduced.

Documentation impact: this page, the [prediction evidence index](README.md) and the [evidence registry](../README.md); the [model-input reference](../../reference/domain/prediction-model-input.md) G2 and X2 paragraphs. No ADR, schema, runtime, Mermaid or runbook change.

[Registry](../README.md). No production write or read is authorized.
