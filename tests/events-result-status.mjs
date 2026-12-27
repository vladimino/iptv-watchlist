// AIR-557: one classifier derives `presentationStatus` (success | warning | interrupted | error | none) from the structured fields of a stored event,
// a «Результат» filter combines with the type filter, and the choice lives in the URL. Pure functions only: the fetch and the stored events are untouched.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {scoped} from '../scripts/bundle-scope.mjs';

const html = fs.readFileSync('public/index.html', 'utf8');
const css = fs.readFileSync('public/styles.css', 'utf8');
const app = fs.readFileSync('public/app.js', 'utf8');
const ctx = vm.createContext({URL, URLSearchParams, Set, Map, Date, Intl, document: {querySelector: () => null, querySelectorAll: () => []}, window: {location: {href: 'https://iptv.example/'}}});
vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js', 'utf8') + '\n' + app.replace(/init\(\);\s*$/, ''), ctx);
const run = code => vm.runInContext(code, ctx);
const status = event => run(`eventPresentationStatus(${JSON.stringify(event)})`);

// Contract table: structured fields only. Titles and translations never matter.
const terminal = extra => ({type: 'enrichment', presentation: 'batch_v2_terminal', queueSchemaVersion: 6, ...extra});
const table = [
  // Predictions
  [terminal({stage: 'complete', delta: {failed: 0}}), 'success', 'complete, no failures'],
  [terminal({stage: 'complete', stopReason: 'manifest_spent'}), 'success', 'complete, manifest spent'],
  [terminal({stage: 'complete', delta: {failed: 2}}), 'warning', 'complete with per-film failures'],
  [terminal({stage: 'complete', failed: 1}), 'warning', 'failures on the event itself'],
  [{type: 'enrichment', presentation: 'batch_v2_skipped', stage: 'skipped', reason: 'already_running'}, 'warning', 'skipped start (AIR-548)'],
  [{type: 'enrichment', presentation: 'batch_v2_skipped', stage: 'skipped', reason: 'catalog_held', cause: 'discovery_incomplete'}, 'warning', 'start refused for a held catalog (AIR-575): a warning, not an error or an interruption'],
  [terminal({stage: 'partial', stopReason: 'quota'}), 'warning', 'quota'],
  [terminal({stage: 'partial', stopReason: 'time_budget'}), 'warning', 'time budget'],
  [terminal({stage: 'partial', reason: 'api_error'}), 'error', 'api_error via reason'],
  [terminal({stage: 'partial', stopReason: 'storage_error'}), 'error', 'storage_error'],
  [terminal({stage: 'partial', stopReason: 'model_error'}), 'error', 'model_error'],
  [terminal({stage: 'partial', stopReason: 'model_unavailable'}), 'error', 'model_unavailable'],
  [terminal({stage: 'partial', stopReason: 'format_error_storm'}), 'error', 'format_error_storm'],
  [terminal({stage: 'partial', stopReason: 'priority_changed'}), 'interrupted', 'priority_changed'],
  [terminal({stage: 'partial', stopReason: 'profile_changed'}), 'interrupted', 'profile_changed'],
  [terminal({stage: 'partial', stopReason: 'runner_aborted'}), 'interrupted', 'runner_aborted'],
  [terminal({stage: 'partial', stopReason: 'external_termination'}), 'interrupted', 'external_termination'],
  [terminal({stage: 'partial', stopReason: 'something_new'}), 'warning', 'unknown stop code: attention, not a proven failure'],
  [terminal({stage: 'partial', stopReason: 'api_error', reason: 'priority_changed'}), 'error', 'collision: stopReason wins over reason, error over interruption'],
  [{type: 'enrichment', stage: 'started', queueSchemaVersion: 6}, null, 'start has no result'],
  [{type: 'enrichment', stage: 'resumed', queueSchemaVersion: 6}, null, 'resume has no result'],
  [{type: 'enrichment', stage: 'running', queueSchemaVersion: 6}, null, 'running progress is intermediate'],
  [{type: 'enrichment', stage: 'running', queueSchemaVersion: 4, reason: 'api_error'}, null, 'a progress record never gets a result, whatever its reason'],
  [{type: 'enrichment'}, null, 'bare legacy enrichment: no stage, no result'],
  [{type: 'enrichment', stage: 'mystery', queueSchemaVersion: 5}, null, 'unknown stage'],
  [{type: 'enrichment', presentation: 'batch_v2_terminal', stage: 'running'}, null, 'terminal packet in a running stage is inconsistent'],
  [{type: 'enrichment', presentation: 'batch_v2_terminal', stage: 'running', stopReason: 'api_error'}, null, 'a running stage with an error-looking reason is not an error'],
  [{type: 'enrichment', presentation: 'batch_v2_terminal', stopReason: 'api_error'}, null, 'terminal packet with no stage'],
  [{type: 'enrichment', presentation: 'batch_v2_terminal', stage: 'mystery', stopReason: 'priority_changed'}, null, 'terminal packet with an unknown stage'],
  [{type: 'enrichment', presentation: 'batch_v2_terminal', stage: 'started'}, null, 'terminal packet claiming a start'],
  [{type: 'enrichment', presentation: 'batch_v2_skipped', stage: 'running'}, 'warning', 'the skipped exception keeps its result'],
  [{type: 'enrichment', presentation: 'something_new', stage: 'complete'}, null, 'unknown presentation'],
  // Historical enrichment runs (v3-v6, no `presentation`): classified only by the stored end stage.
  [{type: 'enrichment', stage: 'completed', queueSchemaVersion: 6, delta: {failed: 0}}, 'success', 'legacy v6 completed'],
  [{type: 'enrichment', stage: 'complete', queueSchemaVersion: 5, failed: 0}, 'success', 'legacy v5 complete'],
  [{type: 'enrichment', stage: 'complete', queueSchemaVersion: 3, failed: 3}, 'warning', 'legacy v3 complete with failures'],
  [{type: 'enrichment', stage: 'partial', reason: 'api_error', queueSchemaVersion: 5}, 'error', 'legacy v5 partial, api_error'],
  [{type: 'enrichment', stage: 'partial', reason: 'priority_changed', queueSchemaVersion: 5}, 'interrupted', 'legacy v5 partial, priority_changed'],
  [{type: 'enrichment', stage: 'partial', reason: 'quota', queueSchemaVersion: 4}, 'warning', 'legacy partial, quota'],
  [{type: 'enrichment', stage: 'partial', queueSchemaVersion: 4}, 'warning', 'legacy partial, no reason: attention, not a proven failure'],
  [{type: 'enrichment', stage: 'partial', reason: 'queue_empty', queueSchemaVersion: 6}, 'success', 'legacy partial with a normal reason'],
  [{type: 'enrichment', stage: 'blocked', reason: 'retry_backoff', queueSchemaVersion: 5}, 'warning', 'legacy blocked waits for the next run'],
  [{type: 'enrichment', stage: 'blocked', reason: 'model_unavailable', queueSchemaVersion: 6}, 'error', 'legacy blocked by a systemic error'],
  [{type: 'enrichment', stage: 'interrupted', stopReason: 'lease_expired', queueSchemaVersion: 6}, 'interrupted', 'legacy interrupted run'],
  // Discovery
  [{type: 'discovery', kind: 'hour', status: 'idle', checked: 0, added: 0}, 'success', 'idle needs no progress: a complete idle report is a success'],
  [{type: 'discovery', kind: 'hour', status: 'empty', checked: 3, added: 1}, 'success', 'hour report'],
  [{type: 'discovery', kind: 'hour', status: 'running', checked: 3, added: 1}, 'success', 'running, clean report with results: the report is published'],
  [{type: 'discovery', kind: 'hour', status: 'running', checked: 588, added: 39, remaining: 6155}, 'success', 'running, the production shape of 20 Nov 18:00 Madrid (39 found, 6155 left)'],
  [{type: 'discovery', kind: 'hour', status: 'running', checked: 0, added: 0}, 'warning', 'AIR-695: running, zero counters = «полезного прогресса за час нет», a warning'],
  [{type: 'discovery', kind: 'hour', status: 'running', checked: 0, added: 0, remaining: null}, 'warning', 'AIR-695: running, zero counters, unknown remainder'],
  [{type: 'discovery', kind: 'hour', status: 'running', checked: 0, added: 0, queueEmpty: true}, 'success', 'AIR-695: running with an empty queue is the empty-queue title, a success'],
  [{type: 'discovery', kind: 'hour', status: 'running', checked: 5, added: 0}, 'success', 'AIR-695: observations processed, no new films: still a success'],
  [{type: 'discovery', kind: 'hour', status: 'idle', checked: 0, added: 0}, 'success', 'AIR-695: idle with zero counters keeps its semantics'],
  [{type: 'discovery', kind: 'hour', status: 'empty', checked: 0, added: 0}, 'success', 'AIR-695: empty with zero counters keeps its semantics'],
  [{type: 'discovery', kind: 'hour', status: 'running', checked: 3, added: 1, incomplete: true}, 'warning', 'running + incomplete'],
  [{type: 'discovery', kind: 'hour', status: 'running', checked: 3, added: 1, queueUnreadable: true}, 'warning', 'running + queueUnreadable'],
  [{type: 'discovery', kind: 'hour', status: 'running', checked: null, added: null}, 'warning', 'running, counters unreadable'],
  [{type: 'discovery', kind: 'hour', status: 'running', incomplete: true, queueUnreadable: true}, 'warning', 'running, several warning fields'],
  [{type: 'discovery', kind: 'hour', status: 'idle', checked: 4, added: 2}, 'success', 'normal idle'],
  [{type: 'discovery', kind: 'hour', status: 'empty', checked: 4, added: 2, queueEmpty: true}, 'success', 'normal empty'],
  [{type: 'discovery', kind: 'hour', status: 'unknown', checked: 0, added: 0}, null, 'unrecognised status is not a success'],
  [{type: 'discovery', kind: 'hour', checked: 2, added: 1}, null, 'missing status is not a success'],
  [{type: 'discovery', kind: 'hour', status: 'unknown', checked: 1, added: 0, incomplete: true}, 'warning', 'an unrecognised status with an incomplete report still warns'],
  [{type: 'discovery', kind: 'hour', status: 'interrupted', reason: 'interrupted', checked: 254, added: 13, remaining: null}, 'interrupted', 'AIR-745: interrupted with useful deltas is not a success'],
  [{type: 'discovery', kind: 'hour', status: 'interrupted', checked: 0, added: 0, remaining: null}, 'interrupted', 'AIR-745: a later hour of zeros stays interrupted'],
  [{type: 'discovery', kind: 'report_failed', status: 'interrupted'}, 'interrupted', 'AIR-745: a failed close still names the interruption'],
  [{type: 'discovery', kind: 'hour', status: 'failed', checked: 0, added: 0}, 'error', 'hour failed'],
  [{type: 'discovery', kind: 'hour', status: 'stalled'}, 'error', 'hour stalled'],
  [{type: 'discovery', kind: 'hour', status: 'waiting', checked: 1, added: 0}, 'warning', 'waiting'],
  [{type: 'discovery', kind: 'hour', status: 'blocked'}, 'warning', 'blocked'],
  [{type: 'discovery', kind: 'hour', status: 'idle', incomplete: true}, 'warning', 'incomplete report'],
  [{type: 'discovery', kind: 'hour', status: 'idle', checked: 1, added: 0, queueUnreadable: true}, 'warning', 'queueUnreadable'],
  [{type: 'discovery', kind: 'hour', status: 'failed', incomplete: true}, 'error', 'collision: confirmed failure beats incomplete'],
  [{type: 'discovery', kind: 'report_failed'}, 'warning', 'report_failed, unknown state'],
  [{type: 'discovery', kind: 'report_failed', status: 'idle'}, 'warning', 'report_failed, non-alarming state'],
  [{type: 'discovery', kind: 'report_failed', status: 'waiting'}, 'warning', 'report_failed + waiting'],
  [{type: 'discovery', kind: 'report_failed', status: 'failed'}, 'error', 'report_failed + confirmed failed'],
  [{type: 'discovery', kind: 'report_failed', status: 'stalled'}, 'error', 'report_failed + confirmed stalled'],
  [{type: 'discovery', status: 'superseded'}, 'interrupted', 'legacy superseded'],
  [{type: 'discovery', status: 'failed'}, 'error', 'legacy failed'],
  [{type: 'discovery', kind: 'run', status: 'finished', reason: 'complete'}, 'success', 'legacy run finished'],
  [{type: 'discovery', kind: 'run', status: 'finished', reason: 'backlog_empty'}, 'success', 'legacy run, backlog empty'],
  [{type: 'discovery', kind: 'run', status: 'superseded'}, 'interrupted', 'legacy run superseded'],
  [{type: 'discovery', kind: 'run', status: 'failed', reason: 'recovery_exhausted'}, 'error', 'legacy run failed'],
  [{type: 'discovery', kind: 'run', status: 'stopped', reason: 'executor_not_workflow'}, null, 'legacy stopped is a refusal, not an outcome'],
  [{type: 'discovery', kind: 'empty'}, null, 'legacy empty record has no stored result'],
  [{type: 'discovery'}, null, 'bare discovery record'],
  // Ratings
  [{type: 'ratings', state: 'finished'}, 'success', 'finished'],
  [{type: 'ratings', state: 'finished', cause: 'blocked'}, 'success', 'finished wins over a stray cause'],
  [{type: 'ratings', state: 'error', cause: 'rate_limited'}, 'warning', 'rate_limited is temporary'],
  [{type: 'ratings', state: 'error', cause: 'blocked'}, 'warning', 'blocked is temporary'],
  [{type: 'ratings', state: 'error', cause: 'failed'}, 'error', 'confirmed error'],
  [{type: 'ratings', state: 'error'}, 'error', 'state=error'],
  [{type: 'ratings', state: 'unknown'}, 'interrupted', 'unknown'],
  [{type: 'ratings', state: 'interrupted', cause: 'abandoned'}, 'interrupted', 'abandoned'],
  [{type: 'ratings', state: 'something'}, null, 'unknown state'],
  // AIR-694: the stored shape without state/cause (slot outcome + reason only) is classified from those structured fields.
  [{type: 'ratings', status: 'error', outcome: 'error', reason: 'lease_lost'}, 'interrupted', 'legacy lease_lost'],
  [{type: 'ratings', outcome: 'interrupted', reason: 'lease_lost'}, 'interrupted', 'legacy interrupted'],
  [{type: 'ratings', outcome: 'error', reason: 'network_error'}, 'error', 'legacy confirmed error'],
  [{type: 'ratings', outcome: 'blocked'}, 'warning', 'legacy blocked'],
  [{type: 'ratings', outcome: 'rate_limited'}, 'warning', 'legacy rate_limited'],
  [{type: 'ratings', outcome: 'finished'}, 'success', 'legacy finished'],
  [{type: 'ratings', state: 'unknown', cause: 'interrupted', diary: null, removal: null, interruptedPhase: 'diary'}, 'interrupted', 'AIR-694 honest unknown contract'],
  // Catalog posters (not the same thing as the `outcome` of another event type)
  [{type: 'catalog_posters', outcome: 'completed', noPoster: 5}, 'success', 'completed; noPoster is not a warning'],
  [{type: 'catalog_posters', outcome: 'deferred'}, 'warning', 'deferred'],
  [{type: 'catalog_posters', final: false}, 'warning', 'deferred by final=false'],
  [{type: 'catalog_posters', outcome: 'failed'}, 'error', 'failed'],
  [{type: 'catalog_posters'}, null, 'no outcome'],
  // AIR-700: Catalog Enrichment run (`failedStatements` are SQL failures, not failed films)
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'handover', counts: {units: 7, errors: 0, failedStatements: 0}}, 'success', 'handover is a normal end'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'idle', counts: {units: 0, errors: 0, failedStatements: 0}}, 'success', 'idle with zero work is normal'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'parked', counts: {errors: 0, failedStatements: 0}}, 'success', 'parked is deferred work, not a failure'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'handover', counts: {units: 7, errors: 2}}, 'warning', 'enrichment errors'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'handover', counts: {units: 7, errors: 0, failedStatements: 319}}, 'warning', 'SQL failures are surfaced, never a clean success'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'weird', counts: {}}, null, 'unknown stop confirms nothing'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'idle'}, null, 'no counts confirms nothing'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'handover', counts: {}}, null, 'empty counts confirm nothing'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'handover', counts: []}, null, 'array counts'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'handover', counts: {errors: 0}}, null, 'failedStatements missing'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'handover', counts: {failedStatements: 0}}, null, 'errors missing'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'handover', counts: {errors: null, failedStatements: 0}}, null, 'errors null'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'handover', counts: {errors: -1, failedStatements: 0}}, null, 'errors negative'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'handover', counts: {errors: 0, failedStatements: 1.5}}, null, 'failedStatements not an integer'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'handover', counts: {failedStatements: 4}}, 'warning', 'SQL failures with unknown errors still warn'],
  [{type: 'catalog_enrichment', outcome: 'finished', stop: 'idle', counts: {errors: 2}}, 'warning', 'a known positive errors counter warns with failedStatements unknown'],
  [{type: 'catalog_enrichment', outcome: 'stopped', stop: 'error', counts: {}}, 'error', 'the loop threw before a result'],
  [{type: 'catalog_enrichment', outcome: 'stopped', stop: 'not_active', counts: {}}, 'warning', 'control transition, not a failure'],
  [{type: 'catalog_enrichment', outcome: 'stopped', stop: 'yield', counts: {}}, 'interrupted', 'yield to the EPG publication'],
  [{type: 'catalog_enrichment', outcome: 'stopped', stop: 'lease_lost', counts: {}}, 'interrupted', 'lease lost'],
  [{type: 'catalog_enrichment', outcome: 'stopped', stop: 'generation_moved', counts: {}}, 'interrupted', 'newer programme'],
  [{type: 'catalog_enrichment', outcome: 'stopped', stop: 'paused', counts: {}}, 'warning', 'paused by control'],
  [{type: 'catalog_enrichment', outcome: 'stopped', stop: 'error_backoff', counts: {errors: 3}}, 'error', 'repeated errors'],
  [{type: 'catalog_enrichment', outcome: 'stopped', stop: 'whatever', counts: {}}, null, 'unknown stop'],
  // AIR-736: episode report. Legacy rows above stay on the run rules because they have no `report`.
  [{type: 'catalog_enrichment', report: 'transition', transition: 'sql_warning'}, 'warning', 'one SQL warning transition'],
  [{type: 'catalog_enrichment', report: 'transition', transition: 'enrichment_error'}, 'error', 'one enrichment error transition'],
  [{type: 'catalog_enrichment', report: 'transition', transition: 'other'}, null, 'unknown transition confirms nothing'],
  [{type: 'catalog_enrichment', report: 'final', counts: {units: 104, filmSteps: 30, errors: 0, failedStatements: 0}}, 'success', 'known zero counters'],
  [{type: 'catalog_enrichment', report: 'final', counts: {units: 104, filmSteps: 30, errors: 0, failedStatements: 352}}, 'success', 'retried SQL failures do not warn'],
  [{type: 'catalog_enrichment', report: 'final', counts: {units: 1, filmSteps: 1, errors: 1, failedStatements: 0}}, 'success', 'retried errors do not warn'],
  [{type: 'catalog_enrichment', report: 'progress', counts: {units: 0, filmSteps: 1, errors: 1, failedStatements: 0}}, 'error', 'failures and nothing written'],
  [{type: 'catalog_enrichment', report: 'progress', counts: {units: 5, filmSteps: 1, errors: 0, failedStatements: 0}, stuck: 1}, 'warning', 'an item not written after several retries'],
  [{type: 'catalog_enrichment', report: 'final', stop: 'stopped', counts: {units: null, filmSteps: null, errors: null, failedStatements: null}, observation: {errors: 1}}, null, 'a partial observation is not a total and is not zero'],
  [{type: 'catalog_enrichment', report: 'final', counts: {units: 10, filmSteps: null, errors: 0, failedStatements: 0}}, null, 'null filmSteps is not success'],
  [{type: 'catalog_enrichment', report: 'final', outcome: 'finished', stop: 'handover', counts: {films: 4, errors: 0, failedStatements: 0}}, null, 'report final does not use the legacy films badge'],
  [{type: 'catalog_enrichment', report: 'nope', outcome: 'stopped', stop: 'error', counts: {}}, null, 'an unknown report is not a legacy stop'],
  // AIR-594: Canonical Producer («Обогащение каталога»)
  [{type: 'canonical_producer', outcome: 'passed', failed: 0, openResults: 0}, 'success', 'producer pass, nothing failed or open'],
  [{type: 'canonical_producer', outcome: 'passed', failed: 1, openResults: 0}, 'warning', 'producer pass with a failed unit'],
  [{type: 'canonical_producer', outcome: 'passed', failed: 0, openResults: 2}, 'warning', 'producer pass with unclosed results: all visited is not current'],
  [{type: 'canonical_producer', outcome: 'passed'}, 'warning', 'producer pass with unknown counts is not a success'],
  [{type: 'canonical_producer', outcome: 'stopped', recovery: 'eligible'}, 'interrupted', 'producer stop eligible for the automatic retry (eligibility, not a promise)'],
  [{type: 'canonical_producer', outcome: 'stopped', recovery: 'automatic'}, 'warning', 'an unknown recovery value is not read as eligible'],
  [{type: 'canonical_producer', outcome: 'held', recovery: 'owner'}, 'error', 'producer automatic recovery held: needs the owner'],
  [{type: 'canonical_producer', outcome: 'stopped', recovery: 'owner'}, 'error', 'producer stop that needs the owner'],
  [{type: 'canonical_producer', outcome: 'stopped'}, 'warning', 'producer stop with unknown recovery'],
  [{type: 'canonical_producer', outcome: 'superseded'}, 'interrupted', 'producer pass cut by a newer publication'],
  [{type: 'canonical_producer'}, null, 'producer record without an outcome'],
  [{type: 'enrichment', presentation: 'batch_v2_terminal', stage: 'complete', outcome: 'failed'}, 'success', 'outcome of another type is ignored'],
  // Neutral and unknown
  [{type: 'epg', films: 1}, 'success', 'epg published'],
  // ADR 0191: the two structured Channel policy warnings; everything else about an EPG event stays a successful publication.
  [{type: 'epg', films: 1, warning: {code: 'channel_policy_degraded', reason: 'empty'}}, 'warning', 'degraded: the blacklist was not applied'],
  [{type: 'epg', films: 1, warning: {code: 'channel_registration_failed', reason: 'conflict'}}, 'warning', 'registration failed'],
  [{type: 'epg', films: 1, channels: {total: 5, unclassified: 2, new: 1}, policy: {mode: 'filtered', revision: 7}}, 'success', 'filtered with unclassified and new channels is not a warning'],
  [{type: 'epg', films: 1, channels: {total: 5, knownOnly: 5}, policy: {mode: 'degraded'}}, 'success', 'the mode alone is not the warning: only the structured code is'],
  [{type: 'epg', films: 1, warning: {code: 'something_else'}}, 'success', 'an unknown warning code stays a success'],
  [{type: 'epg', films: 1, warning: 'channel_policy_degraded'}, 'success', 'a non-object warning is ignored'],
  // Recorded actions are successes even with nothing changed (owner return of AIR-557).
  [{type: 'watchlist', total: 3, baseline: false, added: [], removed: []}, 'success', 'watchlist commit with no diff'],
  [{type: 'watchlist', total: 3, baseline: true, added: [], removed: []}, 'success', 'watchlist baseline'],
  [{type: 'watchlist', total: 4, added: [{id: 'x'}], removed: []}, 'success', 'watchlist with additions'],
  [{type: 'watchlist'}, 'success', 'watchlist, bare'],
  [{type: 'watchlist', status: 'error', outcome: 'error', reason: 'effect_failed', total: null, added: [], removed: []}, 'error', 'AIR-741 production effect_failed'],
  [{type: 'watchlist', status: 'success', outcome: 'committed', total: 12, added: [{id: 'a'}], removed: []}, 'success', 'committed sync'],
  [{type: 'watchlist', status: 'noop', outcome: 'no_change', total: 0, added: [], removed: []}, 'success', 'confirmed no_change, genuine zero'],
  [{type: 'watchlist', status: 'warning', outcome: 'incomplete', reason: 'page_limit', total: null}, 'warning', 'incomplete'],
  [{type: 'watchlist', status: 'warning', outcome: 'rate_limited', reason: 'http_429'}, 'warning', 'rate limited'],
  [{type: 'watchlist', status: 'warning', outcome: 'skipped_missed'}, 'warning', 'skipped missed'],
  [{type: 'watchlist', status: 'warning', outcome: 'disabled', reason: 'draining'}, 'warning', 'disabled'],
  [{type: 'watchlist', status: 'error', outcome: 'interrupted', reason: 'window_elapsed'}, 'interrupted', 'interrupted stored as status error'],
  [{type: 'watchlist', status: 'error', outcome: 'unavailable', reason: 'http_403'}, 'error', 'unavailable'],
  [{type: 'watchlist', status: 'success', outcome: 'error', reason: 'effect_failed'}, 'error', 'conflict: error beats a success status'],
  [{type: 'watchlist', status: 'error', outcome: 'committed', total: 4}, 'error', 'conflict: a success outcome does not override status error'],
  [{type: 'watchlist', status: 'warning', outcome: 'no_change'}, 'warning', 'conflict: no_change is not proven'],
  [{type: 'watchlist', outcome: 'bogus'}, null, 'unknown outcome confirms nothing'],
  [{type: 'watchlist', status: 'mystery'}, null, 'unknown status confirms nothing'],
  [{type: 'watchlist', outcome: null, status: null}, null, 'null result fields are present and not a legacy success'],
  [{type: 'watchlist', outcome: 'error', status: null, reason: 'effect_failed'}, 'error', 'a known error stays visible beside a null status'],
  [{type: 'watchlist', outcome: null, status: 'error'}, 'error', 'a known error status stays visible beside a null outcome'],
  [{type: 'watchlist', outcome: 'committed', status: null}, null, 'a success outcome does not survive a malformed status'],
  [{type: 'watchlist', outcome: 'constructor'}, null, 'an inherited map name is not a known outcome'],
  [{type: 'watchlist', status: 'toString'}, null, 'an inherited map name is not a known status'],
  [{type: 'started', film: {id: 'a'}}, 'success', 'started'], [{type: 'unstarted', film: {id: 'a'}}, 'success', 'unstarted'],
  [{type: 'taste_profile', scope: 'identity', changedFields: []}, 'success', 'taste profile, identity scope'],
  [{type: 'taste_profile', scope: 'global', toVersion: 4}, 'success', 'taste profile, global'],
  [{type: 'taste_profile', scope: 'selective', toVersion: 5}, 'success', 'taste profile, selective'],
  [{type: 'future_type', state: 'error'}, null, 'unknown type'], [{type: 'diary_viewing', state: 'finished'}, null, 'unknown type with a known-looking state'], [{}, null, 'empty'], [null, null, 'null'],
];
for (const [event, expected, name] of table) assert.equal(status(event), expected, name);

