# Collections import

Operates the [import](../reference/api/collections.md#import) of [ADR 0321](../adr/0321-collections-are-derived-from-provenance-and-exclusions.md). This page authorizes nothing: the first bulk import of real content waits for the Collections Events and needs the owner's separate approval (ADR 0321, phase 4). An import admits Films into the catalogue, and admission is not undone by deleting the collection.

## Prepare

1. Read the collection (`collection_get`) and note its size.
2. One source per import. Keep the same `sourceKey` for later editions.
3. Give each item a stable `itemKey` and a trusted identity (`filmId`, `tmdbId` of a movie, or a known external id). Add `year` as a guard against a wrong id. A wrong id with a matching year adds the wrong Film.
4. Choose a new `importKey` and keep the exact items: the same key accepts only the same content.

## Run

1. `admin_preview {action:"collection_import", collectionId}`, then `admin_execute` `confirm` with `collectionImportKey`, `collectionSource` and `collectionItems`, then `run`. `run` takes only `action`, `step` and the `confirmation` object `confirm` returned, unchanged: not the items again. A refused confirmation writes nothing and its `reason` names the wrong fields ([rules](../reference/api/admin-actions.md#mcp-admin_preview-and-admin_execute)).
2. Repeat `run` while `import.state` is `open`. One `run` takes [as many steps as fit](../reference/api/collections.md#run-of-several-steps) and answers `counts`, `remaining` and `next`.
3. A confirmation expires after one hour. Confirm again with the same key and items to continue.
4. Do not leave an import open: the hourly sweep closes one that is idle for 24 hours with items still pending, and a closed import is not resumed. Import what is left under a new `importKey`.

## Read the result

`collection_import_get` gives counts, newly admitted Films and size before and after. Page `outcome: "unresolved"`, `"refused"` and `"pending"` items.

| Seen | Meaning and next step |
| --- | --- |
| `pending` with `source_unavailable`, `wait`, `deferred` | temporary; run again later |
| `stoppedBy: call_budget` | run again with the same confirmation |
| `stoppedBy: temporary_failures` | the source or a dependency is failing; run again later |
| `stoppedBy: letterboxd_admission_closed` | admission is closed; do not open it for an import; run again when it is open |
| `unresolved: year_mismatch` or `identity_mismatch` | check the id at the source; import the corrected item under a new key |
| `refused` | final within this import |
| an item that stays `pending` | close the import (`collection_import_close`) and report it |

## Undo

Remove a wrong member by local or global exclusion. Admitted Films stay; removing a Film from the catalogue is its own owner action. A code rollback leaves collections, imports and admitted Films in place.
