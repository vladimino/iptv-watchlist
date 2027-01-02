// AIR-625: migration 0054 retires the three unused 0001 identity tables, on scratch sqlite databases built from the real migrations. Offline; synthetic ids only.
//  - the chain 53 -> 54 on a database whose three tables are empty (the production shape), and the three tables are gone while 0001 stays untouched;
//  - the refusals, each leaving the database byte-identical: wrong predecessor, a second apply, a row in any of the three tables, a view, a trigger or a foreign key of another table that references one of them;
//  - the new identity evidence ledger, representative existing data and every other schema object are unchanged (a dump comparison, not just the presence of the ledger).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {migrated} from './prediction-d1-flow-lib.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const M54=fs.readFileSync('migrations/0054_retire_legacy_identity_assertion_tables.sql','utf8');
const GONE=['identity_assertion','identity_rule_version','identity_application'];
const run=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});
const exec=(file,text)=>{const r=run(file,text);if(r.status!==0)throw new Error(r.stderr);};
const seed=(file,text)=>{const r=sqliteSync(['-bail',file],{input:text,encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);const o=String(r.stdout).trim();return o?JSON.parse(o):[];};
const version=file=>Number(rows(file,'SELECT version FROM schema_contract WHERE id=1')[0].version);
const dump=file=>{const r=sqliteSync([file,'.dump'],{encoding:'utf8',maxBuffer:1<<30});if(r.status!==0)throw new Error(r.stderr);return String(r.stdout).split('\n');};
const tables=file=>rows(file,"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map(row=>row.name);
const T='2026-11-27T10:00:00.000Z';
const refused=(file,why)=>{const before=dump(file);assert.notEqual(run(file,M54).status,0,why);assert.deepEqual(dump(file),before,why+': nothing changed');};
// The parents are not needed: the foreign keys are switched off for the seed only (the rows are synthetic, the check is on the retirement, not on the 0001 parents).
const seedAssertion=file=>seed(file,`INSERT INTO identity_assertion (id,observation_key,programme_run_id,authority,created_at) VALUES ('as-1','a|1','run-a','owner','${T}')`);

// ---- 1. the chain and the result ----
// Everything outside the three tables: every schema object (type, name, table, SQL text) and every row of every other table (schema_contract excluded: its version row is the one intended change).
const NOT_LEGACY="tbl_name NOT IN ('identity_assertion','identity_rule_version','identity_application') AND name NOT LIKE 'sqlite_%'";
const rest=file=>{
 const objects=rows(file,`SELECT type,name,tbl_name,sql FROM sqlite_master WHERE ${NOT_LEGACY} ORDER BY type,name`);
 const data=rows(file,`SELECT name FROM sqlite_master WHERE type='table' AND ${NOT_LEGACY} AND name<>'schema_contract' ORDER BY name`).map(t=>[t.name,rows(file,'SELECT * FROM "'+t.name+'"')]);
 return {objects,data};
};
{
 const f=migrated(53);assert.equal(version(f),53);
 for(const name of GONE)assert.ok(tables(f).includes(name),name+' exists at 53');
 // representative existing, non-legacy data: a Film row and a ledger-adjacent row that must survive untouched
 seed(f,`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:zz-keep',1,'Keep','${T}')`);
 const before=tables(f).filter(name=>!GONE.includes(name));
 const kept=rest(f);
 assert.ok(JSON.stringify(kept.data).includes('film:zz-keep'),'the representative row is in the snapshot');assert.ok(kept.objects.length>100,'the snapshot is not trivially empty');
 exec(f,M54);assert.equal(version(f),54);
 assert.deepEqual(tables(f),before,'exactly the three tables are gone');
 assert.deepEqual(rest(f),kept,'every other schema object and row is identical (only the three tables and the schema_contract version row differ)');
 assert.deepEqual(rows(f,'SELECT id FROM film'),[{id:'film:zz-keep'}],'the representative Film survives');
 assert.ok(tables(f).includes('film_identity_evidence'),'the ledger is untouched');
 assert.notEqual(run(f,M54).status,0,'a second apply is refused');assert.equal(version(f),54);
 const LATER=['collection_number_sequence','film_stale_prediction_input','person_display_name','film_airing_rarity','film_airing_rarity_state','collection','collection_baseline','collection_baseline_member','collection_evaluation_cursor','collection_exclusion','collection_global_exclusion','collection_import','collection_import_item','collection_manual_addition','collection_recommendation','collection_source','film_prediction_research','prediction_spend','film_tmdb_collection','film_tmdb_collection_by_collection','film_tmdb_detail','film_tmdb_detail_pending','film_production_country','film_production_country_by_code','film_character','film_character_by_record','display_count_summary','owner_setting','owner_setting_history','film_catalog_removal_decision','film_catalog_removal_decision_by_film','person_footer_flags','person_footer_totals','background_pause','prediction_serving','person_name_check','person_duplicate_dismissal','prediction_migration_control','prediction_change_commit','prediction_change_journal','film_prediction_fingerprint','film_prediction_fingerprint_generation','film_prediction_generation_replay','film_prediction_generation_by_content','film_prediction_version','film_prediction_assessment','film_prediction_basis','film_prediction_basis_by_version','film_prediction_basis_by_generation','film_prediction_pointer','film_prediction_pointer_conflict','film_prediction_lineage','film_prediction_lineage_by_time','film_prediction_reconciliation','film_prediction_reconciliation_decision','film_prediction_retry','film_prediction_retry_by_attempts','film_prediction_retry_by_time','film_prediction_shadow_artifact','prediction_profile_chunk','prediction_profile_record','prediction_profile_record_active','event_authority','event_authority_assert','film_search_term','film_search_term_by_film','film_search_sort','film_search_sort_order','identity_evidence_commit_guard','identity_evidence_commit_witness','identity_evidence_fence_pin','event_publication','watchlist_discovery_wake','watchlist_discovery_ack','watchlist_discovery_watermark','catalog_enrichment_episode_note','catalog_enrichment_episode_report','canonical_person_authority','canonical_person_cas','person_record','person_record_external_id','person_record_alias','film_person_credit_record','person_key_claim','person_redirect','person_merge','person_merge_member','event_record','event_ref','event_source','event_legacy_key','event_assert','person_enrichment_state','event_import_pass','event_import_manifest','event_import_exception','event_import_disposition','catalog_enrichment_catchup','personal_stage','personal_guard','personal_fact','personal_floor','personal_rating_history','personal_source_observation','personal_lineage','personal_reassignment','personal_reassignment_item','personal_displaced','personal_viewing','personal_diary_cursor','personal_removal_control','personal_removal_lookup','personal_removal_ref','personal_diary_identity','personal_diary_backlog','personal_rated_archive','personal_rated_candidate','personal_import_intent','personal_import_chunk_item','personal_import_chunk_item_fact','personal_import_receipt','personal_documents_manifest','personal_documents_manifest_key','personal_sync_run','personal_executor','personal_orchestration','watchlist_listing_evidence','watchlist_listing_capability','event_stage','prediction_shadow_ack','person_portrait_source','event_write_admission','event_write_inflight','catalog_enrichment_episode','personal_import_chunk_candidates','person_search_term','person_search_sort','person_search_state','monitor_control','monitor_incident','film_anticipation','film_show_episode','notification','notification_reason','notification_setting','notification_pass','notification_feed','notification_unread','letterboxd_film_code','letterboxd_import_film','letterboxd_import_job','letterboxd_import_unrecognised','letterboxd_import_watermark','letterboxd_import_job_active','letterboxd_import_film_pending','channel_favourite','person_subscription','airing_history','film_release','catalog_enrichment_state_recheck','person_gender_source','airing_press','airing_press_intent','airing_context'];
 const DROPPED_LATER=['ratings_document','ratings_view','projector_window','projection_state','projection_fence','film_show','film_generation','film_epg_last_airing','prediction_current','prediction_history','prediction_queue','catalog_enrichment_member'];
 for(const name of DROPPED_LATER)assert.ok(before.includes(name)&&!tables(migrated()).includes(name),name+' exists at 54 and is retired later (0103, 0104, 0121, 0124, 0127)');
 assert.deepEqual(tables(migrated()).filter(name=>!LATER.includes(name)),before.filter(name=>!DROPPED_LATER.includes(name)),'the full chain equals the applied result, apart from the tables of later migrations (0056, 0057, 0058, 0059, 0060, 0061, 0062, 0082, 0088, 0090, 0092, 0094, 0095, 0099, 0101, 0102, 0105, 0106, 0108, 0110, 0112, 0113, 0114, 0115, 0116, 0117, 0119, 0120, 0122, 0123, 0125, 0126, 0128, 0129) and the tables 0103, 0104, 0121, 0124 and 0127 retire');
}
// ---- 2. refusals leave the database unchanged ----
// The parents are not needed for a row: each legacy table is seeded ALONE (foreign keys off for the seed only), so each emptiness guard is proved independently.
const SEED={
 identity_assertion:`INSERT INTO identity_assertion (id,observation_key,programme_run_id,authority,created_at) VALUES ('as-1','a|1','run-a','owner','${T}')`,
 identity_rule_version:`INSERT INTO identity_rule_version (rule_id,version,predicates_json,created_at) VALUES ('r',1,'[]','${T}')`,
 identity_application:`INSERT INTO identity_application (id,observation_key,programme_run_id,created_at) VALUES ('ap-1','a|1','run-a','${T}')`,
};
{
 const f=migrated(52);refused(f,'on version 52');
}
for(const name of GONE){
 const f=migrated(53);seed(f,SEED[name]);
 for(const other of GONE.filter(n=>n!==name))assert.equal(Number(rows(f,'SELECT COUNT(*) AS n FROM '+other)[0].n),0,other+' stays empty in the '+name+' case');
 refused(f,'a row in '+name+' alone');assert.equal(version(f),53);
}
const DEPENDENTS={
 'a view':'CREATE VIEW zz_view AS SELECT id FROM identity_assertion',
 'a mixed-case view':'CREATE VIEW zz_view AS SELECT * FROM IDENTITY_ASSERTION',
 'a trigger on another table naming a table':"CREATE TRIGGER zz_trigger AFTER INSERT ON film BEGIN SELECT 1 FROM identity_rule_version; END",
 'a mixed-case trigger on another table':"CREATE TRIGGER zz_trigger AFTER INSERT ON film BEGIN SELECT 1 FROM Identity_Rule_Version; END",
 'a foreign key of another table':'CREATE TABLE zz_ref (id TEXT PRIMARY KEY, a TEXT REFERENCES identity_assertion(id)) STRICT',
 'a quoted mixed-case foreign key':'CREATE TABLE zz_ref (id TEXT PRIMARY KEY, a TEXT REFERENCES "Identity_Assertion"(id)) STRICT',
 'a bracketed upper-case reference':'CREATE VIEW zz_view AS SELECT * FROM [IDENTITY_APPLICATION]',
 'an unexpected explicit index on a retired table':'CREATE INDEX zz_index ON identity_assertion (authority)',
 'an unexpected trigger attached to a retired table':"CREATE TRIGGER zz_trigger AFTER INSERT ON identity_application BEGIN SELECT 1; END",
 'an unexpected mixed-case index on a retired table':'CREATE INDEX zz_index ON "Identity_Rule_Version" (confidence)',
};
for(const [why,statement] of Object.entries(DEPENDENTS)){
 const f=migrated(53);exec(f,statement);refused(f,why);assert.equal(version(f),53,why+': version unchanged');
}
{
 const f=migrated(53);exec(f,'DROP TABLE identity_application');refused(f,'a missing table (a partial apply)');
}
console.log('migration 0054 ok');
