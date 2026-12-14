# AIR-899 S5b-R R2 fifth attempt: STOP before export

- Card: [AIR-899](https://trello.com/c/dBmAI1Jw). GO: [comment](https://trello.com/c/dBmAI1Jw#comment-6b1f343b082e1f7c6f355d7c). Stop record: [comment](https://trello.com/c/dBmAI1Jw#comment-6b1f3526f3514f946081987e).
- Date: 14 Dec 2026, 00:15 UTC (01:15 Europe/Madrid). One shadow was created and dropped. No production export, no `runShadowLifecycle`, no retry.

## What ran

Preflight on `main` `317f0d1132f14c06a9a2dfa3615cd472b9264121` matched the GO: production `iptv` / `3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb`, `schema_contract.version` 74, shadow name `iptv-s5b-r2-shadow` free, migration prefix `0001`–`0074` digest `5cc8c87ea24c53815b756310ce86b477f2f4200c60bacb88f2d5eb01c22abf40`.

The operator then created one fresh shadow and tried to apply the chain by passing migration text through `prepare().bind()`. `renderSql` treats `?` as a placeholder. Files `0016`, `0019`, `0039` and `0058` contain a literal `?`, so the apply threw `Missing SQL parameter` before any export. Production `rows_written` stayed 0. The shadow was deleted (HTTP 200, describe 404) and the name was free again.

The GO allowed one shadow and forbade a blind retry, so no second shadow was created.
