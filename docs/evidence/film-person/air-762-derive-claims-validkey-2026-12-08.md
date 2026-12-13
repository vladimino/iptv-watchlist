# AIR-762: derived-claims KEY_FORMS alignment (claims_parity pause at O2 completion)

Dated record of the third execution pause under [AIR-762](https://trello.com/c/86deliDI) and the offline definition fix it produced. **No production write is authorized by this record**; the one routine read-only `--validate` it prepares is L0 (no new owner GO needed, per the coordinator's direction on the card) and must run from the merged tree of the fix PR, with the original baseline/facts.

## What happened (read back live, sanitized)

`--run` under pin `082a7438…` applied all 844 ready merges of the post-seed plan (ledger total 844 including the 60 from the paused first execution; the drained continuation applied the remaining 784), then its internal final validation stopped as `validation_failed` on exactly one check: `claims_parity`. Every other check passed and all seven validation-SQL counts were 0. A read-only diagnostic snapshot (the operator's own `readSnapshot` + `deriveClaims`/`compareClaims`) then measured the disagreement exactly:

- stored claims 57,077; derived claims 57,083; **missing 6, extra 0, wrong 0**; competing claims 0.
- All six missing keys are native `letterboxd_person` claims for slugs containing spaces — `Ana de Armas`, `Aniela Zeig`, `Anthony Russo` (director), `Exavier Montanez`, `Joe Russo` (director), `Moon Bloodgood` — each expected at its own record's Person.

Root cause is a definition mismatch, not data loss (lossless-facts comparison was green): `KEY_FORMS` (ADR 0236 decision 2, shared `validKey` in `src/canonical-person-key.js`) rejects spaces and every writer path that maintains the stored claim map (`claimsOfList` consumers: seed, S4 admission, `recordWriteStatements`) filters by it, so no such claim was ever stored. `deriveClaims` in the offline reconciliation module built its expected universe from record ids **without** the form check, so it expected six claims that by contract cannot exist. `competing` was 0 because each spaced record is held by one Person — the keys were simply unclaimable, singularly.

## The fix (this PR, offline only)

`deriveClaims` (`src/domain/canonical-person-reconciliation.js`) now applies the shared `validKey` to the **derived** universe — native keys from record ids and bridge keys from evidence rows alike. Nothing else changes:

- `compareClaims` is untouched, and the **stored** map is not filtered: an invalid-form stored claim still fails parity as `extra`, a missing or wrong-owner valid claim still fails as `missing`/`wrong` — regression-proven below.
- Membership, grouping/resolver, lossless-facts comparison, checks and thresholds are unchanged; no record id is normalized, no claim is inserted or deleted, seed/run are not re-executed. The expected effect on the paused production state is exactly: the six spaced slugs leave the derived universe, parity becomes exact, and validation passes on the data as-is.
- Separate follow-up (coordinator-scoped, not in this PR, not blocking O2 closure on a green validation): `claimsOfKeys`/`keysOfPersonsSql` in the S2 writer path do not apply `validKey`, so a future merge/split involving a spaced record could insert such a claim through that path. That writer-consistency fix belongs before O3. *Closed under [AIR-764](https://trello.com/c/wrfVmBBM): `claimsOfKeys` now filters every SQL-derived key relation through `validKeySql`, the SQL twin of `validKey` (see the [Canonical Person reference](../../reference/domain/canonical-person.md)); offline only, no data change.*

Offline proofs added: S3 regression section — spaced native excluded from derived claims and from `competing`, invalid bridge value excluded, valid native pair / native-first / valid bridge claims preserved, stored invalid claim still `extra`-fails, missing/wrong-owner valid claims still fail. Operator proof — a spaced-slug legacy world seeded end-to-end (no claim stored for the invalid key), settled by the plan, and standalone `--validate` against the original saved facts passes with zero batches sent; the pre-existing main-world standalone-validate asserts now also pin `writes:false` and zero batches. Neighbours green locally (writers-shadow, membership, migration-0058, canonical-person); exact-head CI is the authoritative gate.

## Continuation this prepares (no new owner GO: read-only L0)

After merge, from a checkout at the merged tree (record the merge SHA; the operator file itself is unchanged by this fix, pin `082a7438…` still describes its bytes):

```
node scripts/canonical-person-o2-production.mjs --target iptv --validate --state-dir /Users/vladimino/air762-o2-state
```

Exactly one such validation, with the original post-seed baseline/facts (not recreated). Expected: `ok:true`, `complete:true`, zero missing/extra/wrong claims, zero validation-SQL violations, `factsComparison: compared`, no writes. Any other result is a STOP for RCA — no repair, no re-run of seed/run. The operation's full evidence (844 committed merges + this final readback) then goes into a separate dated evidence PR for independent O2 acceptance; AIR-763 remains waiting until that PASS.

## Documentation impact

Updated: [Canonical Person reference](../../reference/domain/canonical-person.md) (validation row: derived universe applies `validKey`, stored map unfiltered), this evidence record and both evidence indexes. No schema change, no ADR change (the fix aligns the offline derivation with the already-Accepted KEY_FORMS contract every writer path implements), no Mermaid change.
