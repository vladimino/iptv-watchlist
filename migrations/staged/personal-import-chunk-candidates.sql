-- STAGED CARRIER of empty personal_import_chunk_candidates (ADR 0246 Stage C, AIR-913).
-- The owner assigned 0090 on 21 Dec 2026. The admission is migrations/0090_personal_import_chunk_candidates.sql.
-- This file stays the byte source of the DDL and writes no schema_contract row. A deploy does not apply it.
-- Applying it to production D1 is a separate owner L3 GO. Write-once archive-apply result for
-- `letterboxd/imports/<sha>/chunks/<n>.candidates.json`. G2 excluded that document: I5b has no table for it.
-- After Stage C is open the Worker route stores the result here and does not write the fenced document.
-- A C-open candidates write that finds the table absent fails closed and never falls back to the fenced document.

CREATE TABLE personal_import_chunk_candidates (
 archive_sha256 TEXT NOT NULL CHECK (length(archive_sha256)=64 AND archive_sha256 NOT GLOB '*[^0-9a-f]*'),
 chunk_no INTEGER NOT NULL CHECK (chunk_no BETWEEN 0 AND 10000),
 items_hash TEXT NOT NULL CHECK (length(items_hash)=64 AND items_hash NOT GLOB '*[^0-9a-f]*'),
 body_json TEXT NOT NULL CHECK (length(body_json) BETWEEN 1 AND 1500000),
 committed_at TEXT NOT NULL CHECK (length(committed_at) BETWEEN 20 AND 32),
 PRIMARY KEY (archive_sha256, chunk_no)
) STRICT;
