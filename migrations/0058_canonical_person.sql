-- Schema v58: the inert Canonical Person schema (ADR 0236, Accepted; decisions 1 to 4 and 11.1; AIR-752, card S1), revised before it was ever
-- applied by ADR 0242 (Accepted 2026-12-05; AIR-777, card S1b): a native Person key is the identity of its source record, a bridge row only proposes a
-- link, claims are a derived shadow from the first writer batch, and the only enforcement switch is `canonical_person_authority.mode`.
-- INERT. A deploy does not apply this file. Applying it is card O1 (AIR-760), a separate owner GO. It writes no Person, no record, no
-- evidence, no credit, no claim, no redirect and no merge. The only rows it writes are the authority marker (legacy, generation 0), its fence
-- row and the schema_contract version. It changes no existing table, column, index, trigger or row: the legacy
-- `person`, `person_external_id`, `person_alias` and `film_person_credit` stay the authority and keep their exact shape.
-- Legacy duplicates cannot make it inapplicable: it creates no unique index over a legacy table and copies no legacy row. The only
-- unique claim table, `person_key_claim`, is empty; it takes a claim only from the evidence (native first), and the one refusal that depends on the
-- authority is a second owner of a claimed key, enforced only while the marker says `canonical` (ADR 0242).
-- Shadow tables are writable only while the Film/Person marker is `d1`/`open` (as 0019 and 0020), so at `r2`, `prepared` and `held`
-- nothing reaches them. The Person revision fence is the existing `canonical_revision` (kind `person`); the receipts are the existing
-- `canonical_write_receipt` (target kind `person`).
-- A minted canonical Person row stores its own id as `person.role_id` (the legacy UNIQUE column stays; it stops being authority, decision 1).
-- It follows a complete version 57 and refuses anything else before it creates an object. The version becomes 58 and never goes down.
-- If another change takes 58 first, this file is renumbered at merge. Every GLOB pattern is far below the 50-byte D1 limit (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 57)
 AND (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN (
  'film', 'person', 'person_external_id', 'person_alias', 'film_person_credit', 'film_person_authority', 'film_person_cas',
  'canonical_revision', 'canonical_write_receipt'
 )) = 9
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN (
  'canonical_person_authority', 'canonical_person_cas', 'person_record', 'person_record_external_id', 'person_record_alias',
  'film_person_credit_record', 'person_key_claim', 'person_redirect', 'person_merge', 'person_merge_member',
  'person_record_by_person', 'person_record_external_id_by_key', 'person_record_alias_by_person', 'film_person_credit_record_by_person',
  'film_person_credit_record_by_film', 'film_person_credit_record_by_record', 'person_redirect_by_target', 'person_merge_by_survivor',
  'person_merge_member_by_record'
 ))
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND (name LIKE 'canonical_person_%' OR name LIKE 'person_record_%' OR name LIKE 'person_key_claim_%' OR name LIKE 'person_redirect_%' OR name LIKE 'person_merge_%' OR name LIKE 'film_person_credit_record_%'))
);

-- The authority of the new representation. `legacy`: the legacy role/source rows are authoritative and the new tables are a derived
-- shadow (decision 11). `canonical`: set only by the atomic transition O3, which flips this one mode and creates no claim (ADR 0242). Every
-- change of mode raises the generation by exactly one; the row is never deleted.
CREATE TABLE canonical_person_authority (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 mode TEXT NOT NULL CHECK (mode IN ('legacy', 'canonical')),
 generation INTEGER NOT NULL CHECK (generation >= 0),
 updated_at TEXT CHECK (updated_at IS NULL OR length(updated_at) BETWEEN 20 AND 32)
) STRICT;

-- The batch fence of the Person writers, as film_person_cas: an assertion is an upsert of ok = 1 or 0 and a 0 fails the CHECK.
CREATE TABLE canonical_person_cas (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 ok INTEGER NOT NULL CHECK (ok >= 1)
) STRICT;

