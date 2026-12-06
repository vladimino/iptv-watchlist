# Workers AI model lifecycle and pricing for Person name fallback (AIR-756)

Observed 2026-12-05 UTC from the Cloudflare developer documentation (Workers AI pricing page, model pages and the 2026-11-05 planned-deprecations changelog). Offline evidence only: no inference was run, no `AI` binding is declared and no production call was made. Re-check before any activation; provider facts move.

## Lifecycle

- `@cf/qwen/qwen3-30b-a3b-fp8` (Qwen3 30B) was deprecated on 2026-11-20 together with `qwq-32b`, `llama-3.1-8b-instruct-fp8`, `llama-3.2-1b/3b-instruct`, `deepseek-r1-distill-qwen-32b`, `glm-5.2` and `glm-5.3-flash`. Requests return HTTP `410 Gone`, error code `5028`. `src/person-enrichment-ai.js` refuses every model in `RETIRED_MODELS` with `person_ai_model_retired` before a call is built.
- Documented smaller-model replacements: `@cf/google/gemma-4-26b-a4b-it` and `@cf/qwen/qwen3.8-27b`.

## Pricing (billing is in neurons, $0.011 per 1,000)

| Model | USD per M input / output tokens | Neurons per M input / output |
| --- | --- | --- |
| `@cf/google/gemma-4-26b-a4b-it` (default candidate) | 0.100 / 0.300 | 9091 / 27273 |
| `@cf/qwen/qwen3.8-27b` | 0.450 / 3.200 | 40909 / 290909 |

The free allocation of 10,000 neurons per day is **not** a throttle and is not modelled; cost accounting reports the billable token cost and the neurons.

## Offline evaluation

`tests/fixtures/person-name-eval.json` (6 Persons: Latin, Hangul, Chinese, Japanese, Thai) and `tests/person-enrichment-ai.mjs` check the validator (per-item accept, retry or reject; malformed, unknown, duplicate, reordered, mixed-script answers), the cost model and the retired-model guard against a stub runner. A stub run of 420 input and 180 output tokens costs about $0.000096 for the six items. This is a contract check, **not** a measurement of any model's quality: choosing the production model needs a separately approved live evaluation.
