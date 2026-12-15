# AIR-934 dense invocation, 15 Dec 2026

One owner-authorized production read. Database `iptv`, uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. Command `node scripts/film-search-serving-harness.mjs dense --confirm-go`, only `substring_dense`. Finished 15 Dec 2026 18:12 Madrid (17:12 UTC). Identity read returned `iptv`. `rows_written` known 0. No retry. This is not combined acceptance of the eight classes.

**Preflight, before the command.** `D1_BACKFILL_ACCOUNT_ID` and `D1_BACKFILL_API_TOKEN` were set. `D1_BACKFILL_DATABASE_ID` matched the production uuid. A separate identity read returned name `iptv` and that uuid. `schema_contract.version` was 80 (1 provider row). `film_person_authority` was mode `d1`, cutover `open`, generation 2, with one fence row and `fence_ok` 1 (3 provider rows). Those two statements wrote 0 rows. Serving files `src/film-search-reader.js`, `src/canonical-read-model.js`, `src/film-person-authority.js`, `scripts/film-search-serving-harness.mjs`, `scripts/film-search-w2-adapter.mjs`, `scripts/d1-adapter.mjs` and `build.mjs` are identical from `43712c1e` through `main` `db83059e`. The deployed Worker was 100 percent on version `43e80984-b0e6-4e78-9db0-ce8edd03aa49`, deployment `94f0ea16-102e-4a7b-b72b-9986e5e337f6`, created 17:07 UTC, message `AIR-949: inert no-loss admission handoff before the Producer switch (#1594)`. The harness caps in that checkout are work bound 200, set max 500, limit 25, three pages. Worker logs from 17:06 UTC until the command showed no `epg`, no `discovery`, no `migration` and no `overloaded`. Two info lines said only `workflow`, at 17:07:41 and 17:10:53 UTC, with no D1 event name. The 17:39 Madrid HTTP 502 on AIR-937 was not repeated in this window.

**Outcome.** `PASS` for this class only. The shortlist spent 6 input sends and kept a gram whose bounded count was 501, exact-name count 0 and prefix count 1. Page 0 was relevance, 25 items, witnesses `exact`, `prefix` and `gram`, latency 4 101 ms, and that gram witness completes the class. Page 1 was relevance, 25 items, witness `gram` only, and does not count. Wall 8 837 ms. Sends 48. Provider rows 6 987. Control was 4 084 of those rows. Input selectivity was 1 055. Caps were not crossed.

Receipt `78fcd6d4` and the completion receipt did not record this schema version or this authority generation. They are not reconstructed here. The six classes and the short-token witness stay on those receipts. A missing pin there is still missing.