CREATE TRIGGER canonical_person_authority_transition
BEFORE UPDATE ON canonical_person_authority
FOR EACH ROW
WHEN NEW.id IS NOT OLD.id
 OR (NEW.mode IS NOT OLD.mode AND NEW.generation IS NOT OLD.generation + 1)
 OR (NEW.mode IS OLD.mode AND NEW.generation IS NOT OLD.generation)
BEGIN
 SELECT RAISE(ABORT, 'canonical_person_authority_transition');
END;

CREATE TRIGGER canonical_person_authority_no_delete
BEFORE DELETE ON canonical_person_authority
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'canonical_person_authority_delete');
END;

CREATE TRIGGER canonical_person_cas_no_delete
BEFORE DELETE ON canonical_person_cas
FOR EACH ROW
BEGIN
 SELECT RAISE(ABORT, 'canonical_person_cas_delete');
END;

-- A source record is a permanent identity fact. record_id is the legacy Person id (the legacy `person` row) and never changes or
-- disappears; person_id is the record's CURRENT membership, changed only by a merge or a split. Before O3 the two are equal.
CREATE TABLE person_record (
 record_id TEXT PRIMARY KEY REFERENCES person(id) CHECK (record_id GLOB 'person:?*' AND length(record_id) <= 300),
 person_id TEXT NOT NULL REFERENCES person(id) CHECK (person_id GLOB 'person:?*' AND length(person_id) <= 300),
 source TEXT NOT NULL CHECK (source IN ('letterboxd', 'tmdb', 'role')),
 created_at TEXT NOT NULL CHECK (length(created_at) BETWEEN 20 AND 32),
 updated_at TEXT NOT NULL CHECK (length(updated_at) BETWEEN 20 AND 32)
) STRICT;
CREATE INDEX person_record_by_person ON person_record (person_id, record_id);

-- Typed external identity evidence, one row per contributing record. Evidence is not ownership: there is no uniqueness over
-- (scheme, value) here, so the TMDB actor record and the TMDB director record of one human both keep tmdb_person = 190.
-- A row is NATIVE exactly when (scheme, value) is the key its own record_id carries (person:tmdb_actor/<id> and person:tmdb_director/<id> give
-- tmdb_person = <id>; person:actor/<slug> and person:director/<slug> give letterboxd_person = <slug>; person:role/<text> gives none). Native
-- status is derived from record_id alone, never from `obtained` or a caller flag. A native row is always trusted and never conflicting
-- (person_record_external_id_native_fixed_*). `conflicting = 1` on any other row means: this ONE assertion was rejected (ADR 0242 decision 2).
CREATE TABLE person_record_external_id (
 record_id TEXT NOT NULL REFERENCES person_record(record_id),
 person_id TEXT NOT NULL REFERENCES person(id),
 scheme TEXT NOT NULL CHECK (scheme IN ('tmdb_person', 'imdb_nm', 'wikidata', 'letterboxd_person')),
 value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 200),
 trusted INTEGER NOT NULL CHECK (trusted IN (0, 1)),
 conflicting INTEGER NOT NULL CHECK (conflicting IN (0, 1)),
 source TEXT NOT NULL CHECK (length(source) BETWEEN 1 AND 64),
 obtained TEXT NOT NULL CHECK (obtained IN ('credit', 'external_ids', 'bridge', 'owner', 'legacy')),
 observed_at TEXT NOT NULL CHECK (length(observed_at) BETWEEN 20 AND 32),
 provenance_json TEXT,
 PRIMARY KEY (record_id, scheme, value)
) STRICT;
CREATE INDEX person_record_external_id_by_key ON person_record_external_id (scheme, value, person_id);

-- Name evidence per record (decision 6). A name variant stays an alias of the record that contributed it.
CREATE TABLE person_record_alias (
 record_id TEXT NOT NULL REFERENCES person_record(record_id),
 person_id TEXT NOT NULL REFERENCES person(id),
 kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
 value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 300),
 source TEXT NOT NULL CHECK (length(source) BETWEEN 1 AND 64),
 language TEXT CHECK (language IS NULL OR (length(language) = 2 AND language NOT GLOB '*[^a-z]*')),
 type TEXT NOT NULL CHECK (length(type) BETWEEN 1 AND 64),
 observed_at TEXT NOT NULL CHECK (length(observed_at) BETWEEN 20 AND 32),
 provenance_json TEXT,
 PRIMARY KEY (record_id, kind, value, source)
) STRICT;
CREATE INDEX person_record_alias_by_person ON person_record_alias (person_id, kind);

