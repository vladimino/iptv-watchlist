# AIR-934 Operation B: serving harness and one unsuccessful read

15 Dec 2026. The harness and its tests were prepared offline. One production read was sent later, on HEAD `19b0d139`, and stopped when the provider-row cap was crossed. That invocation is not serving acceptance. It was not repeated.

`scripts/film-search-serving-harness.mjs` is the invocation for the bounded serving measurement in `docs/runbooks/film-search-read-activation.md`. It reuses `searchFilms`, `createReadOnlyTraversalDb` and `createW2Adapter({readOnly:true})`. It does not call `runShadowLifecycle`, `exportAll`, `runClass`, `drainSearch` or `traversalDbFromW2Adapter`.

The class digest stays `f1878a69bade108e9285e9c148bba24a4e0f63d96cecab268abb89c187b8589b`. Caps are 50 000 provider `rows_read`, 400 sends, 120 seconds wall, 10 seconds per call, and `rows_written` 0. A missing meta, an unknown statement, or a crossed cap stops before the next send. There is no retry.

Each statement has one exact shape, including the unnamed browse continuation `film_id>?` and a watchlist membership statement on its own, which is probe. Reader statement counts reconcile to `work.statements`, and driver-returned statements fold into `probeStatements`. `workBound` and `indexLag` are read from the response body. Authority and display-title reads stay beside the reader total. A run returns PASS, INCOMPLETE or STOP with the wall clock, attempted sends, a measured `rows_read` subtotal, and null overall rows when any response lacked meta. Known writes stay separate from an unknown write total. A stop keeps the completed pages of the current class, with class elapsed time and per-page statement and row counts. A missing sample or a phase that did not run is INCOMPLETE. The receipt has no query text and no bound parameters.

`EXPLAIN QUERY PLAN` uses typed binds (numeric `LIMIT` and `name_id`, text terms and film ids). The asserted plans are indexed lookups, including `SEARCH film_search_term USING PRIMARY KEY`, `SEARCH film_search_sort USING COVERING INDEX film_search_sort_order`, `SEARCH film_search_term USING INDEX film_search_term_by_film`, and `SEARCH film_redirect USING INDEX film_redirect_by_target`. The fixture has 26 named sort rows and 30 unnamed rows. Browse reaches a third page through the unnamed `film_id>?` continuation, and that page has no further cursor. A second run fills the exact-name phase so the gram driver does not run and that class stays INCOMPLETE.