// The title text never decides: same fields, any wording.
assert.equal(status({type: 'discovery', kind: 'hour', status: 'idle', checked: 1, added: 0, title: 'Ошибка прервано'}), 'success');

// Filters: both axes combine. A skipped start is an `enrichment` Event with the `warning` result; it has no type of its own (AIR-584).
const events = [
  {type: 'enrichment', presentation: 'batch_v2_skipped'}, terminal({stage: 'complete', delta: {failed: 0}}), terminal({stage: 'partial', stopReason: 'api_error'}),
  {type: 'discovery', kind: 'report_failed'}, {type: 'watchlist'}, {type: 'epg'},
  {type: 'epg', warning: {code: 'channel_policy_degraded', reason: 'empty'}}, {type: 'epg', warning: {code: 'channel_registration_failed'}},
];
const count = (type, result) => events.filter(event => run(`eventMatchesFilters(${JSON.stringify(event)},'${type}','${result}')`)).length;
assert.equal(count('all', 'all'), 8);
assert.equal(count('all', 'warning'), 4, 'both EPG warnings are in «Предупреждение»');
assert.equal(count('all', 'success'), 3, 'a successful watchlist commit is in «Успех»');
assert.equal(count('enrichment', 'warning'), 1, 'the skipped start is the warning of «Прогнозы»');
assert.equal(count('watchlist', 'warning'), 0, 'zero results for a combination');
assert.equal(count('enrichment', 'error'), 1);
assert.equal(count('enrichment', 'all'), 3);
assert.equal(count('watchlist', 'all'), 1);
assert.equal(count('watchlist', 'success'), 1, 'watchlist + success combine');
assert.equal(count('watchlist', 'error'), 0);
assert.equal(count('epg', 'success'), 1, 'only the ordinary publication is a success');
assert.equal(count('epg', 'warning'), 2);
assert.equal(count('epg', 'all'), 3);
const degradedBadge = run("eventStatusBadgeHTML({type:'epg',warning:{code:'channel_policy_degraded'}})");
assert.match(degradedBadge, /event-status-warning/, 'the degraded EPG event has the warning badge');
assert.doesNotMatch(degradedBadge, /event-status-success/);
assert.match(run("eventStatusBadgeHTML({type:'epg',warning:{code:'channel_registration_failed'}})"), /event-status-warning/);
assert.match(run("eventStatusBadgeHTML({type:'epg',films:1})"), /event-status-success/, 'an ordinary EPG event keeps the success badge');
const runningHour = JSON.stringify({type: 'discovery', kind: 'hour', status: 'running', checked: 588, added: 39});
assert.equal(run(`eventMatchesFilters(${runningHour},'discovery','success')`), true, 'result=success + «Находки» shows the running hour report');
assert.equal(run(`eventMatchesFilters(${runningHour},'all','warning')`), false);
assert.match(run(`eventStatusBadgeHTML(${runningHour})`), /event-status-success/);
// Historical 27 Nov 06:00 Madrid shape: running, 0 found, 0 processed, remainder unknown.
const noProgressHour = JSON.stringify({type: 'discovery', kind: 'hour', status: 'running', checked: 0, added: 0, remaining: null, queueEmpty: false});
const noFilmsHour = JSON.stringify({type: 'discovery', kind: 'hour', status: 'running', checked: 5, added: 0, remaining: 40});
assert.equal(run(`eventMatchesFilters(${noProgressHour},'discovery','warning')`), true, 'no useful progress is listed under warnings');
assert.equal(run(`eventMatchesFilters(${noProgressHour},'discovery','success')`), false, 'and not under successes');
assert.equal(run(`eventMatchesFilters(${noFilmsHour},'discovery','success')`), true, 'processed observations without new films stay a success');
assert.equal(run(`eventMatchesFilters(${noFilmsHour},'discovery','warning')`), false);
assert.match(run(`eventStatusBadgeHTML(${noProgressHour})`), /event-status-warning/);
assert.doesNotMatch(run(`eventStatusBadgeHTML(${noProgressHour})`), /event-status-success/);
assert.match(run(`eventStatusBadgeHTML(${noFilmsHour})`), /event-status-success/);
assert.equal(run("eventMatchesResult({type:'epg'},'nonsense')"), true, 'an unknown result id never hides events');