-- Lossless credits (decision 4). The stored identity is (film, record, role, source, source_ordinal): two credits of one record in one
-- Film and role (two characters) are two rows and the original ordinals are never rewritten. The effective credit is the distinct
-- (film_id, person_id, role) over the member records and is a projection, not stored. There is no cap on stored credits.
CREATE TABLE film_person_credit_record (
 film_id TEXT NOT NULL REFERENCES film(id),
 record_id TEXT NOT NULL REFERENCES person_record(record_id),
 person_id TEXT NOT NULL REFERENCES person(id),
 role TEXT NOT NULL CHECK (role IN ('director', 'actor')),
 source TEXT NOT NULL CHECK (length(source) BETWEEN 1 AND 64),
 source_ordinal INTEGER NOT NULL CHECK (source_ordinal >= 0),
 character TEXT CHECK (character IS NULL OR length(character) <= 500),
 source_value TEXT CHECK (source_value IS NULL OR length(source_value) <= 500),
 observed_at TEXT NOT NULL CHECK (length(observed_at) BETWEEN 20 AND 32),
 PRIMARY KEY (film_id, record_id, role, source, source_ordinal)
) STRICT;
CREATE INDEX film_person_credit_record_by_person ON film_person_credit_record (person_id, role, film_id);
CREATE INDEX film_person_credit_record_by_film ON film_person_credit_record (film_id, role, source_ordinal, record_id);
CREATE INDEX film_person_credit_record_by_record ON film_person_credit_record (record_id, film_id);

-- The one unique authoritative mapping (scheme, value) -> Person (ADR 0242). A pure function of the evidence, NATIVE FIRST: a native key maps to the
-- Person that holds the native RECORDS (derived from the record ids in person_record, never from an optional evidence row), whatever any other row of that key says; a bridge-only key (no native record carries it) maps to the
-- one Person that holds its trusted, non-conflicting rows. A rejected row never takes part. Written as a derived shadow from the first writer batch;
-- EMPTY at apply. Atomic recomputation is delete and re-insert in the same batch.
CREATE TABLE person_key_claim (
 scheme TEXT NOT NULL CHECK (scheme IN ('tmdb_person', 'imdb_nm', 'wikidata', 'letterboxd_person')),
 value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 200),
 person_id TEXT NOT NULL REFERENCES person(id),
 revision INTEGER NOT NULL CHECK (revision >= 1),
 PRIMARY KEY (scheme, value)
) STRICT;

-- A retired Person id stays resolvable (like film_redirect). from_id is never reused as a different Person.
CREATE TABLE person_redirect (
 from_id TEXT PRIMARY KEY CHECK (from_id GLOB 'person:?*' AND length(from_id) <= 300),
 to_person_id TEXT NOT NULL REFERENCES person(id),
 at TEXT NOT NULL CHECK (length(at) BETWEEN 20 AND 32),
 CHECK (from_id <> to_person_id)
) STRICT;
CREATE INDEX person_redirect_by_target ON person_redirect (to_person_id, from_id);

-- The append-only merge and split ledger: a membership change, never a data change. reverted_by is written once.
CREATE TABLE person_merge (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 merge_id TEXT NOT NULL UNIQUE CHECK (length(merge_id) BETWEEN 1 AND 200),
 parent_merge_id TEXT REFERENCES person_merge(merge_id),
 kind TEXT NOT NULL CHECK (kind IN ('merge', 'split')),
 survivor_person_id TEXT NOT NULL REFERENCES person(id),
 basis TEXT NOT NULL CHECK (basis IN ('same_key', 'external_bridge', 'co_credit', 'owner', 'split', 'reconciliation')),
 evidence_digest TEXT NOT NULL CHECK (length(evidence_digest) = 64 AND evidence_digest NOT GLOB '*[^0-9a-f]*'),
 at TEXT NOT NULL CHECK (length(at) BETWEEN 20 AND 32),
 reverted_by TEXT REFERENCES person_merge(merge_id),
 CHECK ((kind = 'split') = (basis = 'split')),
 CHECK (reverted_by IS NULL OR reverted_by <> merge_id)
) STRICT;
CREATE INDEX person_merge_by_survivor ON person_merge (survivor_person_id, seq);

