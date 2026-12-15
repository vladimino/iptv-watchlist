# AIR-934 targeted completion, 15 Dec 2026

One owner-authorized production read. Database `iptv`, uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. Command `node scripts/film-search-serving-harness.mjs complete --confirm-go`. It measured only `substring_dense` and `short_tokens`. Finished 15 Dec 2026 16:34 Madrid (15:34 UTC). Identity read returned `iptv`. `rows_written` known 0. No retry.

**Preflight, recorded before the only command.** `D1_BACKFILL_ACCOUNT_ID` and `D1_BACKFILL_API_TOKEN` were set. The local credential file was absent. `D1_BACKFILL_DATABASE_ID` matched the production uuid. Serving files `src/film-search-reader.js`, `src/canonical-read-model.js`, `src/film-person-authority.js`, `scripts/film-search-serving-harness.mjs`, `scripts/film-search-w2-adapter.mjs`, `scripts/d1-adapter.mjs` and `build.mjs` are identical from the envelope merge `c24b3ca3` through `main` `ed087ab7`. The deployed Worker `iptv` was 100 percent on deployment `6cffcc4f-2987-4b41-8a98-cb0cd8259aa4`, created 15:16 UTC, message `ADR 0258: retire the Letterboxd baseline CLI and HTTP API (#1595)`, which is `ed087ab7`. The command ran from checkout `7b2d84da`, whose those files match that `main`.

Against receipt `78fcd6d4`, git shows no change to a `film_search` migration. Migrations 0079 and 0080 landed later and are not that index. `src/film-search-reader.js` differs by the exported prefix sentinel only. The harness gained the completion selectors. Live authority generation, cutover, schema version and any migration lease were not read outside this command. The IPTV read tools were unavailable, so the safe window against EPG and other writers was not observed. The receipt shows the command's own control statements completed and `rows_written` stayed 0. That is not a recorded pin.

**Outcome.** `INCOMPLETE`. `substring_dense` spent its 16 input sends and returned `budget` with no selected gram, so it took no page. `short_tokens` selected a candidate in 8 sends (exact-name count 0, prefix count 32). Page 0 was relevance with witnesses `exact` and `prefix`, 25 items, not the token phase. Page 1 was relevance with witnesses `prefix` and `token`, 25 items, and that token witness completes the class. Wall 12 101 ms. Sends 65. Provider rows 23 214. Caps 50 000 / 400 / 120 s were not crossed.

One negative name-competitor probe, a harness input selection and not a serving page, accounts for 17 764 of those provider rows, 76.5 percent. An indexed `EXPLAIN` of that statement does not establish that selectivity. The two serving pages are the driver, probe and title rows beside it.

The six classes measured on `78fcd6d4` are not repeated. This pair is not serving acceptance. Main and Admin stay off.

