# AIR-878 S5b W2: shadow provider-path experiment GO envelope (prepared, awaiting scoped owner GO)

Date: 2026-12-08 (offline preparation only — no production read, shadow creation, write or drop was
performed or is authorized by this document). Card: [AIR-878](https://trello.com/c/4GJhyRxo).
Procedure: the [W2 section of the film-search measurement runbook](../../runbooks/film-search-measurement.md#phase-w2-the-mandatory-provider-path-batch-measurement-procedure-not-executed-here).
W1 evidence: [AIR-878 S5b W1 actual-D1 measurement](air-878-s5b-w1-measurement-2026-12-08.md) (merged via
PR #1365, squash `b0a34e7b`).

## State at preparation (2026-12-08)

- W1 executed under its scoped GO: schema 69, 14,983 Films, heaviest real unit 43 aliases / 666 chars,
  max redirect fan-in 1, owner reclassification drift **zero and complete** over the 3 Film keys present
  in production `owner_review_entry`. No material writer-workload regression indicated; recorded as
  measured residual per owner decision A, with no new cap, gate or optimization introduced.
- W2 remains **mandatory** before maintenance enablement even with zero drift: the complete atomic
  batches of the heaviest real units and of an ordinary owner commit must be measured on the real
  provider path (activation obligation in `docs/reference/domain/film-search.md`). This envelope is the
  exact proposal for that scoped GO; nothing here executes it.
- Expected scale at execution is tiny by W1 evidence (heaviest unit ≈37 statements by offline slope;
  owner document currently 3 Film entries), but the envelope is written for the catalog as re-read at
  execution time, with stop conditions if it has materially changed (below).

## Exact GO parameters proposed

| Parameter | Proposed exact value |
| --- | --- |
| Production target (reads only) | D1 `iptv`, uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb` — identity re-verified before the first export read (describe readback must equal this id+name; mismatch stops) |
| Shadow target (all writes) | New throwaway D1 named `iptv-s5b-shadow` in the same account, created under this GO; returned `database_id`+name recorded in the execution log. A pre-existing database of that name stops the run (never reused; a fresh GO names a dated successor). Every write goes only to the recorded shadow id after identity re-verification |
| Schema pin | Production `schema_contract.version` re-read at execution (69 at W1 capture). The shadow gets exactly the migration-chain prefix `migrations/*.sql` up to that exact version, applied file-by-file in filename order through the adapter query endpoint; readback must equal the pin before any load. If the re-read production version exceeds the highest migration in the repo at the execution commit, stop instead of improvising |
| Export caps (production reads) | One request per statement, no retries. The operator accumulates raw `rows_read` and raw `duration` across exports and stops **before sending the next statement** when the accumulated `rows_read ≥ 2,000,000` or accumulated duration `≥ 120,000` ms. Every response must be exactly one successful result carrying actual numeric `rows_read`, `rows_written` and `duration`; missing/non-numeric meta or `rows_written ≠ 0` is a refusal — any refusal stops the run before the next statement |
| Shadow write accounting | No provider-side cap proposed: every batch is reported (statements, max binds, SQL bytes, bound bytes, max row/string bytes, elapsed, `rows_written` per response, outcome). A provider refusal is a recorded result, not retried |
| Cleanup | Shadow dropped (`DELETE /d1/database/{shadowId}`) only after a describe readback re-verifies the recorded shadow id+name, after readback, and verified gone, in all exits including stops — unless a stop report to the owner explicitly asks to retain it for inspection |

Explicitly **not** used: `scripts/d1-migration-window-production.mjs` (pinned to the production UUID/name,
refuses other targets — not relaxed, not invoked) and any production writer.

## Adapter wiring (exact path)

Execution uses the reviewed wiring module `scripts/film-search-w2-adapter.mjs` (this PR, offline-tested
against mocked responses in `tests/film-search-w2-adapter.mjs`) in a short-lived operator process:
`createW2Adapter({target, databaseId, fetchImpl, readOnly})` is **not** the generic adapter — it makes exactly
one provider attempt per call (no retry loop anywhere), sends a single statement as `{sql}` and a real
writer batch as one `{batch:[…]}` request (never per-statement execution, never a split batch), records
every request raw (rendered SQL, bound parameters, bytes, response meta) in `requests`, and refuses
oversized batches locally before sending under the existing adapter limits (statement count / bytes).
Two instances are constructed from the existing `D1_BACKFILL_*` environment names and never mixed:
the production instance is built with `readOnly: true` — its `db.prepare` itself throws before any
request can be formed, and exports go only through its `exportRead`, which pre-screens every statement
through the shared `assertReadOnly` allowlist before sending and requires exactly one successful result with
actual numeric `rows_read`/`rows_written`/`duration` meta (missing meta is refused, never defaulted to
zero as the generic `inspect` does) and `rows_written = 0`; the shadow instance is writable and bound
to the recorded shadow `databaseId`. Writes are driven through `db.prepare(sql).bind(…).first/all/run`
and one `db.batch([...])` per real atomic writer batch (the exact shapes the canonical writers call),
with the batch response required to prove every statement. Durations are provider meta summed raw and
rounded only for display (the same rule that reconciles the W1 evidence table's 243 ms row-sum with its
242 ms raw total). The search-index maintenance gate is opened only inside the harness process by
importing `tests/film-search-index-offline-mode.mjs` first (the process-local test slot); the production
bundle's closed gate is untouched.

## Export scope (production reads, exact statements)

All export rows stay in operator-local files; evidence publishes counts/ranks only. Identifiers used to
build IN-lists are derived locally and never published.

Preconditions (stop on any mismatch):
- P1 `SELECT version FROM schema_contract WHERE id = 1` — pin for the shadow chain; must be ≥ 69.
- P2 counts, one statement: `SELECT (SELECT COUNT(*) FROM film) AS films, (SELECT COUNT(*) FROM owner_review_entry WHERE kind = 'film') AS owner_film_entries, (SELECT COUNT(*) FROM owner_review_entry WHERE kind = 'person') AS owner_person_entries, (SELECT COUNT(*) FROM film_alias) AS alias_rows` — recorded as the execution-time baseline. Only the **Film** count has a W1 baseline (3): a changed Film-entry count or schema < 69 stops the run for a fresh GO. The Person count was not measured by W1; it is recorded as a new baseline with no equality claim.

Exact export statements (each one request through `exportRead`; IN-lists are generated locally from
locally derived ids and never published; every statement counts against the export caps):
- S0 alias histogram: the W1 `alias_histogram` shape (aliases-per-Film buckets capped at 100) — the
  median bucket is derived locally from it (weighted p50).
- S1/S2 local selection (operator session only, with `film_id`): the W1 heaviest-by-count and
  heaviest-by-characters statements with `film_id` added to the select list, `LIMIT 20` — rank 1–5 from
  each list is picked locally; **fan-in and median are not derivable from these two rankings** and use
  their own queries:
- S3 fan-in: `SELECT f.id AS film_id, COUNT(r.from_id) AS fanin FROM film f LEFT JOIN film_redirect r ON r.to_film_id = f.id GROUP BY f.id ORDER BY fanin DESC, f.id LIMIT 20` — top fan-in survivor picked locally.
- S4 median control: `SELECT f.id AS film_id, COUNT(a.value) AS n FROM film f LEFT JOIN film_alias a ON a.film_id = f.id GROUP BY f.id HAVING n = <p50 bucket from S0> ORDER BY f.id LIMIT 1` (if the p50 bucket is the 100 cap, `HAVING n >= 100` instead) — smallest `film_id` at the median alias count.
- U1 `SELECT * FROM film WHERE id IN (…)`; U2 `SELECT * FROM film_alias WHERE film_id IN (…)`; U3
  `SELECT * FROM canonical_revision WHERE kind = 'film' AND id IN (…)`; U4
  `SELECT * FROM film_dimension WHERE film_id IN (…)`; U5
  `SELECT * FROM film_localization_source WHERE film_id IN (…)`; U6
  `SELECT * FROM watchlist_film WHERE film_id IN (…)`; U7
  `SELECT * FROM film_external_id WHERE film_id IN (…)`; U8
  `SELECT * FROM film_redirect WHERE from_id IN (…) OR to_film_id IN (…)`; U9
  `SELECT * FROM owner_review_entry WHERE kind = 'film' AND identity_state = 'verified' AND identity_link IN (…closure links…)`;
  U10 baseline/CAS/receipt state — production receipt/authority facts are **recorded only** (read,
  reported, never loaded and never a stop condition). Recorded-only values:
  `owner_review_authority` mode+generation, `film_person_authority` mode+cutover+generation,
  `canonical_person_authority` mode+generation, and the receipt counts from U10c —
  `SELECT (SELECT COUNT(*) FROM canonical_write_receipt) AS write_receipts, (SELECT COUNT(*) FROM canonical_receipt_baseline) AS baselines, (SELECT COUNT(*) FROM canonical_receipt_watermark) AS watermarks, (SELECT COUNT(*) FROM canonical_receipt_baseline_seal) AS seals`
  — kept as evidence of the live receipt history (production historically records the generation-2
  receipt seal, which proves the shadow must not be assumed to start from a *clean* receipt history;
  it does not constrain the shadow setup). Loaded rows: `canonical_revision` rows for every loaded
  Film **and Person** id (inserted as-is into the empty post-chain table). The shadow's receipt/authority
  baseline is built by the already-accepted legal fixture setup with its **own coherent synthetic
  empty-history watermark and seal, independently of the production historical counts**, created before
  any real selected closure is loaded:
  (1) apply the pinned chain prefix (seeds `film_person_authority` r2/open/gen 0, `film_person_baseline`
  empty, `film_person_cas`, `owner_review_authority`, `canonical_person_authority`); (2)
  `film_person_baseline` empty→loading (local synthetic reference)→verified; (3)
  `film_person_authority` r2/gen0→prepared/gen1→d1/gen2 (generation+1 each step, verified-baseline
  prerequisite satisfied); (4) `INSERT canonical_receipt_watermark (id=1, marker_generation=2, all
  counts 0, synthetic taken_at)` — shadow-only, never copied from production; (5)
  `INSERT canonical_receipt_baseline_seal (id=1, empty-set digests, synthetic sealed_at)` —
  shadow-only, never copied from production; (6) `owner_review_authority` → mode `d1`, generation 1
  (the fixture-valid transition; production mode/generation are recorded only, the shadow values are
  synthetic and labelled as such — owner commits advance it from there via `expectedRevision` read on
  the shadow); (7) `canonical_person_authority` left exactly as the chain seeded it (read back and
  recorded; the Person-shadow plan reads it as-is, as in the fixture). (3)–(5) are labelled synthetic
  and no byte-equivalence is claimed for control state. Load order after setup: Person/Film rows →
  `canonical_revision` → external ids/redirects → aliases/credits/dimension/localization/metadata/
  admissions/retention/enrichment → owner rows (live-relevant gate modes/guards from the export are
  preserved on the rows; the shadow's own authority generations are the synthetic ones above), then a
  per-table count readback against the export counts before any writer batch. Measurement is delimited
  to the measured direct writer calls and the owner commit: they need no copied historical receipt
  rows; if a receipt tail is actually required by a writer, the run creates a **fresh shadow-only
  receipt under its own coherent baseline** (never a copied production receipt).
- O1 `SELECT kind, source_key, payload_json, identity_link, identity_state, generation FROM owner_review_entry ORDER BY kind, source_key` (the full document; local file only).
- O2 `SELECT * FROM film WHERE id IN (…)` over the locally generated `'film:'||source_key` list of O1's Film keys.
- O3 `SELECT * FROM film_redirect WHERE from_id IN (…)` over the same generated id list.
- O4 `SELECT * FROM film_external_id WHERE trusted = 1 AND conflicting = 0 AND ((scheme = 'tmdb' AND value IN (…digit suffixes…)) OR (scheme = 'letterboxd' AND value IN (…non-tmdb_ keys…)))` — trusted non-conflicting rows only, competing matches included by construction.
- O2b `SELECT * FROM film WHERE id IN (…)` over the `to_film_id` set derived locally from O3's rows plus the `film_id` set derived locally from O4's rows, minus ids already exported by O2 — so every redirect target and external-id owner referenced by O3/O4 has its Film row in the shadow.
- O5 `SELECT id, role_id FROM person WHERE id IN (…person keys…) OR role_id IN (…stripped person keys…)`.
- O6 edit-target closure (see Experiment): the U1–U9 templates over the edit survivor's id set.

Unit-experiment subset (ids re-selected locally from the W1 heaviest statements re-run with `film_id`
in the operator session only): rank 1–5 by alias count, rank 1–5 by alias characters, top fan-in
survivor, one median control by alias count. Exports per selected id set: `film`, `film_alias`,
`canonical_revision`, `film_dimension`, `film_localization_source`, `watchlist_film`,
`film_external_id`, plus redirects touching the set (`from_id` or `to_film_id` in set), plus verified
`owner_review_entry` rows whose `identity_link` lies in the selected closure, plus the singleton
authority rows the writers read (`owner_review_authority`, `film_person_authority`).

Owner-experiment whole document: **every** `owner_review_entry` row (Film and Person, stored payloads),
then every identity fact `classify` reads for any key — Film rows `'film:'||source_key`, redirect rows
for those ids, trusted non-conflicting `film_external_id` rows for the tmdb-digit and letterboxd keys,
Person rows by id/`role_id` — **including competing matches** (the export is keyed by input sets, never
by the winning link). Affected survivors are recomputed locally from these exports and must reproduce
the W1 prediction (zero); any difference stops the run before commits. Their closure (aliases, original
titles, localization sources/dimension, revision rows — empty at zero drift) is exported whole.

## Experiment and readback

Seeding: shadow authority/baseline/CAS facts are established by the U10 valid transition sequence
(copied `canonical_revision` rows; singleton authorities advanced only through their legal transitions
with synthetic shadow generations labelled as such; the shadow's own synthetic empty-history watermark
and seal, never copied from the historical production receipt rows, and receipt counts kept
recorded-only — historical counts are evidence, not a stop condition), never by direct marker
transitions or copied singleton rows. Load order and per-table count readback follow U10, and writers
create their own receipts on top of the seeded baseline (or, if a receipt tail is required, a fresh
shadow-only receipt under its own coherent baseline). The harness
shape follows the merged owner-writer fixture (`tests/film-search-index-owner-writer.mjs`): an env of
`{DB: <wiring db>, BUCKET: new MemoryBucket()}` (`tests/memory-bucket.mjs`), seeded through the real
writers, never by raw marker edits. For the owner commit specifically, `commit()` also calls
`publishMirror(db, env.BUCKET, …)` after the D1 batch and swallows mirror errors by design: the MemoryBucket
stub keeps that publication entirely local (no production R2 binding or access, no new cloud bucket),
and the mirror outcome is recorded **separately** from the D1 atomic batch metrics.

Unit batches (shadow): `mutateFilm` adding one alias to the rank-1-by-characters Film;
`writeFilmFacts` on the rank-1-by-count Film; `recordLocalizationSources` and
`writeFilmLocalizationProjection` on the median control; `mergeFilms` on an eligible real pair (below).

`mergeFilms` dependencies actually read (from `src/canonical-mutations.js`): the writer gate and
producer fence revisions; the Person-shadow plan (`readShadowPlan`, credit conflicts, shadow
proof/adopt/retire statements over `film_person_credit`); both Film rows; redirect absence in both
directions; trusted external-id sets of both Films (a same-scheme/different-value clash refuses unless
`evidence.verified`); `tmdb_retirement_decision` for the retired Film; `film_generation` /
`film_epg_last_airing` absence for the retired Film (asserted in-batch); alias copy; credit move;
`localization_conflict` copy; `watchlist_film` copy; redirect repointing; `film_localization_source`;
`film_rated_admission` + `film_retention`; `film_lid_admission` (with its in-batch trusted-claim
assertion); the metadata-provenance control row plus field-wise metadata reconciliation when its mode
is not `off`; dimension/reconcile rows; `catalog_enrichment_member`/`_state`. The export closure for the
merge pair therefore includes, for both Films and every credited Person: all of the above tables' rows
(U-templates plus `film_person_credit`, `person`, `film_metadata`, `film_metadata_field`,
`film_metadata_provenance` rows, `film_rated_admission`, `film_retention`, `film_lid_admission`,
`tmdb_retirement_decision`, `film_generation`, `film_epg_last_airing`, `catalog_enrichment_member`,
`catalog_enrichment_state`, and the Person-shadow rows `readShadowPlan` reads). Eligibility is computed
locally from the exports before any batch: neither Film is a redirect source, no trusted
scheme/value clash, no retirement decision on the retired Film, no generation/airing rows for it,
rated/lid admissions compatible. Candidates are tried in rank order (top-20 by count) until an eligible
pair is found; finding none records a genuine refusal-by-selection for the merge step (reason from the
export facts), labelled as a fixture limit — verified identity evidence is never manufactured and
authoritative rows are never omitted to force a success.

Owner batches (shadow, full document): (i) a representative ordinary edit **first** — the target is an
existing **verified Film** entry (never a Person entry), chosen locally as the verified Film entry whose
survivor has the smallest alias closure; that survivor's full closure (U-templates/O6, loaded
independently of the W1 drift set, which is empty) is in the shadow; one entry's title payload is
changed to a synthetic local-only ordinary title and the whole-set `commit` runs, so the edit shares
the batch with any drift. The drift set (pre-commit recomputation on the shadow, predicted zero from
W1) is compared **separately** from the edit-affected survivor(s) (predicted exactly the target
survivor); readback then proves the index moved with the commit: shadow `film_search_term` rows for the
survivor contain the new title's normalized name row and the `film_search_sort` row's `sort_key` equals
the locally normalized new title (counts/booleans reported, values stay local).
(ii) an unchanged-payload recommit control (drift zero; prices the ordinary no-drift whole-set commit).
Readback: shadow row counts vs export counts per table, schema version == pin, per-commit outcomes and
metrics, mirror outcome reported separately. The final production re-read (P1/P2 counts) is a sanity
check only — explicitly **not** proof of byte-identical production. Cleanup per the table above.

## Stop conditions

Identity mismatch (production or shadow); schema pin mismatch; any export response with
`rows_written ≠ 0`, a refusal, or cumulative export `rows_read` over cap; owner totals changed since
W1; shadow recomputation disagreeing with the W1 prediction; any provider refusal on a shadow batch
(recorded verbatim, run stops, cleanup still runs). On any stop: report the facts on the card, drop the
shadow, do not widen scope, do not relax the production-pinned operator.

## Explicit non-goals

No maintenance enable, backfill, reader/route activation, schema or flag change, Scheduled Task, or
production write of any kind is authorized by this preparation. Exports are the only production calls,
all read-only and `rows_written = 0`-proved. R1/R2 remain after AIR-877 populates the index, on their
own authorizations. W2 evidence is sanitized counts/ranks/metrics only; identifiers, titles and payload
values never leave the operator's local files.