CREATE TABLE person_merge_member (
 merge_id TEXT NOT NULL REFERENCES person_merge(merge_id),
 record_id TEXT NOT NULL REFERENCES person_record(record_id),
 from_person_id TEXT NOT NULL REFERENCES person(id),
 to_person_id TEXT NOT NULL REFERENCES person(id),
 PRIMARY KEY (merge_id, record_id)
) STRICT;
CREATE INDEX person_merge_member_by_record ON person_merge_member (record_id, merge_id);

-- Shadow writes only while the Film/Person marker is d1/open. At r2, prepared and held no statement reaches these tables.
CREATE TRIGGER person_record_marker_insert BEFORE INSERT ON person_record FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_record_marker_update BEFORE UPDATE ON person_record FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_record_immutable BEFORE UPDATE ON person_record FOR EACH ROW
WHEN NEW.record_id IS NOT OLD.record_id OR NEW.source IS NOT OLD.source OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'person_record_immutable'); END;
CREATE TRIGGER person_record_no_delete BEFORE DELETE ON person_record FOR EACH ROW
BEGIN SELECT RAISE(ABORT, 'person_record_no_delete'); END;

-- The person_id of an evidence or credit row is a denormalized copy of its record's current membership.
CREATE TRIGGER person_record_external_id_marker_insert BEFORE INSERT ON person_record_external_id FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_record_external_id_marker_update BEFORE UPDATE ON person_record_external_id FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_record_external_id_marker_delete BEFORE DELETE ON person_record_external_id FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_record_external_id_membership_insert BEFORE INSERT ON person_record_external_id FOR EACH ROW
WHEN NEW.person_id IS NOT (SELECT person_id FROM person_record WHERE record_id = NEW.record_id)
BEGIN SELECT RAISE(ABORT, 'person_record_membership'); END;
CREATE TRIGGER person_record_external_id_membership_update BEFORE UPDATE ON person_record_external_id FOR EACH ROW
WHEN NEW.person_id IS NOT (SELECT person_id FROM person_record WHERE record_id = NEW.record_id)
BEGIN SELECT RAISE(ABORT, 'person_record_membership'); END;
CREATE TRIGGER person_record_external_id_immutable BEFORE UPDATE ON person_record_external_id FOR EACH ROW
WHEN NEW.record_id IS NOT OLD.record_id OR NEW.scheme IS NOT OLD.scheme OR NEW.value IS NOT OLD.value
BEGIN SELECT RAISE(ABORT, 'person_record_external_id_immutable'); END;
-- A native row is fixed (ADR 0242 decision 1): it is never untrusted and never rejected, so a bridge can never unseat a source's own person id.
CREATE TRIGGER person_record_external_id_native_fixed_insert BEFORE INSERT ON person_record_external_id FOR EACH ROW
WHEN (NEW.trusted = 0 OR NEW.conflicting = 1)
 AND ((NEW.scheme = 'tmdb_person' AND ((NEW.record_id GLOB 'person:tmdb_actor/*' AND NEW.value = substr(NEW.record_id, 19)) OR (NEW.record_id GLOB 'person:tmdb_director/*' AND NEW.value = substr(NEW.record_id, 22))))
  OR (NEW.scheme = 'letterboxd_person' AND ((NEW.record_id GLOB 'person:actor/*' AND NEW.value = substr(NEW.record_id, 14)) OR (NEW.record_id GLOB 'person:director/*' AND NEW.value = substr(NEW.record_id, 17)))))
