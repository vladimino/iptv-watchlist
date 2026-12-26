# AIR-1183: Letterboxd movie pages that link a TMDB series

Observed 2026-12-26 by one public read of each film page (no production access, nothing stored).

| Page `/film/…` | `boxd.it` | `data-tmdb-type` / `data-tmdb-id` | TMDB button | Year |
|---|---|---|---|---|
| `hercules-2005` | `1AT8` | `movie` / `22211` | `tv/45608` | 2005 |
| `jason-and-the-argonauts-2000` | `1k60` | `movie` / `30999` | `tv/25406` | 2000 |
| `the-bible` | `6jTA` | `movie` / `211845` | `tv/43899` | 2013 |

Each page had no other `movie/` or `tv/` TMDB link. With the change, `classifyRatedArchiveCheck` over the fetched HTML and a stubbed TMDB TV document answered `verified`, `tmdb_tv`, with the link's id. The TMDB documents themselves were not fetched.
