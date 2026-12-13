# AIR-938: Started canonical display title (offline proof, 2026-12-13)

Scope: the title of a new `POST /api/started` mark. **Offline evidence only; no production read or write was performed.**

## What changed

- `catalogStartedFilm` no longer selects a private localization tier. After the identity bridge has confirmed one `film.id`, the injected `titleReader` is the shared `displayTitles` responsibility. The Film row read keeps `canonical_identity`, `original_title` and the metadata year.
- `setStarted` passes that reader through the one Worker helper `canonicalDisplayTitles`, the same call Events presentation uses. The stored event stays `{id, title, year, tmdb}`. The witness `canonicalFilmId` and the event digest are unchanged.
- A resolved title is stored as that string. A missing title stores the original title, or the placeholder «Фильм» when there is none. An owner conflict and a title read that fails without a Film/Person fence code store no label. A held, unreadable or moved marker is still a typed refusal and writes nothing. A same-state request re-delivers the stored event and does not recompute the title. Historical events are not rewritten. No canonical `/film/<film.id>` link is emitted.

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
| Title reader throws `film_person_held` or `canonical_read_unavailable` | rethrown; not reported as absent |
| Unknown id | `absent`, and the throwing reader is not called |
| Redirect source | `retired` before any title read |
| Marker moves to held during the title read | `film_person_generation_moved` |
| Read-only | file hash unchanged |
| Statements | 30 for one Film with an owner title; the same 30 on a second identical call; 30 again for a six-candidate conflict (not one statement per candidate) |

`tests/started.mjs` and `tests/started-d1.mjs` drive the real `POST /api/started` route. A new mark stores the owner title rather than the stale projection. A conflict stores `title: null` and still sets the mark. A projection with no owner entry is not the title. A same-state repeat keeps the stored event after the owner title changes. A title-read fault answers 200, sets the mark, and stores no label. A redirect source stays 410 with zero writes. The previous title, year, trusted TMDB, placeholder and identity-refusal cases still hold.

`tests/canonical-read-model.mjs` still pins one `CanonicalReadModel.displayTitles(env, ids)` line in the Worker. `tests/event-film-titles.mjs` and `tests/canonical-catalog-reader.mjs` pass.

## Limitations

- No production Started mark, Event or Film row was read or written. Acceptance of a live new mark is a later read after deploy, not this proof.
- `GET /api/events` presentation is unchanged: it may overlay a later resolved title and it keeps stored text when the current resolution is an owner conflict or has no value. This change does not rewrite stored events.
- The events screen was not modified. A stored null title renders as an empty started line.
- The dark Film detail route stays dark. This change emits no canonical permalink.
