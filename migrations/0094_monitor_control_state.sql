-- Schema v94: the D1 control state of the Monitor, monitor_control and monitor_incident (AIR-1015; ADR 0272 Accepted, node N1).
-- Number 0094 assigned by the Product Owner on 23 Dec 2026. Assignment is not an apply GO. Not applied.
-- NEVER applied by a deploy. Applying it is a separate owner L3 GO (N2).
-- It follows a complete version 93 and refuses anything else before it changes an object: the first statement inserts a
-- schema_contract row with id 0, which the id check rejects, unless the contract is exactly version 93, the no-downgrade
-- trigger exists, the thirteen columns of 0093 exist and no object named monitor_control or monitor_incident exists.
-- The version becomes 94 and never goes back.
-- The statements between the guard and the version update are migrations/staged/monitor-control-state.sql with comment lines removed, byte for byte.
-- Compatible additive: two new STRICT tables and one seed row; no existing table, row, index or trigger is touched. No runtime
-- code reads or writes the tables yet. Identifiers only here (see 0021).

INSERT INTO schema_contract (id, version, note)
SELECT 0, 0, 'refused'
WHERE NOT (
 (SELECT COUNT(*) FROM schema_contract) = 1
 AND EXISTS (SELECT 1 FROM schema_contract WHERE id = 1 AND version = 93)
 AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'schema_contract_no_downgrade')
 AND (SELECT COUNT(*) FROM pragma_table_info('personal_rated_candidate') WHERE name IN ('unified_proof_json', 'scheme', 'source_retry_at', 'evidence_due', 'pending_evidence_json', 'retry_of', 'retried_at', 'reasons_json')) = 8
 AND (SELECT COUNT(*) FROM pragma_table_info('personal_diary_identity') WHERE name IN ('intent_tmdb', 'evidence_due', 'pending_evidence_json', 'admission_envelope_json', 'lid_proof_digest')) = 5
 AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('monitor_control', 'monitor_incident'))
);

CREATE TABLE monitor_control (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 contract_version INTEGER NOT NULL CHECK (contract_version >= 1),
 imported_at TEXT CHECK (imported_at GLOB '????-??-??T??:??:??.???Z'),
 import_source TEXT CHECK (length(import_source) BETWEEN 1 AND 200),
 lease_token TEXT CHECK (length(lease_token) BETWEEN 1 AND 80),
 lease_expires_at TEXT CHECK (lease_expires_at GLOB '????-??-??T??:??:??.???Z'),
 status_overall TEXT CHECK (status_overall IN ('healthy', 'waiting', 'delayed', 'degraded')),
 status_streams TEXT CHECK (CASE WHEN status_streams IS NULL THEN 1 WHEN length(status_streams) > 16000 OR NOT json_valid(status_streams) THEN 0 ELSE json_type(status_streams) = 'array' AND json_array_length(status_streams) <= 16 END),
 prediction_progress_at TEXT CHECK (prediction_progress_at GLOB '????-??-??T??:??:??.???Z'),
 prediction_progress_basis TEXT CHECK (prediction_progress_basis = 'evidence'),
 prediction_unknown_since TEXT CHECK (prediction_unknown_since GLOB '????-??-??T??:??:??.???Z'),
 discovery_unknown_since TEXT CHECK (discovery_unknown_since GLOB '????-??-??T??:??:??.???Z'),
 producer_clock TEXT CHECK (CASE WHEN producer_clock IS NULL THEN 1 WHEN length(producer_clock) > 2000 OR NOT json_valid(producer_clock) THEN 0 ELSE json_type(producer_clock) = 'object' END),
 ratings_superseded INTEGER NOT NULL CHECK (ratings_superseded IN (0, 1)),
 hold_until TEXT CHECK (hold_until GLOB '????-??-??T??:??:??.???Z'),
 delivery_failure_at TEXT CHECK (delivery_failure_at GLOB '????-??-??T??:??:??.???Z'),
 delivery_failure_reason TEXT CHECK (length(delivery_failure_reason) BETWEEN 1 AND 60),
 last_test_at TEXT CHECK (last_test_at GLOB '????-??-??T??:??:??.???Z'),
 cancelled_undelivered INTEGER NOT NULL CHECK (cancelled_undelivered >= 0),
 queue_sequence INTEGER NOT NULL CHECK (queue_sequence >= 0),
 heartbeat_at TEXT CHECK (heartbeat_at GLOB '????-??-??T??:??:??.???Z'),
 CHECK (imported_at IS NULL OR import_source IS NOT NULL),
 CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL)),
 CHECK ((status_overall IS NULL) = (status_streams IS NULL)),
 CHECK ((delivery_failure_at IS NULL) = (delivery_failure_reason IS NULL))
) STRICT;