BEGIN SELECT RAISE(ABORT, 'person_native_key_fixed'); END;
CREATE TRIGGER person_record_external_id_native_fixed_update BEFORE UPDATE ON person_record_external_id FOR EACH ROW
WHEN (NEW.trusted = 0 OR NEW.conflicting = 1)
 AND ((NEW.scheme = 'tmdb_person' AND ((NEW.record_id GLOB 'person:tmdb_actor/*' AND NEW.value = substr(NEW.record_id, 19)) OR (NEW.record_id GLOB 'person:tmdb_director/*' AND NEW.value = substr(NEW.record_id, 22))))
  OR (NEW.scheme = 'letterboxd_person' AND ((NEW.record_id GLOB 'person:actor/*' AND NEW.value = substr(NEW.record_id, 14)) OR (NEW.record_id GLOB 'person:director/*' AND NEW.value = substr(NEW.record_id, 17)))))
BEGIN SELECT RAISE(ABORT, 'person_native_key_fixed'); END;
-- Once the authority is `canonical` (ADR 0242, native first): a trusted row of a key that another Person already claims is refused only when it is a
-- genuine second OWNER. A native row of a second Person for a key whose claim holder holds a native record of it is a duplicate native owner (refused; a
-- same_key merge comes first). A bridge row naming a key a native holder claims is evidence, not ownership, and is admitted. A native row arriving after a
-- bridge-only claim is admitted (native first): the writer re-derives the mapping in the same batch. A bridge row naming a bridge-only key claimed by
-- another Person is the second-owner case and is refused. Before O3 (mode legacy) nothing is refused here, but the claim is still derived.
CREATE TRIGGER person_record_external_id_claimed_insert BEFORE INSERT ON person_record_external_id FOR EACH ROW
WHEN NEW.trusted = 1 AND NEW.conflicting = 0
 AND EXISTS (SELECT 1 FROM canonical_person_authority WHERE id = 1 AND mode = 'canonical')
 AND EXISTS (SELECT 1 FROM person_key_claim c WHERE c.scheme = NEW.scheme AND c.value = NEW.value AND c.person_id <> NEW.person_id
  AND CASE WHEN ((NEW.scheme = 'tmdb_person' AND ((NEW.record_id GLOB 'person:tmdb_actor/*' AND NEW.value = substr(NEW.record_id, 19)) OR (NEW.record_id GLOB 'person:tmdb_director/*' AND NEW.value = substr(NEW.record_id, 22))))
    OR (NEW.scheme = 'letterboxd_person' AND ((NEW.record_id GLOB 'person:actor/*' AND NEW.value = substr(NEW.record_id, 14)) OR (NEW.record_id GLOB 'person:director/*' AND NEW.value = substr(NEW.record_id, 17))))) THEN EXISTS (SELECT 1 FROM person_record r WHERE r.person_id = c.person_id AND r.record_id IN (CASE c.scheme WHEN 'tmdb_person' THEN 'person:tmdb_actor/' || c.value WHEN 'letterboxd_person' THEN 'person:actor/' || c.value END, CASE c.scheme WHEN 'tmdb_person' THEN 'person:tmdb_director/' || c.value WHEN 'letterboxd_person' THEN 'person:director/' || c.value END)) ELSE NOT EXISTS (SELECT 1 FROM person_record r WHERE r.person_id = c.person_id AND r.record_id IN (CASE c.scheme WHEN 'tmdb_person' THEN 'person:tmdb_actor/' || c.value WHEN 'letterboxd_person' THEN 'person:actor/' || c.value END, CASE c.scheme WHEN 'tmdb_person' THEN 'person:tmdb_director/' || c.value WHEN 'letterboxd_person' THEN 'person:director/' || c.value END)) END)