```json
{
 "status": "PASS",
 "stop": null,
 "wallMs": 8837,
 "attempted": 48,
 "sends": 48,
 "metadataGets": 1,
 "identityMs": 363,
 "rowsReadMeasured": 6987,
 "rowsReadProvider": 6987,
 "rowsWrittenKnown": 0,
 "rowsWrittenUnknown": false,
 "classes": [
  {
   "classId": "substring_dense",
   "incomplete": false,
   "reason": null,
   "inputSends": 6,
   "pages": [
    {
     "plan": "relevance",
     "items": 25,
     "next": true,
     "latencyMs": 4101,
     "observed": true,
     "workBound": false,
     "indexLag": 0,
     "statements": 12,
     "readerRows": 282,
     "witnesses": [
      "exact",
      "prefix",
      "gram"
     ],
     "account": {
      "buckets": {
       "control": {
        "statements": 6,
        "rows": 12,
        "providerRows": 2042
       },
       "driver-returned": {
        "statements": 3,
        "rows": 52,
        "providerRows": 53
       },
       "probe": {
        "statements": 2,
        "rows": 110,
        "providerRows": 211
       },
       "selectivity": {
        "statements": 1,
        "rows": 1,
        "providerRows": 501
       },
       "title-hydration": {
        "statements": 11,
        "rows": 192,
        "providerRows": 447
       }
      },
      "readerRows": 282,
      "readerStatements": 12,
      "collaboratorRows": 85,
      "providerRows": 3254,
      "driverRows": 25,
      "selectivityStatements": 1,
      "probeStatements": 5,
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
     "latencyMs": 3277,
     "observed": false,
     "workBound": false,
     "indexLag": 0,
     "statements": 8,
     "readerRows": 222,
     "witnesses": [
      "gram"
     ],
     "account": {
      "buckets": {
       "control": {
        "statements": 6,
        "rows": 12,
        "providerRows": 2042
       },
       "driver-returned": {
        "statements": 1,
        "rows": 51,
        "providerRows": 52
       },
       "probe": {
        "statements": 1,
        "rows": 93,
        "providerRows": 193
       },
       "title-hydration": {
        "statements": 11,
        "rows": 140,
        "providerRows": 391
       }
      },
      "readerRows": 222,
      "readerStatements": 8,
      "collaboratorRows": 74,
      "providerRows": 2678,
      "driverRows": 25,
      "selectivityStatements": 0,
      "probeStatements": 2,
      "hydrationStatements": 5,
      "empty": false,
      "workBound": false,
      "indexLag": 0
     }
    }
   ],
   "elapsedMs": 7378
  }
 ],
 "current": null,
 "buckets": {
  "selectivity": {
   "statements": 7,
   "rows": 7,
   "providerRows": 1556
  },
  "control": {
   "statements": 12,
   "rows": 24,
   "providerRows": 4084
  },
  "driver-returned": {
   "statements": 4,
   "rows": 103,
   "providerRows": 105
  },
  "probe": {
   "statements": 3,
   "rows": 203,
   "providerRows": 404
  },
  "title-hydration": {
   "statements": 22,
   "rows": 332,
   "providerRows": 838
  }
 },
 "shapes": [
  {
   "shape": "SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind=? AND term=? LIMIT 501)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 2,
   "providerRows": 1002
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
   "providerRows": 53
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
   "rows": 1,
   "providerRows": 2
  },
  {
   "shape": "SELECT film_id,name_id,term,src_mask FROM film_search_term INDEXED BY film_search_term_by_film WHERE film_id IN (?) AND kind='name' ORDER BY film_id,name_id",
   "attempted": 3,
   "answered": 3,
   "unknown": 0,
   "rows": 203,
   "providerRows": 404
  },
  {
   "shape": "SELECT COUNT(*) AS n FROM (SELECT 1 FROM film_search_term WHERE kind='gram' AND term=? LIMIT ?)",
   "attempted": 1,
   "answered": 1,
   "unknown": 0,
   "rows": 1,
   "providerRows": 501
  },
  {
   "shape": "SELECT film_id,name_id FROM film_search_term WHERE kind='gram' AND term=? ORDER BY film_id,name_id LIMIT ?",
   "attempted": 1,
   "answered": 1,
   "unknown": 0,
   "rows": 51,
   "providerRows": 51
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
   "rows": 68,
   "providerRows": 168
  },
  {
   "shape": "SELECT film_id,year,poster FROM film_metadata WHERE film_id IN (?)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 49,
   "providerRows": 99
  },
  {
   "shape": "SELECT film_id FROM watchlist_film WHERE film_id IN (?)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 22,
   "providerRows": 72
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
   "rows": 50,
   "providerRows": 100
  },
  {
   "shape": "SELECT film_id id,source,value,source_version,provenance_json,observed_at FROM film_localization_source WHERE film_id IN (?)",
   "attempted": 2,
   "answered": 2,
   "unknown": 0,
   "rows": 89,
   "providerRows": 185
  },
  {
   "shape": "SELECT film_id,name_id FROM film_search_term WHERE kind='gram' AND term=? AND (film_id,name_id)>(?,?) ORDER BY film_id,name_id LIMIT ?",
   "attempted": 1,
   "answered": 1,
   "unknown": 0,
   "rows": 51,
   "providerRows": 52
  }
 ],
 "input": {
  "selectivity": {
   "statements": 6,
   "rows": 6,
   "providerRows": 1055
  }
 },
 "completion": {
  "shortlist": 7,
  "dense": {
   "selected": true,
   "sends": 6,
   "reason": null,
   "count": 501,
   "exactCount": 0,
   "prefixCount": 1
  }
 },
 "identity": "iptv"
}
```
