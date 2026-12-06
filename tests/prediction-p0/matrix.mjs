// AIR-810: the test matrix of ADR 0245 section 15, one entry per row of that table, in the ADR's own order.
//
// n:         the 1-based row of the section 15 table (the harness test parses the ADR and fails when a row is added, removed or reordered)
// starts:    the first words of the ADR row, so a reader sees which row this is and the test can prove the order
// cases:     ids of buildCases() (a trailing `*` takes every id with that prefix). Every case must be named by at least one row
// nodes:     the delivery nodes of decision 16 that make the row real
// existing:  test files of main that already encode the CURRENT contract for the row (they must exist; they are not changed by P0)
// existingFact: what the existing-facts test of P0 pins against main today ('' when nothing exists yet)
// delivery:  `target` = the accepted behavior is not delivered, so its cases report not_delivered until its node supplies an adapter capability;
//            `amended` = main has a different behavior that an accepted clause amends (the existing fact is recorded, the target is not delivered);
//            `existing` = main already satisfies the row and the cases guard against regression
const R=(n,starts,delivery,nodes,cases,existing=[],existingFact='')=>({n,starts,delivery,nodes,cases,existing,existingFact});

export const MATRIX=[
 R(1,'Outbreak-type and inverse alias','target',['P2','P4'],['identity:outbreak_inverse_alias'],['prediction-work-key.mjs','letterboxd-sync-bundle-open-authority.mjs'],'the dormant (not called by the runner) decidePredictionWorkKey states: tmdb_6950 and 21io resolve to the sole holder in both directions'),
 R(2,'Dual equivalent holders','target',['P4'],['identity:three_holders_equivalent','identity:different_hash_equal_outcome','comparator:equal_bodies_two_holders'],['prediction-work-key.mjs'],'the dormant decidePredictionWorkKey defers two holders (multi_holder); the reachable runner path is covered by its own tests'),
 R(3,'Dual conflicting holders, comparable','target',['P4'],['comparator:dominating_holder'],[],'the dormant decidePredictionWorkKey defers two holders (multi_holder); the reachable runner path is covered by its own tests'),
 R(4,'Dual conflicting holders, incomparable','target',['P4'],['comparator:incomparable_classes_disagree','comparator:legacy_disagree','comparator:fraction_against_count','comparator:non_transitive_disagreeing_maxima']),
 R(5,'Stale-only candidates','target',['P4'],['comparator:stale_only']),
 R(6,'Comparator: compatible vs stale','target',['P4'],['comparator:compatible_over_stale'],['prediction-compatibility.mjs']),
 R(7,'Comparator: two compatible classes','target',['P4'],['comparator:incomparable_classes_agree','comparator:incomparable_classes_disagree']),
 R(8,'Comparator: N > 2','target',['P4'],['comparator:chain_n3','comparator:non_transitive_incomparability','comparator:non_transitive_disagreeing_maxima','comparator:permutation_invariance']),
 R(9,'Comparator: equivalent outcome','target',['P4'],['comparator:equivalent_outcome_differing_text']),
 R(10,'Comparator: equal or incomplete evidence','target',['P4'],['comparator:declared_tie_break','comparator:model_knowledge_counts_as_none','comparator:non_evidence_never_decides','comparator:legacy_agree','comparator:legacy_disagree'],['prediction-confidence.mjs'],'assessPredictionConfidence is pure, recomputed from the evidence map, and counts declared sources as declared_source_not_verified'),
 R(11,'Comparator: provenance binding','target',['P4'],['comparator:provenance_binding','comparator:sole_candidate']),
 R(12,'Comparator: sparse vs rich','target',['P4'],['comparator:sparse_does_not_beat_rich','comparator:zero_denominator','comparator:fraction_against_count'],['prediction-confidence.mjs'],'the assessor reports applicable and supported dimensions: sparse 1 of 13, rich 10 of 11, all-not_applicable 0'),
 R(13,'Fingerprint identity','target',['P2','P6'],['ledger:*','identity:multiple_generation_occurrences','identity:legacy_missing_provenance'],['prediction-recovery-intent.mjs','prediction-commit-fence.mjs']),
 R(14,'Selection predicate and memo','target',['P5'],['selection:predicate_no_false_negative','selection:eligibility:conflict_pointer_is_missing_work','selection:eligibility:missing_fingerprint_refresh','selection:eligibility:invalidated_fingerprint_refresh','selection:eligibility:hash_mismatch_refresh','selection:eligibility:profile_change_compatible_verdict','selection:eligibility:fully_clean','selection:compose:recovery_denial_of_fresh_version','selection:target:memo_invalidation_*']),
 R(15,'Composition counterexample','amended',['P5'],['selection:compose:composition_counterexample'],['prediction-recovery-slots.mjs'],'queueBatchIds caps migration at ceil(slots*0.5) and may leave slots empty'),
 R(16,'Unproven or conflicting identity of a holder','target',['P4'],['identity:unresolved_holder','identity:conflicting_identity_holder','identity:tv_key','identity:retired_without_survivor','comparator:unproven_never_wins','comparator:all_unproven'],['prediction-identity-observation.mjs'],'observePredictionIdentity returns typed refusals instead of adopting'),
 R(17,'No rating, no show, no prediction','target',['P5'],['selection:eligibility:no_rating_no_show_no_prediction']),
 R(18,'Watched state','target',['P5'],['selection:watched:*','selection:compose:u1_ranking','selection:outage']),
 R(19,'Hot order against code','existing',['P5'],['selection:hot_order'],['prediction-hot-parity.mjs','prediction-queue-hotenteredat.mjs'],'buildPredictionQueue orders the Hot lane exactly as the oracle comparator (expiry for rank 0 only)'),
 R(20,'Rated-only, retained, Diary-only','target',['P5'],['selection:eligibility:rated_only_admitted','selection:eligibility:retained_admitted','selection:eligibility:diary_only_admitted']),
 R(21,'Documentary, concert, lid-only exclusion','existing',['P5'],['selection:eligibility:documentary_excluded','selection:eligibility:concert_excluded','selection:eligibility:lid_only_temporarily_excluded','selection:eligibility:lid_only_gate_open','selection:eligibility:model_input_unavailable'],['prediction-lid-only-exclusion.mjs'],'documentary and concert Films are removed by policyExcludedEnrichmentFilm and the lid-only cohort without a trusted TMDB claim is excluded today (temporary, ADR 0217)'),
 R(22,'Stale by profile, contract, prompt','existing',['P5'],['selection:eligibility:profile_change_stale_verdict','selection:eligibility:profile_change_compatible_verdict'],['prediction-compatibility.mjs'],'predictionCurrent compares profile version and hash, fingerprint hash, schema and prompt version; the selective ADR 0035 verdict decides compatibility'),
 R(23,'EPG update','target',['P3'],['input:edit:epg_publication','input:no_epg_dependency'],['prediction-epg-independence.mjs']),
 R(24,'Canonical metadata update with no EPG publication','target',['P3'],['input:edit:canonical_update_without_epg','input:edit:material_*','input:edit:owner_tier_synopsis']),
 R(25,'Display-only metadata edit','target',['P3'],['input:edit:localized_title','input:edit:poster','input:edit:source_url','input:edit:search_alias','input:edit:owner_tier_poster']),
 R(26,'Legacy version without basis (B1)','target',['P3','P10'],['input:baseline:*','input:baseline_drives_selection','selection:eligibility:b1_*']),
 R(27,'Redirect, merge, retirement of a Film','target',['P2','P11'],['identity:retired_with_survivor','selection:eligibility:retired_redirect','concurrency:stale_owner_after_merge','concurrency:redirect_pointer_follows_survivor']),
 R(28,'Cutover','target',['P11','P18'],['cutover:*'],['prediction-change-capture.mjs','prediction-migration-control.mjs']),
 R(29,'P2, Q1, F1, R2, M2','amended',['P5'],['selection:compose:*'],['prediction-recovery-slots.mjs','prediction-queue-budget.mjs'],'queueLaneIds returns the hot lane only when it is non-empty; ready work behind backed-off Hot work is not taken (amended by P2 and Q1)'),
 R(30,'Selection progress and exhaustion','target',['P5'],['selection:rejected_prefix','selection:new_hot_after_run','selection:no_artificial_stop','selection:production_catalog','selection:target:dry_run_zero_writes','selection:target:filled_without_tail_scan_and_unclassified_reporting','selection:target:no_missed_or_duplicated_ready_work_over_calls','meta:query_plans'],['prediction-queue-budget.mjs'],'the queue document is read and written whole; BATCH_SCAN_LIMIT bounds the scan of a stored document'),
 R(31,'Backoff and exhaustion','existing',['P5'],['selection:compose:blocked_hot_backoff_cold_ready','selection:eligibility:retry_exhausted','selection:eligibility:retry_nine_not_exhausted','selection:eligibility:in_backoff','selection:eligibility:staged'],['prediction-retry-exhausted.mjs'],'retryBudgetExhausted is attempts >= 10; the blocked-Hot case differs from the target (amended)'),
 R(32,'Held, moved and staged proof','target',['P6'],['held:stage_drain_digest_fenced_drop','held:use_held_submit','held:idempotent_replay','held:crash_after_batch_before_run_save','held:mixed_held_stage','held:manifest_transfer'],['prediction-aux-d1.mjs','prediction-batch-submit.mjs','prediction-held-drain-reads.mjs']),
 R(33,'Recovery and late submit','target',['P6'],['late:*'],['prediction-batch-submit.mjs','lease-recovery.mjs']),
 R(34,'Concurrency and fencing','target',['P2','P6'],['concurrency:two_runners','concurrency:epoch_change','concurrency:per_film_isolation','concurrency:concurrent_stage_merge'],['prediction-batch-submit.mjs','prediction-queue-cas.mjs']),
 R(35,'Bounded memory and statements','target',['P5','P6'],['held:held_drain_no_collection_decode','held:held_drain_scale'],['prediction-held-drain-reads.mjs'],'a drain reads the stored queue document once, whatever the number of held rows (recorded baseline; the old runner is not claimed repaired)'),
 R(36,'Retirement','target',['P12','P13'],['meta:retirement_inventory'],[],'the reader and writer inventory of decision 12 has non-zero hits today (baseline recorded)'),
 R(37,'Historical evidence','existing',['P4','P8'],['meta:historical_evidence'],[],'every AIR-712 evidence file is readable'),
];
