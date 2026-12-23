# AIR-1056: fail-closed Discovery archive reads (2026-12-23 UTC)

Card [AIR-1056](https://trello.com/c/rmkfwM9c). Offline only: no production read or write. Contract: [Discovery archive head](../../reference/data/discovery-archive-head.md).

## Digest compatibility

- Every writer of segment objects was traced through history: the Worker writer (string put with the digest of its UTF-8 encoding until AIR-917, encoded bytes since) and `scripts/discovery-ledger-split.mjs` (digest of the planned text it puts). Both hash the stored bytes. No writer records an `object` without a `sha256`, and only one manifest and segment `schemaVersion` (1) exists.
- `tests/discovery-archive-fail-closed.mjs` checks the real writer's stored bytes against every recorded digest, including non-ASCII text and a lone surrogate. `tests/discovery-ledger-split.mjs` runs the next Worker commit, now verifying, over the split's objects.
- Production objects were not read. The claim rests on the code, not on an inventory.

## Cost (synthetic)

Local workerd (Miniflare) with its local R2, 64 segments of 1,203 items each (76,992 items, 84.5 MB), median of five:

| Read of all 64 segments | ms |
| --- | --- |
| `arrayBuffer()` only | 188 |
| `arrayBuffer()` and SHA-256 | 268 |
| `object.json()` (previous path) | 1,173 |
| `arrayBuffer()`, SHA-256, decode and parse (new path) | 984 |

- Hashing is about 80 ms for all 64 segments, about 1.3 ms each. Decoding and parsing the verified bytes is not slower than `object.json()` here.
- Subrequests: no extra `GET` for a read; the verification before the first write adds one `GET` per rewritten segment not already read, at most 64 a commit.
- Memory: one segment's bytes (about 1.3 MB) at a time, in addition to what was held before; about 84 MB of short-lived buffers over a commit that rewrites every segment. The isolate limit was not measured.
- Wall time in production is dominated by R2: the AIR-533 measurement of 18 November 2026 recorded about 19 s for the 64 sequential segment reads, which is the expected upper order of the added `verifyMs`. It is an estimate; read `verifyMs` of the first natural commit.

These are local timings, not production CPU or latency figures. Manifests (about 44) are not hashed.
