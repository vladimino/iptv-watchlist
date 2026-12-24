# Import a Letterboxd archive

One press on `/admin/letterboxd` ([the page](../reference/api/admin.md#the-import-page), [import job](../reference/integrations/letterboxd-export.md#import-job)). An import changes ratings, viewing history and the catalog and **cannot be undone**.

## Before

- The import is closed unless `LETTERBOXD_ARCHIVE_IMPORT` is `on` ([feature flags](../reference/feature-flags.md)). Switching it on in production, and the first production import, each need the owner's approval. This page grants neither.

## Steps

1. Letterboxd → Settings → Data → Export your data. Keep the file name as downloaded.
2. Open `/admin/letterboxd`, «Выбрать ZIP», «Импортировать».
3. The page may be closed. A pause continues by itself.
4. «Успешно импортировано»: read the counts and open the list of films that were not recognised.

## When it does not start or finish

| The page says | Do |
| --- | --- |
| «Этот архив старее уже загруженного, скачай свежий» | Download a new export |
| «Архив повреждён или в нём нет оценок» | Download the export again; do not repack it |
| «Нужен файл с исходным именем от Letterboxd» | Use the file with its original name |
| «Импорт прервался и не закончился» | Send the same archive again; what was written is not written twice |