```json
{
 "status": "INCOMPLETE",
 "stop": null,
 "wallMs": 12101,
 "attempted": 65,
 "sends": 65,
 "metadataGets": 1,
 "identityMs": 481,
 "rowsReadMeasured": 23214,
 "rowsReadProvider": 23214,
 "rowsWrittenKnown": 0,
 "rowsWrittenUnknown": false,
 "classes": [
  {
   "classId": "substring_dense",
   "incomplete": true,
   "reason": "budget",
   "inputSends": 16,
   "pages": []
  },
  {
   "classId": "short_tokens",
   "incomplete": false,
   "reason": null,
   "inputSends": 8,
   "pages": [
    {
     "plan": "relevance",
     "items": 25,
     "next": true,
     "latencyMs": 3380,
     "observed": false,
     "workBound": false,
     "indexLag": 0,
     "statements": 9,
     "readerRows": 162,
     "witnesses": [
      "exact",
      "prefix"
     ],
     "account": {
      "buckets": {
       "control": {
        "statements": 6,
        "rows": 12,
        "providerRows": 2042
       },
       "driver-returned": {
        "statements": 2,
        "rows": 32,
        "providerRows": 33
       },
       "probe": {
        "statements": 1,
        "rows": 58,
        "providerRows": 122
       },
       "title-hydration": {
        "statements": 11,
        "rows": 127,
        "providerRows": 371
       }
      },
      "readerRows": 162,
      "readerStatements": 9,
      "collaboratorRows": 67,
      "providerRows": 2568,
      "driverRows": 25,
      "selectivityStatements": 0,
      "probeStatements": 3,
      "hydrationStatements": 5,
      "empty": false,
      "workBound": false,
      "indexLag": 0
     }
    },
    {
     "plan": "relevance",
     "items": 25,
     "next": true,
     "latencyMs": 3719,
     "observed": true,
     "workBound": false,
     "indexLag": 0,
     "statements": 10,
     "readerRows": 231,
     "witnesses": [
      "prefix",
      "token"
     ],
     "account": {
      "buckets": {
       "control": {
        "statements": 6,
        "rows": 12,
        "providerRows": 2042
       },
       "driver-returned": {
        "statements": 2,
        "rows": 58,
        "providerRows": 84
       },
       "probe": {
        "statements": 2,
        "rows": 100,
        "providerRows": 214
       },
       "title-hydration": {
        "statements": 11,
        "rows": 127,
        "providerRows": 373
       }
      },
      "readerRows": 231,
      "readerStatements": 10,
      "collaboratorRows": 66,
      "providerRows": 2713,
      "driverRows": 31,
      "selectivityStatements": 0,
      "probeStatements": 4,
      "hydrationStatements": 5,
      "empty": false,
      "workBound": false,
      "indexLag": 0
     }
    }
   ],
   "elapsedMs": 7099
  }
 ],
 "current": null,
 "buckets": {
  "selectivity": {
   "statements": 24,
   "rows": 23,
   "providerRows": 17933
  },
  "control": {
   "statements": 12,
   "rows": 24,
   "providerRows": 4084
  },
  "driver-returned": {
   "statements": 4,
   "rows": 90,
   "providerRows": 117
  },
  "probe": {
   "statements": 3,
   "rows": 158,
   "providerRows": 336
  },
  "title-hydration": {
   "statements": 22,
   "rows": 254,
   "providerRows": 744
  }
 },
 "shapes": [
  {
   "shape": "SELECT term FROM film_search_term WHERE kind=? AND term>=? AND term<? ORDER BY term,film_id,name_id LIMIT 1",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 2,
   "providerRows": 2
  },
  {
   "shape": "SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind=? AND term=? LIMIT 501)",
   "attempted": 8,
   "answered": 8,
   "unknown": 0,
   "rows": 8,
   "providerRows": 74
  },
  {
   "shape": "SELECT term FROM film_search_term WHERE kind=? AND term>? AND term<? ORDER BY term,film_id,name_id LIMIT 1",
   "attempted": 8,
   "answered": 8,
   "unknown": 0,
   "rows": 8,
   "providerRows": 8
  },
  {
   "shape": "SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind='name' AND term=? LIMIT 51)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 2,
   "providerRows": 0
  },
  {
   "shape": "SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind='name' AND term>? AND term<? LIMIT 51)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 2,
   "providerRows": 84
  },
  {
   "shape": "SELECT film_id FROM film_search_term WHERE kind='token' AND term=? AND film_id>? ORDER BY film_id,name_id LIMIT 1",
   "attempted": 1,
   "answered": 1,
   "unknown": 0,
   "rows": 1,
   "providerRows": 1
  },
  {
   "shape": "SELECT film_id FROM film_search_term WHERE kind='name' AND film_id=? AND (term=? OR (term>? AND term<?)) LIMIT 1",
   "attempted": 1,
   "answered": 1,
   "unknown": 0,
   "rows": 0,
   "providerRows": 17764
  },
  {
   "shape": "SELECT name FROM sqlite_master WHERE name IN (?)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 8,
   "providerRows": 2014
  },
  {
   "shape": "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('film_person_authority','film_person_cas','film_person_baseline','canonical_revision')",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 8,
   "providerRows": 2014
  },
  {
   "shape": "SELECT version FROM schema_contract WHERE id=1",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 2,
   "providerRows": 2
  },
  {
   "shape": "SELECT (SELECT COUNT(*) FROM film_person_authority WHERE id=1) AS marker_rows,(SELECT mode FROM film_person_authority WHERE id=1) AS mode,(SELECT cutover FROM film_person_authority WHERE id=1) AS cutover,(SELECT generation FROM film_person_authority WHERE id=1) AS generation,(SELECT COUNT(*) FROM film_person_cas WHERE id=1) AS fence_rows,(SELECT ok FROM film_person_cas WHERE id=1) AS fence_ok,(SELECT COUNT(*) FROM film_person_baseline WHERE id=1) AS baseline_rows,(SELECT state FROM film_person_baseline WHERE id=1) AS baseline_state,(SELECT reference FROM film_person_baseline WHERE id=1) AS baseline_reference",
   "attempted": 6,
   "answered": 6,
   "unknown": 0,
   "rows": 6,
   "providerRows": 54
  },
  {
   "shape": "SELECT film_id,name_id FROM film_search_term WHERE kind='name' AND term=? ORDER BY film_id,name_id LIMIT ?",
   "attempted": 1,
   "answered": 1,
   "unknown": 0,
   "rows": 0,
   "providerRows": 0
  },
  {
   "shape": "SELECT term,film_id,name_id FROM film_search_term WHERE kind='name' AND term>? AND term<? ORDER BY term,film_id,name_id LIMIT ?",
   "attempted": 1,
   "answered": 1,
   "unknown": 0,
   "rows": 32,
   "providerRows": 33
  },
  {
   "shape": "SELECT film_id,name_id,term,src_mask FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id IN (?) AND kind='name' ORDER BY film_id,name_id",
   "attempted": 3,
   "answered": 3,
   "unknown": 0,
   "rows": 158,
   "providerRows": 336
  },
  {
   "shape": "SELECT id,original_title FROM film WHERE id IN (?)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 50,
   "providerRows": 100
  },
  {
   "shape": "SELECT film_id,value FROM film_alias WHERE film_id IN (?)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 44,
   "providerRows": 137
  },
  {
   "shape": "SELECT film_id,year,poster FROM film_metadata WHERE film_id IN (?)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 40,
   "providerRows": 90
  },
  {
   "shape": "SELECT film_id FROM watchlist_film WHERE film_id IN (?)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 3,
   "providerRows": 53
  },
  {
   "shape": "SELECT from_id FROM film_redirect WHERE from_id IN (?)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 0,
   "providerRows": 50
  },
  {
   "shape": "SELECT from_id,to_film_id FROM film_redirect WHERE to_film_id IN (?) ORDER BY from_id LIMIT ?",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 0,
   "providerRows": 52
  },
  {
   "shape": "SELECT mode,generation,writes FROM owner_review_authority WHERE id=1",
   "attempted": 4,
   "answered": 4,
   "unknown": 0,
   "rows": 4,
   "providerRows": 4
  },
  {
   "shape": "SELECT kind,source_key,identity_link,identity_state,payload_json,generation FROM owner_review_entry WHERE kind=? AND identity_state='verified' AND identity_link IN (?) ORDER BY source_key",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 0,
   "providerRows": 8
  },
  {
   "shape": "SELECT film_id id,status,source,source_version,provenance_json,value,authority,updated_at FROM film_dimension WHERE dimension='localization' AND film_id IN (?)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 49,
   "providerRows": 99
  },
  {
   "shape": "SELECT film_id id,source,value,source_version,provenance_json,observed_at FROM film_localization_source WHERE film_id IN (?)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 64,
   "providerRows": 151
  },
  {
   "shape": "SELECT term,film_id,name_id FROM film_search_term WHERE kind='name' AND term>? AND term<? AND (term,film_id,name_id)>(?,?,?) ORDER BY term,film_id,name_id LIMIT ?",
   "attempted": 1,
   "answered": 1,
   "unknown": 0,
   "rows": 7,
   "providerRows": 33
  },
  {
   "shape": "SELECT term,film_id,name_id FROM film_search_term WHERE kind='token' AND term>=? AND term<? ORDER BY term,film_id,name_id LIMIT ?",
   "attempted": 1,
   "answered": 1,
   "unknown": 0,
   "rows": 51,
   "providerRows": 51
  }
 ],
 "input": {
  "selectivity": {
   "statements": 24,
   "rows": 23,
   "providerRows": 17933
  }
 },
 "completion": {
  "range": [
   "n",
   "{"
  ],
  "dense": {
   "selected": false,
   "sends": 16,
   "reason": "budget",
   "count": null
  },
  "short": {
   "selected": true,
   "sends": 8,
   "reason": null,
   "exactCount": 0,
   "prefixCount": 32
  }
 },
 "identity": "iptv"
}
```
