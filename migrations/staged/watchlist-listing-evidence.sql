-- STAGED, UNNUMBERED, INERT (AIR-844, ADR 0246 node I7; additive amendment of ADR 0186 decision 7.1). The Watchlist listing evidence
-- schema: the set-once evidence table keyed by raw source key, the capability marker (capture/sealed + captured_through) and the
-- migration-owned seal fence on watchlist_snapshot. This file is NOT part of the active chain: every reader of migrations/NNNN_*.sql
-- (the migration-window operator, migrationHead(), the fixtures that build the full chain, every apply path) reads only the top-level
-- directory and never this one. It reserves NO migration number (the schema-delivery gate of docs/process/agent-workflow.md: a number
-- is chosen only against the then-actual main and queue). The apply is owner-gated G1 of ADR 0246 (with the marker row of step 2 of
-- 7.1): only then is a number assigned, the predecessor guard written for the then-actual schema version, the schema_contract version
-- raised and the file moved into the chain. Until then src/watchlist-d1.js is compatible with the current schema (an absent capability
-- is the proven inert state: the legacy promotion batch, unchanged) and src/watchlist-listing-evidence.js is imported by nothing in the
-- Worker. Retention (ADR 0173) is not read, written or consumed here; no existing object is touched.
--
-- watchlist_listing_evidence: one set-once row per raw source key ('letterboxd:<lid>' written by capture/seed; 'tmdb:<n>' only for a
-- legacy fact keyed solely by TMDB id, written by the seed from its frozen inventory). Independent of Film existence or attribution:
-- an unresolved current member has evidence with no Film behind it. witness_kind is the FIRST recorded witness (conflict-targeted inserts,
-- ON CONFLICT(source_key) DO NOTHING), never a chronological minimum; witnessed_at is that witness's own observed time or NULL when the time is unknown (a
-- ledger-only id). UPDATE and DELETE abort and every writer in this repository inserts conflict-targeted, so a recorded witness is
-- never rewritten or removed; pruneSnapshots never touches this table. The primary key is the reader's indexed lookup.
--
-- watchlist_listing_capability: the singleton capability marker, created EMPTY (an absent row with the objects present is invalid and
-- every consumer fails closed; activation inserts the row in mode 'capture' with captured_through equal to the then-current pointer
-- version). mode 'capture' records new publications; mode 'sealed' is terminal and arms the fence below. generation changes only at
-- the seal (exactly +1); captured_through never decreases and is a contiguous coverage prefix of watchlist_current.version (the
-- prefix property is enforced by the promotion batch guard and the catch-up tooling; the trigger here only forbids regression).
--
-- watchlist_listing_seal_fence: the irreversible writer exclusion of ADR 0246 7.1. Once sealed, a promotion's INSERT into
-- watchlist_snapshot aborts unless its own batch has already advanced captured_through to the new version. An old-code publisher that
-- restarts and reads the current authority generation fresh is aborted by the database; a code rollback cannot remove a trigger
-- (roll-forward only). The new publisher writes the evidence statement and the captured_through advance before its snapshot insert,
-- in the same batch.

CREATE TABLE watchlist_listing_evidence (
 source_key TEXT PRIMARY KEY CHECK (
  length(source_key) BETWEEN 6 AND 111
  AND ((substr(source_key, 1, 11) = 'letterboxd:' AND length(source_key) > 11) OR substr(source_key, 1, 5) = 'tmdb:')
 ),
 witness_kind TEXT NOT NULL CHECK (witness_kind IN ('publication', 'retained_member', 'legacy_fact', 'ledger')),
 witnessed_at TEXT CHECK (witnessed_at IS NULL OR length(witnessed_at) BETWEEN 1 AND 200),
 source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 200)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER watchlist_listing_evidence_immutable
BEFORE UPDATE ON watchlist_listing_evidence
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'watchlist_listing_evidence_immutable');
END;

CREATE TRIGGER watchlist_listing_evidence_no_delete
BEFORE DELETE ON watchlist_listing_evidence
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'watchlist_listing_evidence_no_delete');
END;

CREATE TABLE watchlist_listing_capability (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 mode TEXT NOT NULL CHECK (mode IN ('capture', 'sealed')),
 generation INTEGER NOT NULL CHECK (generation >= 0),
 captured_through INTEGER NOT NULL CHECK (captured_through >= 0),
 updated_at TEXT NOT NULL CHECK (length(updated_at) BETWEEN 1 AND 64)
) STRICT;

CREATE TRIGGER watchlist_listing_capability_no_delete
BEFORE DELETE ON watchlist_listing_capability
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'watchlist_listing_capability_no_delete');
END;

-- The marker moves one way: capture -> sealed exactly once, at generation + 1; in every other update the generation is unchanged and
-- captured_through never goes back. Sealed is terminal for the mode; the captured_through advance of a sealed-mode promotion is the
-- one lawful sealed update.
CREATE TRIGGER watchlist_listing_capability_transition
BEFORE UPDATE ON watchlist_listing_capability
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'watchlist_listing_capability_regress')
 WHERE NEW.captured_through < OLD.captured_through
    OR (OLD.mode = 'sealed' AND NEW.mode <> 'sealed')
    OR (OLD.mode = 'capture' AND NEW.mode = 'sealed' AND NEW.generation <> OLD.generation + 1)
    OR (NEW.mode = OLD.mode AND NEW.generation <> OLD.generation);
END;

CREATE TRIGGER watchlist_listing_seal_fence
BEFORE INSERT ON watchlist_snapshot
FOR EACH ROW
WHEN EXISTS (
 SELECT 1 FROM watchlist_listing_capability
 WHERE id = 1 AND mode = 'sealed' AND captured_through <> NEW.version
)
BEGIN
 SELECT RAISE(ABORT, 'watchlist_listing_sealed_uncovered');
END;
