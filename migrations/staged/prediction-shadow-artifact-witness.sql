-- AIR-925 (P8 consumer): the durable, keyed witness of the offline snapshot artifact, bound to one shadow pass.
-- STAGED, unnumbered. It is not part of the migration chain, is applied by no deploy and has no number; it needs an owner-assigned number,
-- a verified live predecessor chain and its own scoped apply gate. Additive: one new table, no existing row, trigger or index changes.
--
-- One row per Film of the pass: the digest of the Film's source holders as the baseline imported them (`applied_seq` = 0, `evolved_json` NULL),
-- and after a journal advance the exact evolved holders and the sequence they were acknowledged at. The rows an advance writes travel in the SAME
-- batch as the acknowledgement they belong to, so the witness and the acknowledged watermark can never disagree. The consumer verifies a
-- caller-supplied artifact against these rows, never against a caller-supplied index alone.
CREATE TABLE film_prediction_shadow_artifact (
 pass_id TEXT NOT NULL CHECK (length(pass_id) BETWEEN 1 AND 200),
 film_id TEXT NOT NULL CHECK (length(film_id) BETWEEN 1 AND 200),
 holder_digest TEXT NOT NULL CHECK (length(holder_digest) = 64 AND holder_digest NOT GLOB '*[^0-9a-f]*'),
 evolved_json TEXT CHECK (evolved_json IS NULL OR (json_valid(evolved_json) AND length(evolved_json) <= 900000)),
 applied_seq INTEGER NOT NULL CHECK (applied_seq >= 0),
 PRIMARY KEY (pass_id, film_id)
) STRICT, WITHOUT ROWID;
