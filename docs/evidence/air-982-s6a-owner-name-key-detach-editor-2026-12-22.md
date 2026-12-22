# AIR-982 S6a: owner name, key-row and detach editor on the canonical Person (offline, rendered QA)

[AIR-982](https://trello.com/c/vgbkePXK) · 22 December 2026 · L0, offline. No production read or write, no flag, no schema apply, no Task, no deploy as activation. ADR 0270 slice S6a (decision 6 and the S6a row of the decision 8 disposition table). ADR 0270 is unchanged. S6b (merge and undo) is a separate slice and is not in this change.

**Correction (22 December 2026):** "no deploy as activation" must not be read as "not deployed". The merge of this slice to `main` deployed it (`wrangler deploy`, no schema or flag change). It also retired the snapshot name review in canonical mode on that deploy. See the [deployment record](air-982-closeout-2026-12-22.md#deployment-what-is-live).

## Delivered

The owner editor on the canonical Person card of `/admin`, in the default catalogue. It closes the interim gap the owner accepted at S5 ("Принять разрыв до S6a"): S5 removed the snapshot-bound **Добавить вариант** and **Сделать предпочтительным** form from the no-queue catalogue. Five owner actions, each in two steps:

| Action | Write path | Search units |
| --- | --- | --- |
| `prefer` (preferred name) | `recordPersonState`, owner reviewed localization on the carrier record | rewritten, bound checked |
| `add_alias` (name variant) | `recordPersonState` with the new optional `person.aliases` input, a `name` alias row mirrored into `person_record_alias` (source `owner`) | rewritten, bound checked |
| `reject` / `reverse` (bridge key row) | existing owner decision, `applyRegisteredDecision`, receipted fenced `rejectKeyRow` / `reverseKeyRowRejection` | none (no name input changes) |
| `detach` (records leave the Person) | existing owner decision, receipted fenced `splitPerson` (native-closed) | rewritten for the old and the new Persons, bound checked |

"Different" is not an action: it is the rejection of a key row or the detach of records, and the UI has no standalone button for it (the test asserts it).

1. `src/canonical-person-owner-preview.js` (new): `previewOwnerCommand` is a pure plan from the input: SELECT statements only, no registration, no receipt, no write. It returns the exact consequences, the revision pins, the search-unit measurement and a **preview digest** over the contract, the normalized input, the pins and the consequences. `confirmOwnerCommand` re-plans and refuses (`person_preview_digest_mismatch`) unless the fresh plan yields the digest the owner confirmed; a Person that moved is `person_owner_decision_stale` and is never refreshed. The command id is a digest of the normalized input alone, so a replay is recognised from the stored effect (before the revision check, because the revision moved by the command itself) and a replay under another digest is refused.
2. `src/canonical-person-owner-overlay.js` (new): the disposition of the snapshot-bound name review in canonical mode, table below.
3. Route (`src/admin/person-name-route.js`): `command.ownerPreview` and `command.ownerConfirm` on the existing `POST /api/admin/people/<id>/name-review` (Origin, action header, JSON, 8000 bytes, scope gate `scope_off`, canonical mode only), typed status table; the legacy snapshot name POST answers `409 name_review_snapshot_retired` in canonical mode and is unchanged in legacy mode.
4. S4 detail route carries `person.revision` so the card pins the exact version.
5. UI: `src/admin/person-owner-view.js` (pure markup), `src/admin/person-owner-client.js` (controller, no retry of a write), mounted by `public/admin.js` on the canonical, found, non-redirected card only. `public/admin.html` intro copy fixed.
6. `src/canonical-person-membership.js`: the read half of `splitPerson` extracted to `readSplitPlan` (behaviour-neutral, `splitPerson` calls it) and exported as read-only `previewSplit`; `legitimateTrust` exported. `decisionOf` accepts the optional `previewDigest`; `registerOwnerDecision` accepts `createEntry: true` (the owner-review entry of a Person with no legacy overlay is created in the same commit).

## Disposition of the snapshot-bound name review in canonical mode

Per entry of `owner_review_entry` kind `person` linked to the Person (its id or one of its member record ids), per field. Read only (`readOverlayDispositions`); nothing is migrated silently and nothing is deleted.

| Field | State | Disposition |
| --- | --- | --- |
| `localization` | equal to the canonical owner name | `canonical_equal` (snapshot copy retired) |
| `localization` | differs, or the canonical name is not an owner name | `owner_must_redecide` (the owner decides on the card; the snapshot value is not applied) |
| `localization` | absent | `none` |
| `aliases[]` | the canonical Person already lists the value | `canonical_present` |
| `aliases[]` | not listed | `owner_may_add_alias` |
| `nameReviews`, `localizationConflicts` | history | `history_retained` (read only) |
| `roleLinks` | owner `same` evidence | `evidence_kept` (merge evidence for S6b; not retired here) |
| `decisions` | owner commands | `command_authorization_kept` |

The preview shows the entries that concern the Person (the folded "Прежняя правка по снимку" block). Legacy mode keeps the old path untouched.

## Search-unit bound (decision 3, S2 "Risk to confirm before activation")

`prefer`, `add_alias` and `detach` rewrite search units. The preview composes the real unit statements with the writer's planner (`planPersonSearchMaintenance`, `previewSplit` index plan) and measures them with `measureStatements`. The bound is the S2 repository reference (950 statements, 1 000 000 bytes) less the writer reserve (60 statements, 100 000 bytes): **890 statements, 900 000 bytes**. Over it the preview refuses with the typed `person_owner_unit_bound` (409, measured numbers returned) before any write. While the staged index tables are absent the bound reports `inert`. `reject` and `reverse` are exempt (no name input changes). The bound of the S6b merge belongs to S6b. A single-Person unit never approaches the bound in the corpus (1 to 2 units, 9 to 18 statements in the tests); the 2,737-statement split case of the S2 note is a Person with thousands of credits and is covered by the typed refusal, not by a fixture of that size.

## Checks

| Test | Covers |
| --- | --- |
| `tests/person-owner-preview.mjs` (new) | input normalization and strictness, command id, the preview writes nothing (row stats, SELECT only, every table hash identical), the digest binds the exact input, stale and future revisions refuse and nothing is refreshed, `prefer` / `add_alias` end to end with search unit rewrite and replay, `reject` / `reverse` with the modeled claim equal to the real `person_key_claim`, `detach` with the exact minted id and modeled claims, the unit bound at the limit and one over (statements and bytes), refusals, legacy mode, overlay disposition |
| `tests/person-owner-preview-mutation.mjs` (new) | 20 one-rule mutants of the module, each killed by the matching sections |
| `tests/admin-person-owner-route.mjs` (new) | the real write route in a vm: transport, scope gate, strict input, typed statuses, digest binding, replay, stale, key row, detach, legacy snapshot POST retired in canonical mode and kept in legacy mode, no network, no object storage |
| `tests/admin-person-owner-page.mjs` (new) | the real view and controller over the real route: every editor state, explicit confirm step, digest of the shown preview, escaping, no editor on redirected / legacy / no-revision cards, wiring, the stale intro copy |
| Updated | `admin-person-page.mjs` (the one write block is the owner editor; everything else stays read-only), `admin-shell.mjs` (bundle list), `canonical-person-state.mjs` (importer allowlist), the importer allowlists of `canonical-person-o3-production.mjs`, `canonical-person-reader.mjs`, `film-search-index-writer.mjs`, `migration-0058-canonical-person.mjs`, `migration-0060-film-search-index.mjs`, `person-search-index-schema.mjs`; the worker bundle (`build.mjs`) |

### Mutation checks

| Mutant | Killed by |
| --- | --- |
| the preview writes (a revision bump) | section 2 |
| the digest binds nothing of the input; the confirmation does not compare the digest; the digest shape check is removed | section 3 |
| a stale revision is accepted | section 4 |
| a name replay is never recognised; a replay under another digest is accepted; the provenance does not name the command; an effective name is written again | section 5 |
| a native key row can be rejected; a reverse needs no active rejection; the modeled claim ignores native holders | sections 6, 7 |
| the detach bound is never measured; the unit bound (statements, bytes) never refuses | sections 7, 8 |
| the name batch does not fence the holder | section 11 |
| the legacy mode is not refused; detach may leave nothing; unknown input fields are accepted; the id ignores the revision | sections 9, 1, 4 |

## Rendered QA (Chromium, 1280 and 390 px)

The real stylesheets, client, view and controller over the real route and writers on scratch SQLite, served by a throwaway harness outside the repository. Screenshots are not committed (repository rule, [Visual QA](../process/agent-workflow.md)). Per viewport: idle card, preview (prefer, reject, detach), confirm and applied (the card re-read with the new name and the result still shown), stale revision (the Person moved behind the card; typed refusal and "Перечитать карточку"), replay (the same command confirmed from a second client; "Эта команда уже была записана раньше"), scope off (typed refusal). No horizontal overflow at either width, no uncaught page error (the only console messages are the browser's note of the expected 409 answers), the buttons and the name field are at least 44 px high, focus moves to the preview, result or refusal panel (stacked at full width at 390 px), refusal panels are announced with `role="alert"`.

## Deviations and open points

1. Explicit deviation from ADR 0270 (ADR not edited): the `add_alias` mirror row has type `name` where the ADR says `owner`. It is the existing `stateShadowStatements` mapping for a legacy `name` alias; the source is `owner` and both rank the same in `originalName`.
2. Name commands (`prefer`, `add_alias`) carry no write receipt: they use the existing fenced owner state writer (`recordPersonState`), whose atomic batch fences the carrier record revision. Replay is recognised by the owner command id in the stored provenance. The holder Person is fenced INSIDE the batch too (review F1): `recordPersonState` takes an optional `holder` and asserts the holder revision equals the one the owner saw and that the carrier record still belongs to that holder, so a split, merge, detach or rename between the check and the write is a typed `person_owner_decision_stale` with no write; a concurrent second confirm of the same command is a recognised `replayed`. Regression: section 11 of `person-owner-preview.mjs` (split, a membership move with a holder bump, a holder-only bump, a carrier rename, a concurrent confirm), killed by the mutant that removes the holder from the batch. Key and detach commands are receipted by the existing owner command adapter.
3. A decision for a Person with no legacy overlay entry is stored by creating the owner-review entry under `source_key = person.id` in the same commit (`createEntry`); the stored decision carries the optional `previewDigest` field. The decision shape is otherwise the ADR 0242 shape.
4. The carrier record is the deterministic first native member record (sorted), else the first record.
5. The UI detaches one record per command (the command and the writer accept several; `SPLIT_GROUP_CAP` stays 6).
6. The raw `command.ownerDecision` variant of the existing route (register without a preview) is unchanged. It remains behind the same scope gate and is the path of the settlement pass; the editor does not use it.
7. Claim recomputation for the key and detach previews is a model of `holderSql`; the tests compare the modeled claim to the real `person_key_claim` after each write. No write route is enabled by this change: every write is behind the Person Enrichment scope gate, the owner-review authority, the writer route marker and the receipts' own guards, and the search index maintenance stays dark while the staged tables are absent.
8. No screenshots in the repository.
