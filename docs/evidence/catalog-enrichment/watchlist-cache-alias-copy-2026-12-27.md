# Watchlist cache alias copy, 27 December 2026

Owner-approved one-time run of `scripts/watchlist-cache-alias-copy.mjs` against production D1 `iptv`.

- Dry run: 22 titles on 21 Films, 0 skipped, digest `d71db9eec215b879a5ed0fbed69cf5fc34ca1490124be54d5813b7a756263525`, 0 rows written.
- Apply at 21:25 UTC: 22 aliases on 21 Films, 0 skipped, 3135 provider rows written.
- Readback dry run: 0 writes, all 22 `already_held`.

Three cache titles that matched unrelated showings were not copied. The frozen cache is still read at runtime; removing those readers is a later change.
