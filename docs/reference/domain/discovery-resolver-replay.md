# Discovery resolver offline replay

`scripts/discovery-resolver-replay.mjs` measures what a change of the [scored resolution](scored-resolution.md) rules would decide before the change is applied. It runs the scorer, the gate and the resolver helpers of one code version over a pinned JSON dataset. It has no network, D1 or TMDB access and writes only its output file. No runtime code imports it.

## Commands

```
node scripts/discovery-resolver-replay.mjs build --rows rows.json --id <id> --now <ISO time> --out d.json
node scripts/discovery-resolver-replay.mjs hash --dataset d.json
node scripts/discovery-resolver-replay.mjs run --dataset d.json [--ref <git ref> | --code <dir>] --out results.json
node scripts/discovery-resolver-replay.mjs compare --base base.json --new new.json --labels labels.json [--e0 e0.json] [--out report.json]
```

A rule slice `E(k)` is one commit. Run the same dataset file on the E0 ref, on `E(k-1)` and on `E(k)`, then compare with `--base` set to `E(k-1)` and `--e0` set to E0. Each result records the commit and the SHA-256 of every resolver file it loaded. `compare` exits 1 on `HOLD`.

## What is replayed

Each observation is evaluated once, as if new: the stored status, attempts and backoff are dropped, and the owner markers (rejected ids, «Не фильм», «Это фильм», revoked assignments) stay. The order is that of the paged chunk: screening, the scan-confirmed id, actionability at the pinned `now`, catalogue candidates, TMDB search when the catalogue does not answer, the score, the gate, the movie detail, the namesake search, and for a verification the per-duration anchor and the per-slot rule ([ADR 0142](../../adr/0142-epg-owned-generation-addressed-discovery-slots.md)). The stored status is reported beside the outcome with `reachableNow`: whether the resolver would look at the stored row at the pinned time.

