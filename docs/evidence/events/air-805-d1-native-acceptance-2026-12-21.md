# AIR-805: D1-native Events final-acceptance evidence — 21 December 2026

[AIR-805](https://trello.com/c/Lh1M8Njs) · [ADR 0240](../../adr/0240-events-are-d1-owned-relational-facts.md).

**Verdict: HOLD. Not overall PASS. Not Done.** This page consolidates dated receipts for the docs-only acceptance package. It does **not** close AIR-805. Bounded-reads investigation of `closeHourlyEpisodeProgress` remains open on the card ([Controller 21 Dec 2026 15:29 Madrid](https://trello.com/c/Lh1M8Njs#comment-6b2937b6cd165083bb12c964)). This session did not query production D1, did not open `/events` interactively, and did not run producers, flags, Tasks, Access or L3.

Compiled 21 Dec 2026, Europe/Madrid, from live Trello receipts and `origin/main` `2d45ca5f`. Present runtime values must still be read live; the figures below are the dated captures they cite.

## Scope of this page

AIR-805 asks for one D1 journal authority, actual type writers/readers, C2 history/order/aliases, canonical Russian title and fallback, natural publication/replay/no duplicate toast, Monitor and independent failures, no history scan for owed, bounded reads, R2 as offline evidence only, R1 recovery on common D1, and reconciliation of retirement gates. Owner UI/product acceptance on actual natural events; no artificial runs.

This package records what is already proven on the native prerequisites and where the remaining HOLD sits. It updates maintained docs that still spoke in the present tense as if 0087, per-tick emission or a legacy GET were current.

## Native prerequisites (Controller 21 Dec 2026 15:29 Madrid)

All eleven native checklist items were re-read as Готово and `complete=true`:

| Card | Receipt |
| --- | --- |
| [AIR-720](https://trello.com/c/yO6f8omz) C2 switch | Marker `d1` generation 1, `switched_at` `2026-12-20T11:44:26.425Z`. Parity window 3: [2400/2400](https://trello.com/c/yO6f8omz#comment-6b27c037da91609bb45064fc). Owner natural acceptance of live D1 families Catalog / Letterboxd / Discovery / EPG (seq 2442–2446): [17:23 Madrid](https://trello.com/c/yO6f8omz#comment-6b28010df374a799d5d40982). Prediction, Taste and Poster were not required for that close. |
| [AIR-797](https://trello.com/c/V3ZFOCDx) | GET `/api/events` is D1-only. Non-`d1` / unreadable marker → `503` `event_publication_unavailable`. Bootstrap retired. [Done 18:20 Madrid](https://trello.com/c/V3ZFOCDx#comment-6b280e76d1cc0c7c9586d7cd). |
| [AIR-798](https://trello.com/c/9vEcknGp) | Discovery R2 fault ledgers retired as runtime. Leftover objects remain evidence. [Done 18:46 Madrid](https://trello.com/c/9vEcknGp#comment-6b28149f70453389cfebc679). |
| [AIR-799](https://trello.com/c/FSs2HCRs) | `EVENTS_PUBLICATION` and the 0057 split retired as live admission. Binding already absent at the AIR-800 L0. |
| [AIR-800](https://trello.com/c/wX1q7kFa) | Migration 0087 applied 20:27 Madrid, schema v87, split objects gone, marker unchanged. [Controller PASS](https://trello.com/c/wX1q7kFa#comment-6b282ca0a382ac725a72b8b7). Dated apply: [0087 apply](../d1-migration/air-800-0087-apply-2026-12-20.md). |
| [AIR-801](https://trello.com/c/dz7FvbXy) | KEEP Canonical Producer transport ack (`state` / `attempts` / `next_attempt_at` / `delivered_at`). [Done 19:32 Madrid](https://trello.com/c/dz7FvbXy#comment-6b281f619ded8a3ad3a9b226). |
| [AIR-802](https://trello.com/c/guYilSqm) | KEEP Letterboxd slot transport ack. [Done 19:57 Madrid](https://trello.com/c/guYilSqm#comment-6b28253baaece88cd5b46692). |
| [AIR-803](https://trello.com/c/qSNwBkb4) | KEEP Prediction outbox transport ack. [Done 20:52 Madrid](https://trello.com/c/qSNwBkb4#comment-6b28321303451cd73320d48b). |
| [AIR-804](https://trello.com/c/yu2x0scN) | KEEP Catalog Enrichment episode transport ack. [Done 15:09 Madrid 21 Dec](https://trello.com/c/yu2x0scN#comment-6b29335d0113ce0314bf8a2c). |
| [AIR-738](https://trello.com/c/Dcbdlf40) | 0088 applied 20:58 UTC; Controller PASS. Reporting not activated by that apply. [0088 apply](../d1-migration/air-738-0088-apply-2026-12-20.md). |
| [AIR-739](https://trello.com/c/xx13311j) | First open episode row 20 Dec 23:04 Madrid (`lower_gen` 33). Owner product acceptance of hourly progress as currently deployed: [21 Dec 14:37 Madrid](https://trello.com/c/xx13311j#comment-6b292ba805d5d63c5682ab25). Per-tick publication remains retired (AIR-927 / ADR 0254; AIR-928 cleanup). |
| [AIR-721](https://trello.com/c/7wL8enZN) | Owner product acceptance of current Russian titles on a historical Watchlist event (Семейный план): [13 Dec](https://trello.com/c/7wL8enZN#comment-6b1e5fd85b0ad05daedde7cb). Presentation only; stored payload unchanged. |

## Owner UI observation (not blanket proof)

[21 Dec 2026 15:21 Madrid](https://trello.com/c/Lh1M8Njs#comment-6b2935f170a9437d20b87196): the owner used «В эфире» through the day after C2. The journal worked well; no gaps, missed events or duplicate toasts were observed. Small earlier data/toast bugs had already been fixed.

Controller read-only look at the open tab `https://iptv.vladimino.workers.dev/events?return=%2F%3Fstarted%3D1`: ordinary 20–21 Dec rows (EPG, Watchlist/Ratings, Discovery, Catalog Enrichment, warnings with detail, pre-C2 history, film links). No independent interactive scroll/click/reload in that session, so UX replay and absence of duplicates are the owner's observation. Representative natural product verification; **not** proof of every type and **not** a Done GO.

## What main already says vs what was stale

On `origin/main` `2d45ca5f`, [events.md](../../reference/domain/events.md) already described C2 GET as D1-only and per-tick as retired in the type table, and then still said in present tense:

- line 3 / line 5: 0087 **not applied**, leftover `event_publication` rows still waiting for L3;
- ~302 / ~317: the Worker still emits one Event per terminal tick until the episode gate;
- ~516–529: `event_authority` 0062 delivered inert, current GET still the legacy list;
- closing “Accepted target, not current behavior”: R2 payload + D1 index split still binding.

Those present-tense claims contradict the receipts above. Historical delivery slices (AIR-791, AIR-793, AIR-796 as shipped) are **not** rewritten; they get dated notes where they still speak as if the switch had not happened.

## Monitor after 0087

After the DROP, leftover Monitor `eventPublication` is `active: false`, `readable: true`, `pending: null` (complete absence of 0057 objects is `absent`, not `invalid`). That is **not** a proof of zero owed work. Carriers that AIR-801–804 KEEP still hold delivery witnesses. R1 recovery remains common D1 Time Travel; no new export.

## Bounded reads (open HOLD)

[Controller 15:29 Madrid](https://trello.com/c/Lh1M8Njs#comment-6b2937b6cd165083bb12c964): `closeHourlyEpisodeProgress` reads finished/stopped ticks of the open and last-closed episodes before applying `cap=8`. Already-published useful hours are point SELECTs by id and do not consume the cap. That is not a scan of all `event_record`. A sibling worker owns the lifecycle-bound / long-episode investigation. Until that lands, this page does not claim overall PASS.

## Limits

- No production write, flag, Task, Access, migration or L3 in this package.
- No rewrite of accepted ADRs.
- Figures (seq 2442–2446, 2400/2400, schema 87 then 88, `event_record` 2407 at the 0087 readback) are dated. Later natural Events move the live head.
- Owner observation does not cover every Event type. Prediction remained off through C2 natural close.
- Leftover R2 `events/items/` is offline evidence; 0087 did not delete it.