BEGIN SELECT RAISE(ABORT, 'person_key_claim_conflict'); END;
CREATE TRIGGER person_record_external_id_claimed_update BEFORE UPDATE ON person_record_external_id FOR EACH ROW
WHEN NEW.trusted = 1 AND NEW.conflicting = 0
 AND EXISTS (SELECT 1 FROM canonical_person_authority WHERE id = 1 AND mode = 'canonical')
 AND EXISTS (SELECT 1 FROM person_key_claim c WHERE c.scheme = NEW.scheme AND c.value = NEW.value AND c.person_id <> NEW.person_id
  AND CASE WHEN ((NEW.scheme = 'tmdb_person' AND ((NEW.record_id GLOB 'person:tmdb_actor/*' AND NEW.value = substr(NEW.record_id, 19)) OR (NEW.record_id GLOB 'person:tmdb_director/*' AND NEW.value = substr(NEW.record_id, 22))))
    OR (NEW.scheme = 'letterboxd_person' AND ((NEW.record_id GLOB 'person:actor/*' AND NEW.value = substr(NEW.record_id, 14)) OR (NEW.record_id GLOB 'person:director/*' AND NEW.value = substr(NEW.record_id, 17))))) THEN EXISTS (SELECT 1 FROM person_record r WHERE r.person_id = c.person_id AND r.record_id IN (CASE c.scheme WHEN 'tmdb_person' THEN 'person:tmdb_actor/' || c.value WHEN 'letterboxd_person' THEN 'person:actor/' || c.value END, CASE c.scheme WHEN 'tmdb_person' THEN 'person:tmdb_director/' || c.value WHEN 'letterboxd_person' THEN 'person:director/' || c.value END)) ELSE NOT EXISTS (SELECT 1 FROM person_record r WHERE r.person_id = c.person_id AND r.record_id IN (CASE c.scheme WHEN 'tmdb_person' THEN 'person:tmdb_actor/' || c.value WHEN 'letterboxd_person' THEN 'person:actor/' || c.value END, CASE c.scheme WHEN 'tmdb_person' THEN 'person:tmdb_director/' || c.value WHEN 'letterboxd_person' THEN 'person:director/' || c.value END)) END)
BEGIN SELECT RAISE(ABORT, 'person_key_claim_conflict'); END;
-- A second native record of a claimed native key may not be admitted as another Person once the authority is `canonical` (the Person that holds the key keeps it).
CREATE TRIGGER person_record_native_claimed_insert BEFORE INSERT ON person_record FOR EACH ROW
WHEN EXISTS (SELECT 1 FROM canonical_person_authority WHERE id = 1 AND mode = 'canonical')
 AND EXISTS (SELECT 1 FROM person_key_claim c WHERE c.person_id <> NEW.person_id
  AND ((c.scheme = 'tmdb_person' AND ((NEW.record_id GLOB 'person:tmdb_actor/*' AND c.value = substr(NEW.record_id, 19)) OR (NEW.record_id GLOB 'person:tmdb_director/*' AND c.value = substr(NEW.record_id, 22))))
   OR (c.scheme = 'letterboxd_person' AND ((NEW.record_id GLOB 'person:actor/*' AND c.value = substr(NEW.record_id, 14)) OR (NEW.record_id GLOB 'person:director/*' AND c.value = substr(NEW.record_id, 17)))))
  AND EXISTS (SELECT 1 FROM person_record r WHERE r.person_id = c.person_id AND r.record_id IN (CASE c.scheme WHEN 'tmdb_person' THEN 'person:tmdb_actor/' || c.value WHEN 'letterboxd_person' THEN 'person:actor/' || c.value END, CASE c.scheme WHEN 'tmdb_person' THEN 'person:tmdb_director/' || c.value WHEN 'letterboxd_person' THEN 'person:director/' || c.value END)))
BEGIN SELECT RAISE(ABORT, 'person_key_claim_conflict'); END;

