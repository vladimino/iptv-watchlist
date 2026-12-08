-- STAGED, UNNUMBERED, NOT APPLIED (AIR-757, card S6 of ADR 0236 decision 8). The schema carrier of the Canonical Person primary portrait source
-- rows: one row per (record_id, source), exactly as decision 8 prescribes. It reserves NO number and writes NO schema_contract row: under the
-- global D1 schema delivery gate (from migration 0068) a numbered migration enters the active chain only through the cross-stream schema delivery
-- Controller, after the predecessor is verified live and the exact apply is owner-approved. The predecessor at preparation is the applied 0069;
-- when the Controller admits this file it takes the next free number, an exact predecessor guard and the version raise at that moment. A deploy
-- does not apply it and nothing in the Worker writes the table until that numbered apply has happened; the Person lane's portrait writer fails
-- closed while the table is absent, the canonical reader reports the portrait absent, and merge/split skip the denormalized copy - the proven
-- inert state before the apply. Offline proof: tests/person-portrait.mjs applies this file explicitly on top of the numbered chain.
--
-- What it adds, additive only (no existing table, row, CHECK or trigger changes):
--  1. `person_portrait_source`: the per-record portrait evidence. `record_id` is the contributing source record (the row follows its record
--     through merge and split and is never copied to another record); `person_id` is the denormalized copy of the record's CURRENT membership,
--     kept equal by the membership triggers below and updated in the same fenced batch as a membership change (decision 1), exactly like
--     `person_record_alias`. `source` is `tmdb` (TMDB person profile_path, first) or `wikidata` (Wikidata P18 resolved through Wikimedia
--     Commons, the fallback). `status` is the source's own settled answer: `present` (a usable reference with license/attribution captured),
--     `absent` (the source explicitly has no image for this record) or `unusable` (the source has a candidate image whose license/attribution
--     could not be validated; it is stored as evidence and is NEVER displayed). A transient failure writes no row at all, so a previously usable
--     row survives every retry error (decision 8). `reference` is a source REFERENCE (the TMDB image URL built from profile_path like a Film
--     poster, or the Commons file URL), never a copy of the image. `source_file` is the provider's own file identifier (the TMDB path, the
--     Commons file title). `license`, `license_url` and `attribution` are captured at acquisition: for Commons from the machine-readable
--     `imageinfo`/`extmetadata` of the Commons API (the `LicenseShortName` field, with `Attribution`/`Artist`), for TMDB the provider terms
--     attribution. `provenance_json` carries the identity proof of the response that produced the row ({key, responseDigest} like the name
--     evidence, plus the Commons file and license fields for the wikidata source). `request_id` is stamped by the portrait writer so a receipt
--     readback can prove what that request wrote. Timestamps are length-checked instants only (the 0021 pattern limit applies to this file too).
--  2. The index `person_portrait_source_by_person` on (person_id, source): the reader's membership join stays on person_record, the index serves
--     diagnostics and any person_id-keyed read without a scan.
--  3. Five triggers in the 0058 evidence pattern: marker insert/update/delete refuse writes while the Film/Person marker is not d1/open;
--     membership insert/update refuse a person_id that is not the record's current membership; an immutable trigger pins (record_id, source).
--     There is no delete path in code; the marker-delete trigger refuses every DELETE while closed and the table has no other delete trigger
--     because no writer deletes a portrait row (an absent/unusable answer replaces the row's status in place).
-- Identifiers only; every pattern is far below the 50-byte D1 limit (tests/migration-pattern-limit.mjs scans this file).

CREATE TABLE person_portrait_source (
 record_id TEXT NOT NULL REFERENCES person_record(record_id),
 person_id TEXT NOT NULL REFERENCES person(id),
 source TEXT NOT NULL CHECK (source IN ('tmdb', 'wikidata')),
 status TEXT NOT NULL CHECK (status IN ('present', 'absent', 'unusable')),
 reference TEXT CHECK (reference IS NULL OR length(reference) BETWEEN 1 AND 500),
 source_file TEXT CHECK (source_file IS NULL OR length(source_file) BETWEEN 1 AND 300),
 license TEXT CHECK (license IS NULL OR length(license) BETWEEN 1 AND 120),
 license_url TEXT CHECK (license_url IS NULL OR length(license_url) BETWEEN 1 AND 300),
 attribution TEXT CHECK (attribution IS NULL OR length(attribution) BETWEEN 1 AND 500),
 source_version TEXT CHECK (source_version IS NULL OR length(source_version) <= 200),
 provenance_json TEXT CHECK (provenance_json IS NULL OR json_valid(provenance_json)),
 request_id TEXT CHECK (request_id IS NULL OR length(request_id) BETWEEN 1 AND 200),
 observed_at TEXT NOT NULL CHECK (length(observed_at) = 24),
 updated_at TEXT NOT NULL CHECK (length(updated_at) = 24),
 PRIMARY KEY (record_id, source),
 CHECK ((status = 'present') = (reference IS NOT NULL)),
 CHECK (status <> 'absent' OR (license IS NULL AND license_url IS NULL AND attribution IS NULL))
) STRICT;
CREATE INDEX person_portrait_source_by_person ON person_portrait_source (person_id, source);

CREATE TRIGGER person_portrait_source_marker_insert BEFORE INSERT ON person_portrait_source FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_portrait_source_marker_update BEFORE UPDATE ON person_portrait_source FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_portrait_source_marker_delete BEFORE DELETE ON person_portrait_source FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_portrait_source_membership_insert BEFORE INSERT ON person_portrait_source FOR EACH ROW
WHEN NEW.person_id IS NOT (SELECT person_id FROM person_record WHERE record_id = NEW.record_id)
BEGIN SELECT RAISE(ABORT, 'person_record_membership'); END;
CREATE TRIGGER person_portrait_source_membership_update BEFORE UPDATE ON person_portrait_source FOR EACH ROW
WHEN NEW.person_id IS NOT (SELECT person_id FROM person_record WHERE record_id = NEW.record_id)
BEGIN SELECT RAISE(ABORT, 'person_record_membership'); END;
CREATE TRIGGER person_portrait_source_immutable BEFORE UPDATE ON person_portrait_source FOR EACH ROW
WHEN NEW.record_id IS NOT OLD.record_id OR NEW.source IS NOT OLD.source
BEGIN SELECT RAISE(ABORT, 'person_portrait_source_immutable'); END;
