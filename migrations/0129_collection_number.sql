-- Schema v129: a short persistent number of every collection, for its page address (AIR-1262).
-- The owner assigned number 0129 on 2 Jan 2027. Assignment is not an apply GO. Not applied. NEVER applied by a deploy.
-- Applying it is a separate owner operation approval (docs/runbooks/collection-number-0129-apply.md).
-- Adds collection.number (1, 2, 3, ... in creation order) and the counter collection_number_sequence, kept by triggers: a number is
-- given in the same statement as the insert, never changes and is never given again after a delete. The canonical identity stays
-- collection.id; no foreign key, Event or preset names the number. No existing value changes except the new column and schema_contract.
-- It follows a complete version 128 and refuses anything else before anything changes: the first statement inserts a schema_contract row
-- with id 0, which the id check rejects.

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 128)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'collection')
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'collection_number_sequence')
);

ALTER TABLE collection ADD COLUMN number INTEGER CHECK (number IS NULL OR number >= 1);
CREATE UNIQUE INDEX collection_by_number ON collection (number);

-- The last number given. It only grows, so a deleted collection's number stays retired.
CREATE TABLE collection_number_sequence (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 last INTEGER NOT NULL CHECK (last >= 0)
) STRICT;

-- The one-off fill: the existing collections in creation order.
UPDATE collection SET number = (SELECT COUNT(*) FROM collection AS earlier
 WHERE earlier.created_at < collection.created_at OR (earlier.created_at = collection.created_at AND earlier.id <= collection.id));
INSERT INTO collection_number_sequence (id, last) SELECT 1, COUNT(*) FROM collection;

CREATE TRIGGER collection_number_assign AFTER INSERT ON collection
BEGIN
 UPDATE collection_number_sequence SET last = last + 1 WHERE id = 1;
 UPDATE collection SET number = (SELECT last FROM collection_number_sequence WHERE id = 1) WHERE id = NEW.id;
END;

CREATE TRIGGER collection_number_fixed BEFORE UPDATE OF number ON collection
WHEN OLD.number IS NOT NULL AND NEW.number IS NOT OLD.number
BEGIN
 SELECT RAISE(ABORT, 'collection_number_fixed');
END;

CREATE TRIGGER collection_number_sequence_forward BEFORE UPDATE OF last ON collection_number_sequence
WHEN NEW.last < OLD.last
BEGIN
 SELECT RAISE(ABORT, 'collection_number_sequence_forward');
END;

UPDATE schema_contract
SET version = 129,
    note = 'Schema v129: collection.number, the short persistent number of a collection page. Follows a complete version 128.'
WHERE id = 1 AND version = 128;
