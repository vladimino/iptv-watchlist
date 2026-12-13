# AIR-938: Started canonical display title (offline proof, 2026-12-13)

Scope: the title of a new `POST /api/started` mark. **Offline evidence only; no production read or write was performed.** This is not a dark delivery. `setStarted` calls the shared title reader on the live route. The next ordinary `POST /api/started` after deploy uses it. Merge waits for a recorded owner authorization of that cutover. Rollback is a code revert: marks and events already written stay as stored, including a null title. No flag, Task, Access change or migration is part of the cutover.

## What changed

- `catalogStartedFilm` no longer selects a private localization tier. After the identity bridge has confirmed one `film.id`, the injected `titleReader` is the shared `displayTitles` responsibility. The Film row read keeps `canonical_identity`, `original_title` and the metadata year.
- `setStarted` passes that reader through the one Worker helper `canonicalDisplayTitles`, the same call Events presentation uses. The stored event stays `{id, title, year, tmdb}`. The witness `canonicalFilmId` and the event digest are unchanged.
- A resolved title is stored as that string. A missing title with an original stores no title. An owner conflict and a title read that fails without a Film/Person fence code, including an ordinary `canonical_read_unavailable` from the title reader's redirect-ancestor SELECT, store no label. With no original the stored title is the placeholder «Фильм». A held, unreadable or moved marker is still a typed refusal and writes nothing.
- The identity is admitted once. The title read names that `film.id` and does not look the claim up again, so a claim that moves between the admission and the title read cannot change the film, the TMDB claim or the witness. The title read runs only for a new transition. A same-state replay delivers the stored event and does not call it. A cancellation is not blocked by a title-only fault. A cancellation whose identity now names another movie keeps the stored film and does not read the title.
- The stored event stays `{id, title, year, tmdb}`. The witness and the digest are unchanged. Historical events are not rewritten. `GET /api/events` may add response-only fields on a blank started or unstarted title: `titleState: title_conflict` when the current resolution is an owner conflict, or `title` plus `titleLabel: original_title` when the current resolution is missing and the Film has an original title. A non-blank stored title is kept and is not labelled, even when its text equals the original. A blank title with no current fallback renders «Название недоступно». A conflict renders «Названия расходятся». The labelled original renders «<title>, исходное название». Each keeps the existing film link. No canonical `/film/<film.id>` link is emitted. No stored field was added.

## Checks

`tests/started-display-title.mjs` (real migration chain, sqlite D1 stand-in, real `catalogStartedFilm`, real `displayTitles`, compared with `filmDetailVerdict`):

| Case | Result |
| --- | --- |
| Owner entry over a stale owner projection and an automatic candidate | title «Имя владельца», tier `owner`; same value as the detail verdict |
| Owner entry removed | the projection is not the title; the automatic candidate remains, matching detail |
| Two owner values, plus a lower tier and an original title | `title_conflict`, title null, no original-title fallback; candidate values match detail |
| No localization, original title present | `title_missing`; detail invents no title; Started exposes the original title as a labelled fallback |
| Empty original title | `title_missing`, title null, no fallback |
| No title reader | identity `found`, title is only that original-title fallback; the private localization tier is not consulted |
| Title reader throws a generic error | identity stays `found`, `titleState: unavailable`, title null |
| Title reader throws `film_person_held` | rethrown; not reported as absent |
| Title reader throws `canonical_read_unavailable` | identity stays `found`, `titleState: unavailable`, title null; not a 404 and not a fence |
| Unknown id | `absent`, and the throwing reader is not called |
| Redirect source | `retired` before any title read |
| Marker moves to held during the title read | `film_person_generation_moved` |
| Read-only | file hash unchanged |
| Statements | 30 for one `catalogStartedFilm` call that also reads the title; the same 30 on a second identical call; 30 again for a six-candidate conflict. The route admits identity once and then reads the title of that film id: 36 statements, the same on a second call |

`tests/started.mjs` and `tests/started-d1.mjs` drive the real `POST /api/started` route, on the legacy mark path and on D1. A new mark stores the owner title rather than the stale projection. A conflict stores `title: null` and still sets the mark. A projection with no owner entry is not the title. A same-state repeat keeps the stored event after the owner title changes, and a same-state repeat while the title reader's redirect-ancestor SELECT throws does not call that SELECT and does not rewrite the stored event. A cancellation during that throw answers 200, clears the mark and stores no label. A cancellation whose Letterboxd claim now belongs to another movie keeps the stored film and does not call that SELECT. A cancellation whose claim is moved after the identity admission, while the title read is in progress, keeps the admitted film's title and TMDB claim and does not query `film_external_id` again. A first mark during that throw answers 200 with a null title. A redirect source stays 410 with zero writes. The previous title, year, trusted TMDB, placeholder and identity-refusal cases still hold.

`tests/canonical-read-model.mjs` still pins one `CanonicalReadModel.displayTitles(env, ids)` line in the Worker. `tests/event-film-titles.mjs` and `tests/canonical-catalog-reader.mjs` pass.

## Limitations

- No production Started mark, Event or Film row was read or written. Acceptance of a live new mark is a later read after deploy, not this proof.
- `GET /api/events` still overlays a later resolved title and still keeps a non-blank stored title when the current resolution is an owner conflict or has no value. Response-only, and only for a blank started or unstarted title: `titleState: title_conflict`, or the current original with `titleLabel: original_title`. A stored historical string is not labelled, including when it equals the original. Nothing is written back.
- Rendered QA on 2026-12-13 also covers the labelled original, headless Chrome, the real `eventHTML` and `public/styles.css`, no screenshot stored. «Оригинал, исходное название (2001)» links to `/film/tmdb_12`. At 1280×800 the link is one line, 292×20, with no horizontal overflow. At 390×844 it wraps to two lines, 298×44, and stays inside the viewport.
- Rendered QA on 2026-12-13, headless Chrome, the real `eventHTML` output and `public/styles.css` on the events screen, no screenshot stored. At 1280×800 both statuses are one line, with no horizontal overflow: «Название недоступно (1999)» links to `/film/tmdb_11` (227×20) and «Названия расходятся (2012)» links to `/film/tmdb_32` (223×20). At 390×844 the same text and links stay inside the viewport and wrap to two lines (310×44 and 307×44), still with no horizontal overflow. The link colour is the existing film-link colour.
- The dark Film detail route stays dark. This change emits no canonical permalink.