`node scripts/film-search-serving-harness.mjs run` exits 2 and sends nothing. The production entry collects its own indexed samples. An injected sample object is only for a targeted offline case. The Controller command, after review, is `node scripts/film-search-serving-harness.mjs run --confirm-go` with `D1_BACKFILL_ACCOUNT_ID` and `D1_BACKFILL_API_TOKEN` loaded and `D1_BACKFILL_DATABASE_ID` equal to `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. `tests/film-search-serving-harness.mjs` runs the eight classes on the migration chain through schema 77, including a nonempty hydration, owner and redirect reads, a later browse page, the unnamed continuation, a phase that does not run, and the real read-only adapter stop paths (missing meta, reported writes, a failed dispatch, a slow identity read before any SQL). Those tests do not send a production SELECT.

## One production invocation, 15 Dec 2026

HEAD `19b0d139`. One `run --confirm-go` after exact-head CI run 49505045594 was green. Identity `iptv`, database uuid `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`. No retry.

Terminal status **STOP**, code `cap_provider_rows_exceeded`, during browse page index 2. Wall 40448 ms. Identity read 359 ms. Attempted 260, sends 260, metadata GETs 1. `rowsReadMeasured` 50632, `rowsReadProvider` 50632, `rowsWrittenKnown` 0, `rowsWrittenUnknown` false.

| Class | Result |
| --- | --- |
| exact_name | complete, one page, plan relevance, witnesses exact/prefix/gram |
| prefix_name | complete, two pages, plan relevance |
| substring_rare | complete, one page, plan relevance, witnesses exact/prefix/gram |
| substring_dense | INCOMPLETE, `no_sample` (no gram in the eight-term range with bounded count 501) |
| short_tokens | INCOMPLETE: two pages ran, witnesses on those pages are exact/prefix, not token |
| browse | two completed pages, plan walk, witness walk; the class flag stayed incomplete because the third page crossed the provider-row cap before the class closed |

Bucket statements: selectivity 36 (input 27), control 109, driver-returned 15, probe 7, title-hydration 93. Those five buckets sum to 260 sends. `alphabetical_text` and `watchlist_filter` are absent because the stop happened before they started. The repeated control reads are about 5020 provider rows each page. Nothing was written. The run was not repeated. This is an unsuccessful measurement, not acceptance of serving.

The terminal receipt below is the JSON the command printed. It is unchanged. It has no query text and no bound parameters. Per-page `latencyMs`, `readerRows`, `providerRows`, witnesses and the stop page are in it.

```json
{
  "status": "STOP",
  "stop": {
    "code": "cap_provider_rows_exceeded",
    "shape": null
  },
  "wallMs": 40448,
  "attempted": 260,
  "sends": 260,
  "metadataGets": 1,
  "identityMs": 359,
  "rowsReadMeasured": 50632,
  "rowsReadProvider": 50632,
  "rowsWrittenKnown": 0,
  "rowsWrittenUnknown": false,
  "classes": [
    {
      "classId": "exact_name",
      "incomplete": false,
      "pages": [
        {
          "plan": "relevance",
          "items": 1,
          "next": false,
          "latencyMs": 5713,
          "observed": true,
          "workBound": false,
          "indexLag": 0,
          "statements": 19,
          "readerRows": 65,
          "witnesses": [
            "exact",
            "prefix",
            "gram"
          ],
          "account": {
            "buckets": {
              "control": {
                "statements": 13,
                "rows": 28,
                "providerRows": 5020
              },
              "driver-returned": {
                "statements": 3,
                "rows": 7,
                "providerRows": 10
              },
              "probe": {
                "statements": 2,
                "rows": 44,
                "providerRows": 55
              },
              "selectivity": {
                "statements": 8,
                "rows": 8,
                "providerRows": 917
              },
              "title-hydration": {
                "statements": 11,
                "rows": 5,
                "providerRows": 11
              }
            },
            "readerRows": 65,
            "readerStatements": 19,
            "collaboratorRows": 27,
            "providerRows": 6013,
            "driverRows": 7,
            "selectivityStatements": 8,
            "probeStatements": 5,
            "hydrationStatements": 5,
            "empty": false,
            "workBound": false,
            "indexLag": 0
          }
        }
      ],
      "elapsedMs": 5713
    },
    {
      "classId": "prefix_name",
      "incomplete": false,
      "pages": [
        {
          "plan": "relevance",
          "items": 25,
          "next": true,
          "latencyMs": 4125,
          "observed": true,
          "workBound": false,
          "indexLag": 0,
          "statements": 9,
          "readerRows": 204,
          "witnesses": [
            "exact",
            "prefix"
          ],
          "account": {
            "buckets": {
              "control": {
                "statements": 13,
                "rows": 28,
                "providerRows": 5020
              },
              "driver-returned": {
                "statements": 2,
                "rows": 51,
                "providerRows": 51
              },
              "probe": {
                "statements": 1,
                "rows": 85,
                "providerRows": 185
              },
              "title-hydration": {
                "statements": 11,
                "rows": 119,
                "providerRows": 362
              }
            },
            "readerRows": 204,
            "readerStatements": 9,
            "collaboratorRows": 79,
            "providerRows": 5618,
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
          "latencyMs": 4017,
          "observed": false,
          "workBound": false,
          "indexLag": 0,
          "statements": 8,
          "readerRows": 205,
          "witnesses": [
            "prefix"
          ],
          "account": {
            "buckets": {
              "control": {
                "statements": 13,
                "rows": 28,
                "providerRows": 5020
              },
              "driver-returned": {
                "statements": 1,
                "rows": 51,
                "providerRows": 76
              },
              "probe": {
                "statements": 1,
                "rows": 84,
                "providerRows": 184
              },
              "title-hydration": {
                "statements": 11,
                "rows": 125,
                "providerRows": 370
              }
            },
            "readerRows": 205,
            "readerStatements": 8,
            "collaboratorRows": 83,
            "providerRows": 5650,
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
      "elapsedMs": 8142
    },
    {
      "classId": "substring_rare",
      "incomplete": false,
      "pages": [
        {
          "plan": "relevance",
          "items": 1,
          "next": false,
          "latencyMs": 4366,
          "observed": true,
          "workBound": false,
          "indexLag": 0,
          "statements": 11,
          "readerRows": 9,
          "witnesses": [
            "exact",
            "prefix",
            "gram"
          ],
          "account": {
            "buckets": {
              "control": {
                "statements": 13,
                "rows": 28,
                "providerRows": 5020
              },
              "driver-returned": {
                "statements": 3,
                "rows": 1,
                "providerRows": 3
              },
              "selectivity": {
                "statements": 1,
                "rows": 1,
                "providerRows": 2
              },
              "probe": {
                "statements": 1,
                "rows": 1,
                "providerRows": 2
              },
              "title-hydration": {
                "statements": 11,
                "rows": 5,
                "providerRows": 11
              }
            },
            "readerRows": 9,
            "readerStatements": 11,
            "collaboratorRows": 27,
            "providerRows": 5038,
            "driverRows": 1,
            "selectivityStatements": 1,
            "probeStatements": 4,
            "hydrationStatements": 5,
            "empty": false,
            "workBound": false,
            "indexLag": 0
          }
        }
      ],
      "elapsedMs": 4366
    },
    {
      "classId": "substring_dense",
      "incomplete": true,
      "reason": "no_sample",
      "pages": []
    },
    {
      "classId": "short_tokens",
      "incomplete": true,
      "pages": [
        {
          "plan": "relevance",
          "items": 25,
          "next": true,
          "latencyMs": 4098,
          "observed": false,
          "workBound": false,
          "indexLag": 0,
          "statements": 9,
          "readerRows": 204,
          "witnesses": [
            "exact",
            "prefix"
          ],
          "account": {
            "buckets": {
              "control": {
                "statements": 13,
                "rows": 28,
                "providerRows": 5020
              },
              "driver-returned": {
                "statements": 2,
                "rows": 51,
                "providerRows": 51
              },
              "probe": {
                "statements": 1,
                "rows": 85,
                "providerRows": 185
              },
              "title-hydration": {
                "statements": 11,
                "rows": 119,
                "providerRows": 362
              }
            },
            "readerRows": 204,
            "readerStatements": 9,
            "collaboratorRows": 79,
            "providerRows": 5618,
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
          "latencyMs": 3939,
          "observed": false,
          "workBound": false,
          "indexLag": 0,
          "statements": 8,
          "readerRows": 205,
          "witnesses": [
            "prefix"
          ],
          "account": {
            "buckets": {
              "control": {
                "statements": 13,
                "rows": 28,
                "providerRows": 5020
              },
              "driver-returned": {
                "statements": 1,
                "rows": 51,
                "providerRows": 76
              },
              "probe": {
                "statements": 1,
                "rows": 84,
                "providerRows": 184
              },
              "title-hydration": {
                "statements": 11,
                "rows": 125,
                "providerRows": 370
              }
            },
            "readerRows": 205,
            "readerStatements": 8,
            "collaboratorRows": 83,
            "providerRows": 5650,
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
      "elapsedMs": 8037
    },
    {
      "classId": "browse",
      "incomplete": true,
      "pages": [
        {
          "plan": "walk",
          "items": 25,
          "next": true,
          "latencyMs": 3794,
          "observed": true,
          "workBound": false,
          "indexLag": 0,
          "statements": 7,
          "readerRows": 109,
          "witnesses": [
            "walk"
          ],
          "account": {
            "buckets": {
              "control": {
                "statements": 13,
                "rows": 28,
                "providerRows": 5020
              },
              "driver-returned": {
                "statements": 1,
                "rows": 51,
                "providerRows": 51
              },
              "title-hydration": {
                "statements": 11,
                "rows": 98,
                "providerRows": 332
              }
            },
            "readerRows": 109,
            "readerStatements": 7,
            "collaboratorRows": 68,
            "providerRows": 5403,
            "driverRows": 25,
            "selectivityStatements": 0,
            "probeStatements": 1,
            "hydrationStatements": 5,
            "empty": false,
            "workBound": false,
            "indexLag": 0
          }
        },
        {
          "plan": "walk",
          "items": 25,
          "next": true,
          "latencyMs": 3891,
          "observed": false,
          "workBound": false,
          "indexLag": 0,
          "statements": 7,
          "readerRows": 123,
          "witnesses": [
            "walk"
          ],
          "account": {
            "buckets": {
              "control": {
                "statements": 13,
                "rows": 28,
                "providerRows": 5020
              },
              "driver-returned": {
                "statements": 1,
                "rows": 51,
                "providerRows": 52
              },
              "title-hydration": {
                "statements": 11,
                "rows": 128,
                "providerRows": 374
              }
            },
            "readerRows": 123,
            "readerStatements": 7,
            "collaboratorRows": 84,
            "providerRows": 5446,
            "driverRows": 25,
            "selectivityStatements": 0,
            "probeStatements": 1,
            "hydrationStatements": 5,
            "empty": false,
            "workBound": false,
            "indexLag": 0
          }
        }
      ],
      "elapsedMs": 7685
    }
  ],
  "current": {
    "classId": "browse",
    "page": 2
  },
  "buckets": {
    "selectivity": {
      "statements": 36,
      "rows": 57,
      "providerRows": 3859
    },
    "control": {
      "statements": 109,
      "rows": 238,
      "providerRows": 43158
    },
    "driver-returned": {
      "statements": 15,
      "rows": 365,
      "providerRows": 422
    },
    "probe": {
      "statements": 7,
      "rows": 383,
      "providerRows": 795
    },
    "title-hydration": {
      "statements": 93,
      "rows": 785,
      "providerRows": 2398
    }
  },
  "input": {
    "selectivity": {
      "statements": 27,
      "rows": 48,
      "providerRows": 2940
    }
  },
  "identity": "iptv"
}
```
