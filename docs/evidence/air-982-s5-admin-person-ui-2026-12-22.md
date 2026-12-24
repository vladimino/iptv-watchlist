# AIR-982 S5: Admin Person UI (offline, rendered QA)

[AIR-982](https://trello.com/c/vgbkePXK) · 22 December 2026 · L0, offline. No production read or write. ADR 0270 slice S5.

## Delivered

The canonical Person group and Person card of `/admin` over the merged S4 routes (`/api/admin/person-search`, `/person-id/<segment>`, `/person-id/<segment>/filmography`): `src/admin/person-client.js` (typed view models), `src/admin/person-view.js` (pure markup), wiring in `public/admin.js` and `src/admin/client.js`, styles in `public/admin.css`. With no quality queue the Person group is the global canonical Person search/browse (cursor paging, one result per human) and the Person card is the canonical read; a quality queue keeps the pinned snapshot views unchanged. GET only; no snapshot read, programme scan, provider lookup or legacy cache; no owner editor and no write control (S6a/S6b).

## Typed states rendered as states

Search: found, redirected (with the requested id), ambiguous (no competing ids), unknown, unavailable with `person_search_index_unbuilt` (lists the lookups that still work) and `person_authority_legacy`, stale cursor (rows kept, walk ends, restart), empty exhausted, empty-but-continuing, name conflict/missing, stale matched name, partial index. Card: found, redirected, conflict (name and key), absent, ambiguous, invalid, unavailable. Filmography: ready, redirected, stale cursor after a merge or split, retired Film (`person_filmography_noncanonical`), Films outside the programme, unreadable Film.

## Checks

| Test | Covers |
| --- | --- |
| `tests/admin-person-page.mjs` (new) | the real client, markup and page script over the real S4 routes and migration chain: every state above, paging, focus after More, no write control, GET only, zero snapshot reads, zero network, zero writes, SELECT only |
| `tests/admin-canonical-client.mjs`, `admin-shell.mjs`, `admin-canonical-page.mjs`, `admin-canonical-actions.mjs` | updated: the canonical catalogue no longer reads snapshot people; queue views keep the snapshot Person card and name form |

## Rendered QA (Chromium, 1280 and 390 px, deviceScaleFactor 1)

22 states, desktop and mobile each (browse, more, name search, redirected id, unknown id, empty, unbuilt, legacy, stale search cursor, card found, filmography more, redirected, name conflict, key conflict, no name, unusable portrait, absent, invalid, legacy card, retired Film, stale filmography cursor, unbuilt with working lookups). No horizontal overflow, no page errors; tap targets of the buttons are at least 44 px; keyboard: Enter on a result opens the card and focuses its title, Enter on "Показать ещё фильмы" focuses the first new Film. Screenshots are not committed: the repository rule ([Visual QA](../process/agent-workflow.md)) forbids committing them.

## Deviations and open points

1. No screenshots in the repository (repository rule above).
2. Owner name editing: the snapshot name form remains reachable only from quality queues; the catalogue default card is read-only until S6a re-bases the editor on the canonical Person.
3. The portrait is shown with `<img>` only for a stored `https` reference on image.tmdb.org or upload.wikimedia.org (exact host, no credentials or port, no referrer; commons.wikimedia.org serves file pages and stays text); any other reference is shown as text.
4. The role filter of the filmography route is not exposed in the UI.
5. The page does not show the programme-membership fact (S4 deviation 4).

Review follow-up: hostile-text escaping and look-alike portrait host tests added; portrait host check now parses the URL (https, exact host, no credentials or port, non-root path); commons.wikimedia.org dropped from image hosts. Mutation checks (removing the escape on the name, portrait source, alias, alt text; weakening the host or protocol check) each fail `admin-person-page.mjs`. The stale-filmography state was rendered at 390 px in the QA run (state 21, mobile).