CREATE TRIGGER person_record_alias_marker_insert BEFORE INSERT ON person_record_alias FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_record_alias_marker_update BEFORE UPDATE ON person_record_alias FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_record_alias_marker_delete BEFORE DELETE ON person_record_alias FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_record_alias_membership_insert BEFORE INSERT ON person_record_alias FOR EACH ROW
WHEN NEW.person_id IS NOT (SELECT person_id FROM person_record WHERE record_id = NEW.record_id)
BEGIN SELECT RAISE(ABORT, 'person_record_membership'); END;
CREATE TRIGGER person_record_alias_membership_update BEFORE UPDATE ON person_record_alias FOR EACH ROW
WHEN NEW.person_id IS NOT (SELECT person_id FROM person_record WHERE record_id = NEW.record_id)
BEGIN SELECT RAISE(ABORT, 'person_record_membership'); END;
CREATE TRIGGER person_record_alias_immutable BEFORE UPDATE ON person_record_alias FOR EACH ROW
WHEN NEW.record_id IS NOT OLD.record_id OR NEW.kind IS NOT OLD.kind OR NEW.value IS NOT OLD.value OR NEW.source IS NOT OLD.source
BEGIN SELECT RAISE(ABORT, 'person_record_alias_immutable'); END;

CREATE TRIGGER film_person_credit_record_marker_insert BEFORE INSERT ON film_person_credit_record FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER film_person_credit_record_marker_update BEFORE UPDATE ON film_person_credit_record FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER film_person_credit_record_marker_delete BEFORE DELETE ON film_person_credit_record FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER film_person_credit_record_membership_insert BEFORE INSERT ON film_person_credit_record FOR EACH ROW
WHEN NEW.person_id IS NOT (SELECT person_id FROM person_record WHERE record_id = NEW.record_id)
BEGIN SELECT RAISE(ABORT, 'person_record_membership'); END;
CREATE TRIGGER film_person_credit_record_membership_update BEFORE UPDATE ON film_person_credit_record FOR EACH ROW
WHEN NEW.person_id IS NOT (SELECT person_id FROM person_record WHERE record_id = NEW.record_id)
BEGIN SELECT RAISE(ABORT, 'person_record_membership'); END;
CREATE TRIGGER film_person_credit_record_immutable BEFORE UPDATE ON film_person_credit_record FOR EACH ROW
WHEN NEW.film_id IS NOT OLD.film_id OR NEW.record_id IS NOT OLD.record_id OR NEW.role IS NOT OLD.role OR NEW.source IS NOT OLD.source OR NEW.source_ordinal IS NOT OLD.source_ordinal
BEGIN SELECT RAISE(ABORT, 'film_person_credit_record_immutable'); END;

-- The claim is written only when it is the pure function of the evidence (native first). There is no claims switch: it is a derived shadow.
CREATE TRIGGER person_key_claim_marker_insert BEFORE INSERT ON person_key_claim FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_key_claim_marker_update BEFORE UPDATE ON person_key_claim FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_key_claim_marker_delete BEFORE DELETE ON person_key_claim FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_key_claim_evidence BEFORE INSERT ON person_key_claim FOR EACH ROW
WHEN
 -- a native key (a record whose own id carries it exists): the Person must be the one holder of those records
 CASE WHEN EXISTS (SELECT 1 FROM person_record r WHERE r.record_id IN (CASE NEW.scheme WHEN 'tmdb_person' THEN 'person:tmdb_actor/' || NEW.value WHEN 'letterboxd_person' THEN 'person:actor/' || NEW.value END, CASE NEW.scheme WHEN 'tmdb_person' THEN 'person:tmdb_director/' || NEW.value WHEN 'letterboxd_person' THEN 'person:director/' || NEW.value END))
  THEN (SELECT COUNT(DISTINCT r.person_id) FROM person_record r WHERE r.record_id IN (CASE NEW.scheme WHEN 'tmdb_person' THEN 'person:tmdb_actor/' || NEW.value WHEN 'letterboxd_person' THEN 'person:actor/' || NEW.value END, CASE NEW.scheme WHEN 'tmdb_person' THEN 'person:tmdb_director/' || NEW.value WHEN 'letterboxd_person' THEN 'person:director/' || NEW.value END)) <> 1
   OR NOT EXISTS (SELECT 1 FROM person_record r WHERE r.person_id = NEW.person_id AND r.record_id IN (CASE NEW.scheme WHEN 'tmdb_person' THEN 'person:tmdb_actor/' || NEW.value WHEN 'letterboxd_person' THEN 'person:actor/' || NEW.value END, CASE NEW.scheme WHEN 'tmdb_person' THEN 'person:tmdb_director/' || NEW.value WHEN 'letterboxd_person' THEN 'person:director/' || NEW.value END))
 -- a bridge-only key: the Person holds a trusted non-conflicting row and no other Person does
  ELSE NOT EXISTS (SELECT 1 FROM person_record_external_id WHERE scheme = NEW.scheme AND value = NEW.value AND person_id = NEW.person_id AND trusted = 1 AND conflicting = 0)
   OR EXISTS (SELECT 1 FROM person_record_external_id WHERE scheme = NEW.scheme AND value = NEW.value AND trusted = 1 AND conflicting = 0 AND person_id <> NEW.person_id)
 END