// The automatic search counts matches of BOTH axes: ten skipped events (warning) are not ten «error» matches of the prediction type.
run("loadedEvents.clear();eventResultFilterId='error'");
for (let i = 0; i < 10; i++) run(`loadedEvents.set('s${i}',{id:'s${i}',type:'enrichment',presentation:'batch_v2_skipped'})`);
assert.equal(run("eventMatchCount('enrichment')"), 0, 'ten events of the type with the wrong result are no matches');
assert.equal(run("eventMatchCount('enrichment','warning')"), 10);
run("loadedEvents.set('t1',{id:'t1',type:'enrichment',presentation:'batch_v2_terminal',stage:'partial',stopReason:'api_error'})");
assert.equal(run("eventMatchCount('enrichment')"), 1);
assert.equal(run("eventMatchCount('all','all')"), 11, 'both axes «all» count everything and need no scan');
run("eventResultFilterId='all';loadedEvents.clear()");

// The filter buttons take icon and colour from the card and badge tables; «all» stays neutral.
{
  const fake = dataset => ({dataset, classes: [], vars: {}, html: '', classList: {}, style: {}});
  const make = dataset => {const b = fake(dataset); b.classList.add = (...c) => b.classes.push(...c); b.style.setProperty = (k, v) => {b.vars[k] = v;}; b.insertAdjacentHTML = (_, h) => {b.html = h + b.html;}; return b;};
  const types = run('EVENT_TYPE_FILTERS.map(f => f.id)').map(id => make({eventType: id}));
  const results = run('EVENT_RESULT_FILTERS.map(f => f.id)').map(id => make({eventResult: id}));
  ctx.document.querySelectorAll = selector => selector.startsWith('#events-types') ? types : results;
  run('decorateEventFilters()');
  ctx.document.querySelectorAll = () => [];
  for (const b of types.slice(1)) {
    const [, icon, color] = run(`EVENT_KINDS['${b.dataset.eventType}']`);
    assert.equal(b.vars['--c'], color);
    assert.ok(b.html.includes(run(`EVENT_ICONS['${icon}']`)), b.dataset.eventType);
  }
  for (const b of results.slice(1)) {
    assert.ok(b.classes.includes('event-status-' + b.dataset.eventResult));
    assert.ok(b.html.includes(run(`EVENT_STATUS_BADGES['${b.dataset.eventResult}'].icon`)));
  }
  assert.deepEqual([types[0].html, results[0].html, types[0].classes.length + results[0].classes.length], ['', '', 0]);
  assert.match(css, /\.events-type-options button\[aria-pressed=true\]\{font-weight:700;box-shadow:inset/, 'selection is not colour alone');
}

// URL: the two parameters are independent and every other parameter stays byte for byte.
assert.equal(run("eventResultFrom('?result=warning&type=skipped')"), 'warning');
assert.equal(run("eventTypeFrom('?result=warning&type=skipped')"), 'all', 'AIR-584: the removed type falls back to «Все события», the result stays');
assert.equal(run("eventResultFrom('?result=nonsense')"), 'all');
assert.equal(run("eventResultFrom('')"), 'all');
assert.equal(run("withEventResult('/events?type=skipped&return=%2F%3Fq%3Da','warning')"), '/events?type=skipped&return=%2F%3Fq%3Da&result=warning');
assert.equal(run("withEventType('/events?result=error&return=%2F','epg')"), '/events?result=error&return=%2F&type=epg');
assert.equal(run("withEventResult('/events?result=error&type=epg#x','all')"), '/events?type=epg#x');
assert.equal(run("withEventResult('/events?result=error&result=warning','success')"), '/events?result=success');

// Markup, badge and CSS: one renderer, text + icon, no colour-only meaning.
{
  const panel = html.match(/<section class="events-types events-results" id="events-results" hidden[\s\S]*?<\/section>/)[0];
  const buttons = [...panel.matchAll(/data-event-result="([a-z]+)" aria-pressed="(true|false)">([^<]+)</g)].map(m => m.slice(1, 4));
  assert.deepEqual(buttons, [['all', 'true', 'Все'], ['success', 'false', 'Успех'], ['warning', 'false', 'Предупреждение'], ['interrupted', 'false', 'Прервано'], ['error', 'false', 'Ошибка']]);
  assert.match(panel, /<h2 id="events-results-title">Результат<\/h2>/);
  assert.match(panel, /role="group" aria-label="Результат"/);
  for (const name of ['success', 'warning', 'interrupted', 'error']) {
    const badge = run(`eventStatusBadgeHTML(${JSON.stringify(name === 'success' ? {type: 'epg'} : name === 'warning' ? {type: 'discovery', kind: 'report_failed'} : name === 'interrupted' ? {type: 'discovery', status: 'superseded'} : {type: 'catalog_posters', outcome: 'failed'})})`);
    assert.match(badge, new RegExp(`event-status-${name}`));
    assert.match(badge, /title="(Успех|Предупреждение|Прервано|Ошибка)"><span class="event-status-icon" aria-hidden="true">.<\/span><span class="event-status-label">\1<\/span><\/span>$/);
    assert.match(css, new RegExp(`\\.event-status-${name}\\{--st:#`));
  }
  assert.equal(run("eventStatusBadgeHTML({type:'future_type'})"), '', 'no result, no badge');
  // One header holds the date and the marker, then the title follows on its own line (owner return of AIR-557).
  const head = run("eventHTML({id:'e1',at:'2026-11-20T10:00:00Z',type:'epg',films:1,archive:1,future:1,broadcasts:1})");
  assert.match(head, /<li class="activity-event" data-event-id="e1"><span class="event-icon"[^>]*><svg.*?<\/svg><\/span><div class="event-main"><div class="event-head"><span class="event-kind"[^>]*>Программа<\/span><time datetime="2026-11-20T10:00:00Z">[^<]*<\/time><span class="event-status event-status-success" title="Успех"><span class="event-status-icon" aria-hidden="true">.<\/span><span class="event-status-label">Успех<\/span><\/span><\/div><p class="event-title">/);
  const quiet = run("eventHTML({id:'e3',at:'2026-11-20T10:00:00Z',type:'future_type'})");
  assert.match(quiet, /<time[^>]*>[^<]*<\/time><\/div>/);
  assert.doesNotMatch(quiet, /event-status/);
  // Watchlist with no change shows the success marker on both layouts (one renderer).
  const wl = run("eventHTML({id:'e2',at:'2026-11-20T10:00:00Z',type:'watchlist',total:3,baseline:false,added:[],removed:[]})");
  assert.match(wl, /event-status-success/);
  assert.match(wl, /Состав без изменений/);
  // Layout CSS (AIR-1108): one wrapping row with the marker flush right, in the compact feed and on /events.
  assert.match(css, /\.event-head\{display:flex;flex-wrap:wrap;/);
  assert.match(css, /\.event-head \.event-status\{margin:0 0 0 auto;/, 'flush right, also when it wraps');
  assert.match(css, /html:not\(\.events-screen\) \.event-status-label\{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset\(50%\)\}/, 'the compact feed shows the icon alone and keeps the word for screen readers');
}
// AIR-694: the card of a Ratings event interrupted by a lost lease — new honest shape and the already stored fallback shape — has the interrupted badge, the «Прервано» filter and no fictitious zero counters.
{
 const card=event=>{ctx.ev=event;return run('eventHTML(ev)');};
 for(const event of [{id:'a',type:'ratings',at:'2026-11-27T21:34:54Z',outcome:'error',reason:'lease_lost'},{id:'b',type:'ratings',at:'2026-11-27T21:34:54Z',outcome:'interrupted',reason:'lease_lost',state:'unknown',cause:'interrupted',interruptedPhase:'diary',diary:null,removal:null}]){
  const html=card(event);
  assert.match(html,/Проверка оценок прервана/);assert.match(html,/event-status-interrupted/);assert.match(html,/Прервано/);assert.doesNotMatch(html,/<dl>|Удалений обработано|проверено/);
  assert.equal(run(`eventMatchesFilters(${JSON.stringify(event)},'ratings','interrupted')`),true);
  assert.equal(run(`eventMatchesFilters(${JSON.stringify(event)},'ratings','error')`),false);
 }
 const err=card({id:'c',type:'ratings',at:'2026-11-27T21:34:54Z',outcome:'error',reason:'network_error'});
 assert.match(err,/event-status-error/);assert.doesNotMatch(err,/Проверка оценок прервана/);
 const ok=card({id:'d',type:'ratings',at:'2026-11-27T21:34:54Z',state:'finished',diary:{pages:1,rows:3,added:0,updated:0,written:1,unchanged:2,skipped:0,conflicts:0},removal:{pending:0,checked:0,rated:0,resolved:0}});
 assert.match(ok,/Оценки обновлены/);assert.match(ok,/Удалений обработано/);
 // AIR-1108 (ADR 0297): a new unmatched Diary item is named in the title and warns, alone or beside other changes.
 const run_=(diary,extra={})=>({id:'u',type:'ratings',at:'2026-11-27T21:34:54Z',state:'finished',diary:{pages:1,rows:3,added:0,updated:0,written:0,unchanged:3,skipped:0,conflicts:0,...diary},removal:{pending:0,checked:0,rated:0,resolved:0},...extra});
 const title=event=>card(event).match(/<p class="event-title">(.*?)<\/p>/)[1];
 const rated={details:{added:[{id:'a',title:'A',year:1999,rating:4}]}};
 for(const [event,expected] of [
  [run_({unresolved:1,unresolvedNew:1}),'Не сопоставлено: 1 новая запись'],
  [run_({unresolved:5,unresolvedNew:2}),'Не сопоставлено: 2 новые записи'],
  [run_({unresolved:5}),'Не сопоставлено: 5 новых записей'],
  [run_({written:1,unresolved:1,unresolvedNew:1}),'Оценки обновлены · не сопоставлено: 1 новая запись'],
  [run_({written:1,added:1,unresolved:1,unresolvedNew:1},rated),'Добавлена 1 оценка · не сопоставлено: 1 новая запись'],
 ]){
  assert.equal(title(event),expected);assert.match(card(event),/event-card-warning/);assert.match(card(event),/event-status-warning/);
  assert.equal(run(`eventMatchesFilters(${JSON.stringify(event)},'ratings','warning')`),true);
 }
 const known=run_({written:1,unresolved:1,unresolvedNew:0});
 assert.equal(title(known),'Оценки обновлены');assert.equal(status(known),'success');
 assert.equal(run(`eventToastDetail(${JSON.stringify(run_({unresolved:1,unresolvedNew:1}))})`),'новых фактов: 0, не сопоставлено: 1');
 const broken=run_({unresolved:1,unresolvedNew:1},{state:'error',cause:'failed'});
 assert.equal(title(broken),'Оценки не обновились · не сопоставлено: 1 новая запись');assert.equal(status(broken),'error');
}
// AIR-741: the stored Watchlist Sync error is an error in the journal, the toast title and the result filter. Counts stay unknown; no-change is not invented.
{
 const card=event=>{ctx.ev=event;return run('eventHTML(ev)');};
 const failed={id:'wl-err',type:'watchlist',at:'2026-11-30T09:32:00Z',status:'error',outcome:'error',reason:'effect_failed',total:null,added:[],removed:[]};
 const html=card(failed);
 assert.match(html,/Не удалось обновить watchlist/);assert.match(html,/Не завершена обработка предыдущего обновления/);assert.match(html,/event-status-error/);
 assert.doesNotMatch(html,/null|Состав без изменений|Обновлён watchlist/);
 assert.equal(run(`eventMatchesFilters(${JSON.stringify(failed)},'watchlist','error')`),true);
 assert.equal(run(`eventMatchesFilters(${JSON.stringify(failed)},'watchlist','success')`),false);
 const second={...failed,id:'wl-err-2',at:'2026-11-30T15:31:00Z'};
 assert.match(card(second),/event-status-error/);
 const changed=card({id:'wl-ok',type:'watchlist',at:'2026-11-30T09:32:00Z',status:'success',outcome:'committed',total:2,added:[{id:'lb1',title:'<b>A</b>',year:1999}],removed:[{id:'lb2',title:'B',year:2001,rating:4}]});
 assert.match(changed,/<p class="event-title">Просмотрено 1, добавлено 1</);assert.match(changed,/event-status-success/);assert.match(changed,/Всего в списке 2/);assert.match(changed,/Добавлено · 1/);assert.match(changed,/Просмотрено · 1/);assert.match(changed,/&lt;b&gt;A&lt;\/b&gt;/);
 // AIR-1108: the headline and the toast name the same parts as the groups, in the same order, non-zero only; a removed film without a rating is only «removed».
 const three={id:'wl-3',type:'watchlist',at:'2026-11-30T09:32:00Z',total:4,added:[{id:'a',title:'A'}],removed:[{id:'b',title:'B'},{id:'c',title:'C',rating:5},{id:'d',title:'D',rating:3}]};
 assert.match(card(three),/<p class="event-title">Просмотрено 2, добавлено 1, удалено 1</);
 assert.equal(run("eventToastDetail("+JSON.stringify(three)+")"),'просмотрено 2, добавлено 1, удалено 1');
 assert.match(card({...three,added:[],removed:[{id:'b',title:'B'}]}),/<p class="event-title">Удалено 1</);
 // Lists are capped, the stored totals are not. A cut removed list has no watched / removed split, so only its total is named.
 const films=(n,extra={})=>Array.from({length:n},(_,i)=>({id:'f'+i,title:'F'+i,...extra}));
 const big={id:'wl-big',type:'watchlist',at:'2026-11-30T09:32:00Z',status:'success',outcome:'committed',total:900,added:films(100),addedCount:250,removed:[...films(40,{rating:4}),...films(60)],removedCount:150};
 const bigHTML=card(big);
 assert.match(bigHTML,/<p class="event-title">Добавлено 250, убрано из списка 150</);assert.equal(run('eventToastDetail('+JSON.stringify(big)+')'),'добавлено 250, убрано из списка 150');
 assert.match(bigHTML,/Добавлено · 250<\/p>/);assert.match(bigHTML,/Просмотрено · показано 40<\/p>/);assert.match(bigHTML,/Удалено · показано 60<\/p>/);
 assert.match(bigHTML,/из добавленных показано 100 из 250/);assert.match(bigHTML,/из убранных показано 100 из 150; сколько из остальных просмотрено, неизвестно/);
 // A list emptied by the resume carry is still news, never «Состав без изменений».
 for(const outcome of ['committed','no_change']){
  const empty={...big,outcome,status:outcome==='no_change'?'noop':'success',added:[],removed:[]},html=card(empty);
  assert.match(html,/<p class="event-title">Добавлено 250, убрано из списка 150</);assert.match(html,/показано 0 из 250/);assert.doesNotMatch(html,/Состав без изменений/);
 }
 assert.doesNotMatch(card({...big,added:films(1),addedCount:1,removed:films(1),removedCount:1}),/Список неполный|показано/);
 const quiet=card({id:'wl-same',type:'watchlist',at:'2026-11-30T09:32:00Z',status:'noop',outcome:'no_change',total:0,added:[],removed:[]});
 assert.match(quiet,/Всего в списке 0/);assert.match(quiet,/Состав без изменений/);
 const unknownTotal=card({id:'wl-n',type:'watchlist',at:'2026-11-30T09:32:00Z',status:'success',outcome:'committed',total:null,added:[{id:'a',title:'A'}],removed:[]});
 assert.match(unknownTotal,/Всего в списке: неизвестно/);assert.doesNotMatch(unknownTotal,/null|Состав без изменений/);
 const legacy=card({id:'wl-old',type:'watchlist',at:'2026-11-20T10:00:00Z',total:3,baseline:false,added:[],removed:[]});
 assert.match(legacy,/Всего в списке 3/);assert.match(legacy,/Состав без изменений/);assert.match(legacy,/event-status-success/);
 const raw=card({id:'wl-raw',type:'watchlist',at:'2026-11-30T09:32:00Z',status:'error',outcome:'error',reason:'<script>alert(1)</script>',total:null,added:[],removed:[]});
 assert.match(raw,/Причина не из известного списка/);assert.doesNotMatch(raw,/script|alert/);
 const stopped=card({id:'wl-stop',type:'watchlist',at:'2026-11-30T09:32:00Z',status:'error',outcome:'interrupted',reason:'step_cap',total:null,added:[],removed:[]});
 assert.match(stopped,/Обновление watchlist прервано/);assert.match(stopped,/Исчерпан лимит шагов/);assert.match(stopped,/event-status-interrupted/);
 assert.equal(run("eventToastDetail("+JSON.stringify(failed)+")"),'Не завершена обработка предыдущего обновления');
 assert.equal(run("watchlistEventTitle("+JSON.stringify(failed)+")"),'Не удалось обновить watchlist');
 assert.equal(run("eventToastDetail({type:'watchlist',outcome:'no_change',status:'noop',added:[],removed:[]})"),'состав без изменений');
 const oneSided=card({id:'wl-one',type:'watchlist',at:'2026-11-30T09:32:00Z',total:3,added:[]});
 assert.doesNotMatch(oneSided,/Состав без изменений/);
 assert.equal(run("eventToastDetail({type:'watchlist',added:[]})"),'');
 assert.equal(run("eventToastDetail({type:'watchlist',removed:[{id:'a'}]})"),'удалено 1');
 assert.equal(run("eventToastDetail({type:'watchlist',outcome:'no_change',status:'noop'})"),'состав без изменений');
 const inherited=card({id:'wl-inh',type:'watchlist',at:'2026-11-30T09:32:00Z',status:'error',outcome:'error',reason:'toString',added:[],removed:[]});
 assert.match(inherited,/Причина не из известного списка/);assert.doesNotMatch(inherited,/function/);
 const nulled=card({id:'wl-null',type:'watchlist',at:'2026-11-30T09:32:00Z',outcome:null,status:null,added:[],removed:[]});
 assert.doesNotMatch(nulled,/event-status-success|Состав без изменений/);
}
// AIR-1108: one card for every event; the EPG horizon comes from the report's shows and is omitted when the stored event has none.
{
 const worker=fs.readFileSync('src/worker.js','utf8');
 const horizon=vm.runInNewContext('('+worker.match(/^function epgHorizonFields\(report\)\{[\s\S]*?^\}/m)[0]+')',{Date,Number,Math,Infinity});
 const at=s=>Date.parse(s);
 const fields=horizon({films:[{shows:[{start:at('2026-12-23T20:00:00Z'),end:at('2026-12-23T22:00:00Z')}]},{shows:[{start:at('2026-12-21T10:00:00Z')},{start:at('2026-12-31T18:00:00Z'),end:at('2026-12-31T20:00:00Z')}]}]});
 assert.equal(fields.programmeFrom,'2026-12-21T10:00:00.000Z');assert.equal(fields.programmeTo,'2026-12-31T20:00:00.000Z');
 assert.equal(Object.keys(horizon({films:[{shows:[]},{}]})).length,0,'no shows, no horizon');
 const feed=horizon({stats:{epgStart:at('2026-12-18T00:00:00Z'),epgEnd:at('2027-01-03T12:00:00Z')},films:[{shows:[{start:at('2026-12-23T20:00:00Z')}]}]});
 assert.equal(feed.programmeFrom+' '+feed.programmeTo,'2026-12-18T00:00:00.000Z 2027-01-03T12:00:00.000Z','the whole feed wins over the matched films');
 assert.equal(horizon({stats:{epgStart:null,epgEnd:null},films:[{shows:[{start:at('2026-12-23T20:00:00Z')}]}]}).programmeFrom,'2026-12-23T20:00:00.000Z');
 const found=card=>{ctx.ev={id:'d',type:'discovery',kind:'hour',at:'2026-12-20T10:00:00Z',checked:5,added:2,remaining:3,...card};return run('eventHTML(ev)');};
 for(const status of ['running','failed','waiting','interrupted','idle'])assert.match(found({status}),/<p class="event-title">Найдено 2 новых фильма<\/p>/,'finds are the headline: '+status);
 assert.match(found({status:'failed'}),/<p class="event-title">[^<]*<\/p><p class="event-line">Discovery остановлен после повторных ошибок<\/p><p class="event-line">Разобрано 5 наблюдений, в очереди 3<\/p>/);
 const producer=over=>{ctx.ev={id:'c',type:'canonical_producer',at:'2026-12-20T10:00:00Z',chain:{},...over};return run('eventHTML(ev)');};
 assert.match(producer({outcome:'passed',passNo:2,applied:1}),/Счётчики включают более ранние проходы этого поколения/);
 assert.doesNotMatch(producer({outcome:'passed',passNo:1,applied:1}),/более ранние проходы/);
 assert.match(producer({outcome:'passed',applied:0,resumed:true}),/<p class="event-title">Обновление каталога продолжилось и завершено, изменений нет<\/p>/);
 assert.match(producer({outcome:'passed',applied:0}),/<p class="event-title">Изменений в каталоге нет<\/p>/,'a stored Event without the field reads as before');
 assert.match(producer({outcome:'passed',applied:2,resumed:true}),/<p class="event-title">Обновлено 2 записи каталога<\/p><p class="event-line">Запуск останавливался и затем завершился<\/p>/);
 assert.doesNotMatch(producer({outcome:'passed',applied:2}),/останавливался/);
 assert.match(producer({outcome:'superseded'}),/работу продолжит цепочка новой программы/);
 assert.match(producer({outcome:'repaired',coverageOpen:2}),/не означает, что весь каталог актуален/);
 assert.match(producer({outcome:'stopped',recovery:'eligible'}),/об итоге придёт отдельное сообщение\. Если раньше выйдет новая программа, он не продолжится и сообщения не будет/);
 const card=event=>{ctx.ev=event;return run('eventHTML(ev)');};
 const epg={id:'h',type:'epg',at:'2026-12-20T10:00:00Z',films:21,archive:2,future:3,broadcasts:40};
 const html=card({...epg,...fields});
 assert.match(html,/<p class="event-title">21 фильм из watchlist в программе<\/p><p class="event-line">Программа с 21 по 31 декабря<\/p><p class="event-line">2 в архиве · 3 в ближайшие сутки<\/p>/);
 for(const bad of [{},{programmeFrom:'x',programmeTo:fields.programmeTo},{programmeFrom:fields.programmeTo,programmeTo:fields.programmeFrom}])assert.doesNotMatch(card({...epg,...bad}),/Программа с|Программа на/,'no invented horizon');
 assert.match(card({...epg,films:null,archive:'2',future:-1}),/Число фильмов в программе неизвестно[\s\S]*неизвестно в архиве · неизвестно в ближайшие сутки/,'unknown is not zero');
 const rated=card({id:'r',type:'ratings',at:'2026-12-20T10:00:00Z',state:'finished',details:{updated:[{id:'a',title:'<b>A</b>',year:2000,from:3,rating:4.5},{id:'n',title:'B',year:2001,from:null,rating:4}]}});
 assert.match(rated,/3 → 4,5 ★/);assert.doesNotMatch(rated,/<b>|→ 4 ★/,'escaped, and no invented old rating');
}
console.log('events-result-status: ok');
// AIR-1108: the channel-policy paragraphs inside the EPG «Подробности» are event notes.
{
 ctx.ev={id:'cp',type:'epg',at:'2026-12-20T10:00:00Z',films:1,archive:0,future:0,broadcasts:1,channels:{total:2},policy:{mode:'degraded'},warning:{code:'channel_policy_degraded'}};
 const html=run('eventHTML(ev)');
 assert.match(html,/<p class="event-note">Внимание: политика каналов не применена/);assert.match(html,/<p class="event-note">Политика каналов: не применена/);assert.doesNotMatch(html,/<p>/);
}