Not replayed: the EPG scan ([ADR 0151](../../adr/0151-epg-known-film-title-collision.md) attachment before Discovery), chunk budgets and order, writes and fences, revalidation of verified rows, and owner assignments. A rule that needs a new input (for example other observations' decisions) needs that input in the dataset and in the script in the same commit. The script mirrors the composition of the paged chunk. The alias index, the cheap pass and the candidate loop of `src/discovery.js` are pinned as exact text (`MIRRORED_SHA256`): a version whose blocks differ is refused, and the test fails. A commit that changes them re-mirrors the change in the script and updates the hash; the versions before it are then run with the script of their own commit, and their result files compared with the later one.

## Dataset

One JSON file, kept outside the repository because it holds production facts. Only the synthetic set in `fixtures/discovery-resolver-replay/` is committed.

| Field | Content |
| --- | --- |
| `schemaVersion`, `id`, `now`, `programmeRunId` | `1`, a manifest id, the pinned clock, the pinned EPG run |
| `catalogue[]` | current `discovery_admission` films: `id`, `tmdbId`, `canonicalIdentity`, `title`, `original`, `aliases`, `movieTitles`, `year`, `runtime`, `externalIds`, `conflictingTmdbIds` |
| `watchlist[]` | the Films of the pinned programme report with the same fields |
| `observations[]` | the stored observation record whole, with `key`, `title`, `rawTitles`, `normalizedTitle`, `year`, `duration`, `durations`, `description`, `categories`, `confirmedTmdbId`, `confirmedSlots`, `seenInLatestSnapshot`, `lastSeenAt`, `lastAiring`, `shows[] {channelId,channel,start,end}`, `storedDecision`, `tags[]` |
| `tmdb` | recorded answers keyed by the exact request path |

`null` means the programme has no value. The dataset is refused when an observation lacks any field the table names except `tags` and `confirmedSlots`, when a broadcast lacks `channelId`, `start` or `end`, or when a catalogue or watchlist film lacks `id`, `tmdbId`, `title`, `original`, `aliases`, `year` or `runtime`.

The manifest of a set records: dataset id, capture time, programme run, discovery generation, schema version, code commit of the capture, the queries run with their row counts, catalogue coverage (complete, or the subset rule), the TMDB capture time, the number of observations per stratum and both SHA-256 values.

### Capturing the facts

All reads are read-only keyset pages of primary keys, run one page at a time. The run that the set is pinned to must not change between pages; read `Q0` before and after and discard the set when it moved.

```sql
-- Q0: the pin. 2 rows.
SELECT programme_run_id, generation, published_programme_run_id FROM discovery_authority WHERE id=1;
SELECT version FROM schema_contract WHERE id=1;

-- Q1: census without descriptions; ?1 = last observation_key, '' first. Reads every active observation once plus one decision lookup each.
SELECT o.observation_key, o.normalized_title, o.title, o.year, o.confirmed_tmdb_id, o.seen_in_latest,
       d.status, d.attempts, d.terminal_reason, d.retry_at, d.tmdb_id,
       json_extract(d.payload_json,'$.reason') AS reason,
       json_extract(d.payload_json,'$.identitySource') AS identity_source,
       json_extract(d.payload_json,'$.gateRevision') AS gate_revision,
       length(json_extract(o.payload_json,'$.description')) AS description_chars
FROM discovery_observation o LEFT JOIN discovery_decision d ON d.observation_key=o.observation_key
WHERE o.source_key='active' AND o.observation_key>?1 AND o.residence='active' AND o.seen_in_latest=1
ORDER BY o.observation_key LIMIT 500;

-- Q2: facts of the sampled keys; ?1 = JSON array of at most 100 keys. Primary-key seeks: about 2 rows read per key.
SELECT o.observation_key, o.seen_in_latest, o.programme_run_id, o.payload_json, d.payload_json AS decision_json
FROM discovery_observation o LEFT JOIN discovery_decision d ON d.observation_key=o.observation_key
WHERE o.source_key='active' AND o.observation_key IN (SELECT value FROM json_each(?1));

-- Q3: slots of the same keys; rows read about the number of slots returned.
SELECT observation_key, channel_id, channel, start_ms, end_ms FROM discovery_observation_show
WHERE source_key='active' AND observation_key IN (SELECT value FROM json_each(?1))
ORDER BY observation_key, ordinal;

-- Q4: the catalogue the resolver reads; ?1 = last film_id, '' first. Reads every admission row once.
SELECT film_id, tmdb_id, canonical_identity,
       json_extract(payload_json,'$.title') AS title, json_extract(payload_json,'$.original') AS original,
       json_extract(payload_json,'$.aliases') AS aliases, json_extract(payload_json,'$.movieTitles') AS movie_titles,
       json_extract(payload_json,'$.year') AS year, json_extract(payload_json,'$.runtime') AS runtime,
       json_extract(payload_json,'$.externalIds') AS external_ids,
       json_extract(payload_json,'$.conflictingTmdbIds') AS conflicting_tmdb_ids
FROM discovery_admission WHERE film_id>?1 AND state='current' ORDER BY film_id LIMIT 500;

-- Q5: the watchlist Films of the pinned report: one JSON text split over ordinals; rows read = number of chunks.
SELECT ordinal, payload_json FROM published_epg_document WHERE programme_run_id=?1 AND kind='programme' ORDER BY ordinal;
```

`build` turns the rows of Q0 and Q2 to Q5 into the dataset. Its input is one JSON object, each list holding the rows of all pages as D1 returns them: `{authority: <the Q0 row>, observations: [Q2], shows: [Q3], admissions: [Q4], report: [Q5], tmdb: {}}`. A missing column is refused. The mapping:

| Dataset field | Source |
| --- | --- |
| `programmeRunId`; an observation's own `programmeRunId` when it differs | Q0 `programme_run_id`; Q2 `programme_run_id` |
| observation `key`, `seenInLatestSnapshot`, `storedDecision` | Q2 `observation_key`, `seen_in_latest` (1, 0, null), `decision_json` (null when no decision) |
| every other field of the stored record | Q2 `payload_json` carried whole, as the resolver reads it; `title`, `normalizedTitle`, `year` and `durations` are required there |
| `duration`, `description`, `rawTitles`, `categories`, `confirmedTmdbId`, `lastSeenAt`, `lastAiring` | the same names in Q2 `payload_json`: an omitted one is `null` or `[]` |
| `shows[] {channelId, channel, start, end}` | Q3 `channel_id`, `channel`, `start_ms`, `end_ms` |
| film `id`, `tmdbId`, `canonicalIdentity`, `movieTitles`, `externalIds`, `conflictingTmdbIds` | Q4 `film_id`, `tmdb_id`, `canonical_identity`, `movie_titles`, `external_ids`, `conflicting_tmdb_ids` |
| film `title`, `original`, `aliases`, `year`, `runtime` | Q4 columns of the same names; JSON columns are parsed |
| `watchlist[]` | `films` of the Q5 text joined in `ordinal` order |

`tags` are added to the dataset by hand. Rows read, with `A` active observations, `S` sampled keys, `C` admission rows: Q1 at most about `2A`; Q2 about `2S`; Q3 the slots of the sampled keys; Q4 about `C`; Q5 a few. Take `A` and `C` from a current count the owner has approved, not from a dated record. None of the queries scans a table per title.

A rule that uses other observations' verified decisions needs one more pass over `discovery_decision` (keyset on `observation_key`, `status='verified'`): that table has no index on `tmdb_id`, so the pass reads every decision once. It is not part of the E0 set.

### TMDB answers

Search answers and movie details are not stored in D1 or R2. They are captured after the D1 read, outside the Worker, with a TMDB read token the owner provides: run the replay, fetch every path in `requests.missing`, add the answers to `tmdb` under the same paths, and run again until no path is missing (search, then detail, then the namesake search). The answers are captured once and reused by every version; they are TMDB's data at capture time, not at the time of the stored decision. A version that asks a new request shows it as a new missing path.

Known gaps of the facts themselves: an observation keeps one description (the first non-empty one of its broadcasts, cut at 700 characters), its slots keep no EPG title, category or description of their own, and the key is title and year, so two films with one title and no year share an observation.

## Labels and holdout

Labels are a separate file, so a run never reads them: `{schemaVersion:1, observationsSha256, labels:{<key>:{verdict, tmdbId, basis, slots[], allSlots, labeledBy, labeledAt, note}}}`.

- `verdict` is `film`, `not_film`, `ambiguous` or `unknown`. `ambiguous` and `unknown` are never counted as correct.
- `basis` is `owner_review`, `programme_metadata`, `external_reference` or `manual_research`. A score, a machine decision and `confirmedTmdbId` are not a basis, and the tool refuses other values.
- A slot label is `same`, `other` or `unknown` per `(channelId, start)`; `allSlots:"same"` records that every broadcast was checked. An attached slot without a label makes the resolution `unknown`.
- The labeler sees the observation facts and external sources, not the replay output.
- The split is computed: items tagged `negative` form the negative set; of the rest, a hash of the normalized title puts about one fifth into `holdout`. A rule is not tuned on holdout or negative items.
- The `negative` tag is set by hand and `basis` is a declared string. That the labels and the negative set are independent is a process rule the tool does not verify.

## Report

Per split (`all`, `tune`, `holdout`, `negative`, `queueStored` for observations with a stored decision, `queueNew` for the rest), with numerators and denominators: correct, wrong Film, not a film, wrong slot, unattached, unknown, insufficient, precision on labelled resolutions, coverage, unresolved, missed films, TMDB requests and attached slots. `delta` counts, per split, regressions, newly correct, new false positives and changed decisions. A decision changed when its outcome, anchor or attached slots changed; each is listed with the old and new outcome, the proposed TMDB id, the candidates with their title, year and runtime relations, the competitors, the slots, the lost slots, both anchors and the label.

A resolution with no attached broadcast is `unattached`, not correct. The verdict is `HOLD` on:

- a new false positive;
- a regression: a correct resolution that is no longer correct, or a broadcast labelled as the Film that the base attached and the new version does not;
- a changed automatic decision that is unlabelled, attaches nothing, or has an anchor duration the base lacked and no labelled broadcast of that length proves;
- insufficient coverage in either run.

`no_blocker_observed` is not a GO.

The tool does not measure CPU time or D1 rows. Estimate write impact from the change in verified observations and attached slots (one decision and its history, one admission for a new or changed Film, one row per slot), and TMDB impact from `tmdbRequests`.

## Rules a change would touch

Line numbers are those of commit `50ba5ce74`, the E0 baseline.

### Rules in force

| Rule | Where |
| --- | --- |
| Acceptance 0.82, ambiguity 0.70, margin 0.12 | `src/domain/scored-resolution.js:5` |
| Short title: one token or at most eight characters | `scored-resolution.js:8` |
| No year: `year_required` (0.15) for a short or non-unique title, else 0.75 | `scored-resolution.js:98-105` |
| Runtime bands of the score; a conflict is a contradiction | `scored-resolution.js:106-114` |
| Competitors are exact titles with a compatible year, whatever the runtime | `scored-resolution.js:115,127-131` |
| `year_required` or a competitor gives `ambiguous` before any detail read | `scored-resolution.js:144-145`; `resolution-acceptance.js:5-10` |
| Catalogue answers the title, so TMDB is not searched ([ADR 0304](../../adr/0304-search-tmdb-when-no-catalogue-year-is-compatible.md)) | `src/discovery.js:402-411` |
| Detail: title, year within one, one duration within `max(10, 12%)` without a year or `max(25, 20%)` with it | `resolution-acceptance.js:182-188` |
| Detail: any compatible-year rival of the title blocks, whatever its runtime | `resolution-acceptance.js:189-190`; `discovery.js:366-376` |
| Confirmation only from this observation's verified decision or an owner review ([ADR 0010](../../adr/0010-scored-detail-verification.md)) | `resolution-acceptance.js:32-39,255`; `discovery.js:364` |
| Short title, adjacent year: held unless the description matches ([ADR 0316](../../adr/0316-long-epg-description-confirms-a-short-title-adjacent-year-identity.md)) | `resolution-acceptance.js:203-235,276-284`; `discovery.js:105-128` |
| New Film: exact title, known year, runtime within `max(10, 12%)` | `resolution-acceptance.js:196-201,285-286` |
| Scan attachment only when one trusted identity remains ([ADR 0151](../../adr/0151-epg-known-film-title-collision.md)) | `src/sources.js:439-472` |
| Per-duration anchor and per-slot eligibility, tolerance `min(10, max(5, 5%))` ([ADR 0142](../../adr/0142-epg-owned-generation-addressed-discovery-slots.md)) | `discovery.js:648-660`; `src/domain/slot-evidence.js:17-19,59-68` |
| Retries after 1, 2, 4, 7 days, five attempts, give-up re-checked after 30 days ([ADR 0007](../../adr/0007-persistent-discovery-evidence.md)) | `discovery.js:11,79-90,195-200,393-396` |
| The gate is the only resolver and writer ([ADR 0036](../../adr/0036-scored-resolution-only.md)) | `discovery.js:386-392` |

### What each change would touch

| Change | Rule touched | Evidence the resolver has at decision time | Evidence it lacks |
| --- | --- | --- | --- |
| Short title without year (R1) | `yearEvidence` and the `ambiguous` branch (`scored-resolution.js:99,144`). The score with `year_required` and a near runtime is already 0.83, so the status condition, not the threshold, is what holds. | Title, durations, exact-title catalogue candidates with year and runtime. TMDB hits only when the catalogue did not answer: first page, title or original title, no runtime. | A complete namesake set (a namesake search like `descriptionNamesakes`, which proves nothing past one page), namesake runtimes (one detail read each), namesakes known only by a translation or alternative title. |
| Description without year (R2) | The entry condition `yearGap===1` (`resolution-acceptance.js:276`), `newFilmHold` inside the proof (`:231`), the scorer branch that stops a short yearless title before any detail read, and `descriptionRecheck`, which needs a year (`discovery.js:106`). | One EPG description, the overview after a detail read, the namesake search. | Descriptions per broadcast, detection of a template description shared by films, a detail read for observations now held by the score. |
| Earlier confirmed observations (R3) | `trustedConfirmation` and `verifiedConfirmation`, which are same-observation only. | The observation, the catalogue Film, its own stored decision. | Other observations' decisions (no index by TMDB id), their year, duration and identity source, their owner rejections; a provenance mark that stops a decision made by this rule from confirming another. `airing_history` is indexed by Film but holds no year or identity source. |
| Competing versions by runtime (R4) | Competitor selection (`scored-resolution.js:127-144`), the rival check (`resolution-acceptance.js:189`), `detailCompetitors`, which drops runtime. | Durations of all broadcasts, catalogue rival runtimes. | Runtimes of TMDB search rivals. An unknown rival runtime cannot exclude it. One duration within tolerance verifies (`:188`), so attachment safety rests on the anchor and slot rules. |

A held row reaches a changed rule at its next retry, or for a give-up at its 30-day re-check; `reachableNow` in the report separates these from rows the resolver would take now.