BEGIN SELECT RAISE(ABORT, 'person_key_claim_evidence'); END;
CREATE TRIGGER person_key_claim_immutable BEFORE UPDATE ON person_key_claim FOR EACH ROW
WHEN NEW.scheme IS NOT OLD.scheme OR NEW.value IS NOT OLD.value OR NEW.person_id IS NOT OLD.person_id
BEGIN SELECT RAISE(ABORT, 'person_key_claim_immutable'); END;

CREATE TRIGGER person_redirect_marker_insert BEFORE INSERT ON person_redirect FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_redirect_marker_update BEFORE UPDATE ON person_redirect FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_redirect_immutable BEFORE UPDATE ON person_redirect FOR EACH ROW
WHEN NEW.from_id IS NOT OLD.from_id
BEGIN SELECT RAISE(ABORT, 'person_redirect_immutable'); END;

-- The ledger is append-only: no delete, and the only update is the one-way write of reverted_by.
CREATE TRIGGER person_merge_marker_insert BEFORE INSERT ON person_merge FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_merge_marker_update BEFORE UPDATE ON person_merge FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_merge_append_only BEFORE UPDATE ON person_merge FOR EACH ROW
WHEN NEW.seq IS NOT OLD.seq OR NEW.merge_id IS NOT OLD.merge_id OR NEW.parent_merge_id IS NOT OLD.parent_merge_id OR NEW.kind IS NOT OLD.kind
 OR NEW.survivor_person_id IS NOT OLD.survivor_person_id OR NEW.basis IS NOT OLD.basis OR NEW.evidence_digest IS NOT OLD.evidence_digest
 OR NEW.at IS NOT OLD.at OR OLD.reverted_by IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'person_merge_immutable'); END;
CREATE TRIGGER person_merge_no_delete BEFORE DELETE ON person_merge FOR EACH ROW
BEGIN SELECT RAISE(ABORT, 'person_merge_no_delete'); END;

CREATE TRIGGER person_merge_member_marker_insert BEFORE INSERT ON person_merge_member FOR EACH ROW
WHEN NOT EXISTS (SELECT 1 FROM film_person_authority WHERE id = 1 AND mode = 'd1' AND cutover = 'open')
BEGIN SELECT RAISE(ABORT, 'canonical_person_marker'); END;
CREATE TRIGGER person_merge_member_no_update BEFORE UPDATE ON person_merge_member FOR EACH ROW
BEGIN SELECT RAISE(ABORT, 'person_merge_member_immutable'); END;
CREATE TRIGGER person_merge_member_no_delete BEFORE DELETE ON person_merge_member FOR EACH ROW
BEGIN SELECT RAISE(ABORT, 'person_merge_member_no_delete'); END;

INSERT INTO canonical_person_authority (id, mode, generation, updated_at) VALUES (1, 'legacy', 0, NULL);
INSERT INTO canonical_person_cas (id, ok) VALUES (1, 1);

UPDATE schema_contract
SET version = 58,
    note = 'Schema v58: inert Canonical Person schema (person_record, record evidence, lossless credits, claims, redirect, merge ledger, authority marker legacy). No Person row, no backfill. Follows a complete version 57.'
WHERE id = 1 AND version = 57;