CREATE TABLE monitor_incident (
 issue_key TEXT NOT NULL PRIMARY KEY CHECK (length(issue_key) BETWEEN 1 AND 80 AND issue_key NOT GLOB '*[^a-z0-9_]*'),
 phase TEXT NOT NULL CHECK (phase IN ('open', 'recovering')),
 stream TEXT NOT NULL CHECK (length(stream) BETWEEN 1 AND 40),
 severity TEXT CHECK (severity = 'degraded'),
 critical INTEGER CHECK (critical IN (0, 1)),
 first_seen_at TEXT CHECK (first_seen_at GLOB '????-??-??T??:??:??.???Z'),
 seen INTEGER CHECK (seen >= 1),
 send_count INTEGER CHECK (send_count >= 0),
 last_sent_at TEXT CHECK (last_sent_at GLOB '????-??-??T??:??:??.???Z'),
 send_day TEXT CHECK (send_day GLOB '????-??-??'),
 sends_today INTEGER CHECK (sends_today >= 0),
 metrics TEXT CHECK (CASE WHEN metrics IS NULL THEN 1 WHEN length(metrics) > 2000 OR NOT json_valid(metrics) THEN 0 ELSE json_type(metrics) = 'object' END),
 metrics_at TEXT CHECK (metrics_at GLOB '????-??-??T??:??:??.???Z'),
 msg_id TEXT UNIQUE CHECK (length(msg_id) BETWEEN 1 AND 200),
 msg_kind TEXT CHECK (msg_kind IN ('alert', 'reminder', 'escalation', 'recovery')),
 msg_queue_seq INTEGER UNIQUE CHECK (msg_queue_seq >= 1),
 msg_queued_at TEXT CHECK (msg_queued_at GLOB '????-??-??T??:??:??.???Z'),
 msg_critical INTEGER CHECK (msg_critical IN (0, 1)),
 msg_text TEXT CHECK (length(msg_text) BETWEEN 1 AND 2000),
 msg_first_seen_at TEXT CHECK (msg_first_seen_at GLOB '????-??-??T??:??:??.???Z'),
 msg_observed_at TEXT CHECK (msg_observed_at GLOB '????-??-??T??:??:??.???Z'),
 msg_metrics TEXT CHECK (CASE WHEN msg_metrics IS NULL THEN 1 WHEN length(msg_metrics) > 2000 OR NOT json_valid(msg_metrics) THEN 0 ELSE json_type(msg_metrics) = 'object' END),
 msg_metrics_at TEXT CHECK (msg_metrics_at GLOB '????-??-??T??:??:??.???Z'),
 msg_ended_at TEXT CHECK (msg_ended_at GLOB '????-??-??T??:??:??.???Z'),
 msg_recovery_reason TEXT CHECK (length(msg_recovery_reason) BETWEEN 1 AND 40),
 msg_recovery_progress_at TEXT CHECK (msg_recovery_progress_at GLOB '????-??-??T??:??:??.???Z'),
 CHECK (phase <> 'open' OR (severity IS NOT NULL AND critical IS NOT NULL AND first_seen_at IS NOT NULL AND seen IS NOT NULL AND send_count IS NOT NULL AND send_day IS NOT NULL AND sends_today IS NOT NULL AND msg_kind IS NOT 'recovery')),
 CHECK (phase <> 'recovering' OR (msg_kind IS 'recovery' AND coalesce(severity, critical, first_seen_at, seen, send_count, last_sent_at, send_day, sends_today, metrics, metrics_at) IS NULL)),
 CHECK ((metrics IS NULL) = (metrics_at IS NULL)),
 CHECK ((msg_id IS NULL) = (msg_kind IS NULL) AND (msg_id IS NULL) = (msg_queue_seq IS NULL) AND (msg_id IS NULL) = (msg_queued_at IS NULL) AND (msg_id IS NULL) = (msg_critical IS NULL)),
 CHECK (msg_id IS NOT NULL OR coalesce(msg_text, msg_first_seen_at, msg_observed_at, msg_metrics, msg_metrics_at, msg_ended_at, msg_recovery_reason, msg_recovery_progress_at) IS NULL),
 CHECK (msg_metrics_at IS NULL OR msg_metrics IS NOT NULL),
 CHECK (msg_kind IS 'recovery' OR coalesce(msg_ended_at, msg_recovery_reason, msg_recovery_progress_at) IS NULL),
 CHECK (msg_kind IS NOT 'recovery' OR msg_observed_at IS NULL)
) STRICT, WITHOUT ROWID;

INSERT INTO monitor_control (id, contract_version, ratings_superseded, cancelled_undelivered, queue_sequence) VALUES (1, 1, 0, 0, 0);

UPDATE schema_contract
SET version = 94,
    note = 'Schema v94: monitor_control and monitor_incident, the D1 control state of the Monitor. Follows a complete version 93.'
WHERE id = 1 AND version = 93;
