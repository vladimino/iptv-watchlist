// AIR-1055 (ADR 0248 E5f): the `availability` section of the typed Film read by `film.id` against the storage-key statement it replaced, on the same database. Every case where a showing that was
// served before is not served now, or the reverse, is listed here with its coverage. Through the REAL built Worker over the full migration chain; synthetic data only, no network, no R2.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as L from './prediction-p17e-bundle-lib.mjs';
import {markerSql} from './personal-facts-support.mjs';
import {d1Standin} from './d1-standin.mjs';

const {q, AT, sqlite} = L;
const HOUR = 3600000, now = Date.now();
const bundle = L.loadBundle('dormant');

// ---- the reference: the statement the page ran before the switch (verbatim: the pinned run, its ADR 0267 carry run, rows found by storage key) ----
const PICK = "SELECT CASE WHEN (SELECT discovery_replayed_at FROM published_epg_generation WHERE programme_run_id=a.programme_run_id) IS NOT NULL THEN NULL ELSE (SELECT g.programme_run_id FROM published_epg_generation g WHERE g.discovery_replayed_at IS NOT NULL AND (g.created_at,g.programme_run_id)<(SELECT created_at,programme_run_id FROM published_epg_generation WHERE programme_run_id=a.programme_run_id) ORDER BY g.created_at DESC,g.programme_run_id DESC LIMIT 1) END AS carry";
const RUN = '(SELECT run FROM pin)', CARRY = '(SELECT carry FROM pin)';
const PREVIOUS_SQL = 'SELECT marker,shows FROM (WITH pin AS MATERIALIZED (SELECT a.mode AS mode,a.cutover AS cutover,a.generation AS generation,a.programme_run_id AS run,(' + PICK + ') AS carry FROM published_epg_authority a WHERE a.id=1) '
  + "SELECT (SELECT json_object('mode',mode,'cutover',cutover,'generation',generation,'run',run) FROM pin) AS marker,"
  + '(SELECT json_group_array(json_array(run,channel_id,channel,start_ms,end_ms)) FROM (SELECT s.programme_run_id AS run,s.channel_id,s.channel,s.start_ms,s.end_ms FROM published_epg_show s WHERE s.film_id IN (SELECT value FROM json_each(?)) AND '
  + `s.programme_run_id IN (${RUN},${CARRY}) AND (s.programme_run_id=${RUN} OR (substr(s.film_id,1,5)='tmdb_' AND NOT EXISTS (SELECT 1 FROM published_epg_show o INDEXED BY published_epg_show_by_generation WHERE o.programme_run_id=${RUN} AND o.start_ms=s.start_ms AND o.channel_id=s.channel_id) AND s.film_id NOT IN (SELECT film_id FROM published_epg_member WHERE programme_run_id=${RUN}) AND NOT EXISTS (SELECT 1 FROM film_external_id tmdb CROSS JOIN film_external_id lid ON lid.film_id=tmdb.film_id AND lid.scheme='letterboxd' AND lid.trusted=1 AND lid.conflicting=0 CROSS JOIN published_epg_member m ON m.programme_run_id=${RUN} AND m.kind IN ('programme','watchlist') AND m.film_id=lid.value WHERE tmdb.scheme='tmdb' AND tmdb.trusted=1 AND tmdb.conflicting=0 AND tmdb.value=substr(s.film_id,6) AND s.film_id='tmdb_'||tmdb.value)))`
  + ` AND (s.programme_run_id=${RUN} OR s.basis='discovery') ORDER BY s.start_ms,s.channel_id,s.film_id LIMIT ?)) AS shows)`;

const ID = 'film:tmdb:5';
const slot = show => show.channelId + '@' + Math.round((show.start - now) / HOUR);
function previous(file, storageIds) {
  const [row] = d1Standin(file).sql(PREVIOUS_SQL.replace('?', q(JSON.stringify(storageIds))).replace('LIMIT ?', 'LIMIT 101'));
  return [...new Set(JSON.parse(row.shows).slice(0, 100).map(([, channelId, , start]) => slot({channelId, start})))];
}
async function read(file, segment = ID) {
  const wrapped = L.envOf(file), original = console.log;
  console.log = () => {};
  try {
    const response = await bundle.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/film-id/' + segment + '?sections=availability'), wrapped.env, {waitUntil() {}});
    const body = await response.json();
    return {http: response.status, body, section: body.sections?.availability};
  } finally { console.log = original; }
}
// A showing as the writers store it. `lid`/`tmdb` are the typed source references, `film` the bound Film; `null` is what a writer could not prove.
const refs = key => key.startsWith('tmdb_') ? {tmdb: key.slice(5), lid: null} : {lid: key, tmdb: null};
function show(file, key, hours, {channel = 'ch1', run = 'run-1', basis = 'programme', film = ID, lid = refs(key).lid, tmdb = refs(key).tmdb, end = true} = {}) {
  const start = now + hours * HOUR;
  sqlite(file, `INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id) VALUES (${q(run)},${q(key)},${q(channel)},${start},${end ? start + 2 * HOUR : 'NULL'},'Channel','T',${q(basis)},NULL,${q(lid)},${q(tmdb)},${q(film)});`);
}
function world(claims = [['tmdb', '5'], ['letterboxd', 'l5']], id = ID) {
  const file = L.blank();
  L.film(file, id, claims);
  sqlite(file, markerSql('A'));
  return file;
}
const KEYS = ['l5', 'tmdb_5'];
// old: the slots the previous statement served; new: the slots served now, with the section's state and coverage.
async function compare(file, {old, now: served, state = 'present', coverage = 'known_only', reason, reasons, keys = KEYS, segment = ID}, label) {
  const before = previous(file, keys), {http, section} = await read(file, segment);
  assert.equal(http, 200, label);
  assert.deepEqual(before, old, label + ': previous');
  assert.deepEqual(section.shows.map(slot), served, label + ': now');
  assert.deepEqual([section.state, section.coverage, section.coverageReasons], [state, coverage, reasons], label);
  if (reason !== undefined) assert.equal(section.reason, reason, label);
  return section;
}

// ---- 1. Parity on bound data: both keys, ties, an unknown end, one broadcast under two keys, another run, another Film ----
{
  const file = world();
  L.film(file, 'film:other', [['letterboxd', 'x']]);
  show(file, 'l5', -5, {channel: 'b'});
  show(file, 'tmdb_5', -5, {channel: 'a', basis: 'discovery'});
  show(file, 'tmdb_5', -5, {channel: 'b'});
  show(file, 'l5', 3, {end: false});
  show(file, 'x', -5, {channel: 'z', film: 'film:other'});
  sqlite(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run-9','published',${q(AT)},'${'f'.repeat(64)}','2026-11-26T10:00:00.000Z');`);
  show(file, 'l5', 7, {run: 'run-9'});
  const slots = ['a@-5', 'b@-5', 'ch1@3'];
  const section = await compare(file, {old: slots, now: slots}, 'bound');
  assert.deepEqual([section.programmeRunId, section.generation, section.carryRunId, section.lifecycle.nextStart], ['run-1', 1, undefined, now + 3 * HOUR]);
  for (const key of ['canonicalFilmId', 'sourceLid', 'sourceTmdb', 'programmeRunId', 'filmId', 'basis']) assert.ok(!(key in section.shows[0]), key);
}

// ---- 2. Carry-over (ADR 0267): the same rows while the pinned run has not replayed ----
{
  const file = world();
  L.film(file, 'film:other', [['letterboxd', 'x']]);
  sqlite(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('run-0','published','2026-11-24T10:00:00.000Z','${'e'.repeat(64)}','2026-11-24T10:00:00.000Z','2026-11-24T11:00:00.000Z');`);
  show(file, 'tmdb_5', 4, {run: 'run-0', basis: 'discovery', channel: 'free'});
  show(file, 'tmdb_5', 5, {run: 'run-0', basis: 'discovery', channel: 'taken'});
  show(file, 'x', 5, {channel: 'taken', film: 'film:other'});
  show(file, 'l5', 6, {run: 'run-0', basis: 'discovery', channel: 'member'});
  show(file, 'tmdb_5', 8, {run: 'run-0', channel: 'programme'});
  show(file, 'l5', 2);
  const carried = await compare(file, {old: ['ch1@2', 'free@4'], now: ['ch1@2', 'free@4']}, 'carry');
  assert.equal(carried.carryRunId, 'run-0');
  // A carried row that no writer bound is withheld and named, as a pinned one is.
  sqlite(file, "UPDATE published_epg_show SET canonical_film_id=NULL WHERE programme_run_id='run-0' AND channel_id='free';");
  await compare(file, {old: ['ch1@2', 'free@4'], now: ['ch1@2'], state: 'partial', coverage: 'incomplete', reason: 'unbound_rows', reasons: ['unbound_rows']}, 'unbound carried row');
  sqlite(file, `UPDATE published_epg_generation SET discovery_replayed_at=${q(AT)} WHERE programme_run_id='run-1';`);
  await compare(file, {old: ['ch1@2'], now: ['ch1@2']}, 'replayed');
}

// ---- 3. Served before, withheld now. In each case the bound sibling stays visible. ----
const withSibling = extra => { const file = world(); L.film(file, 'film:other', [['letterboxd', 'x']]); show(file, 'l5', 1); extra(file); return file; };
const both = ['ch1@1', 'c2@2'];
const gone = (reason, over = {}) => ({old: both, now: ['ch1@1'], state: 'partial', coverage: 'incomplete', reason, reasons: [reason], ...over});
// Unbound, with a reference of this Film.
await compare(withSibling(file => show(file, 'tmdb_5', 2, {channel: 'c2', film: null})), gone('unbound_rows'), 'unbound');
// Unbound and without any reference (published before the references): the whole run is incomplete.
await compare(withSibling(file => show(file, 'tmdb_5', 2, {channel: 'c2', film: null, tmdb: null})), gone('reference_less_run'), 'reference-less');
// Another Film's reference-less row: nothing of this Film is lost, but its list is no longer proved complete.
await compare(withSibling(file => show(file, 'x', 9, {film: null, lid: null})), {old: ['ch1@1'], now: ['ch1@1'], state: 'partial', coverage: 'incomplete', reason: 'reference_less_run', reasons: ['reference_less_run']}, 'reference-less elsewhere');
// Stored under this Film's key but bound to another Film (a correction moved it): gone, and the coverage says nothing.
await compare(withSibling(file => show(file, 'tmdb_5', 2, {channel: 'c2', film: 'film:other'})), {old: both, now: ['ch1@1']}, 'bound elsewhere');
// Bound here with a reference the Film no longer owns.
await compare(withSibling(file => show(file, 'tmdb_5', 2, {channel: 'c2', tmdb: '999'})), gone('stale_binding'), 'stale reference');
// A vetoed pair: the ledger refutes this lid and movie, so a row naming the refuted id is not this Film's.
{
  const sha = text => crypto.createHash('sha256').update(text).digest('hex');
  const file = withSibling(f => show(f, 'tmdb_5', 2, {channel: 'c2'}));
  sqlite(file, `INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES (${[q(sha('k')), q(ID), "'letterboxd_lid'", "'l5'", "'same_work'", "'tmdb_movie'", "'5'", "'refutes'", "'ratings_diary'", "'page_check'", q(sha('root')), 'NULL', 'NULL', q(AT), "'live'", "'req'", q(AT), 'NULL'].join(',')});`);
  // The veto withdraws both claims of the pair, so neither row is this Film's.
  await compare(file, {old: both, now: [], state: 'partial', coverage: 'incomplete', reason: 'stale_binding', reasons: ['stale_binding']}, 'vetoed pair');
}
// A redirect ancestry deeper than the reader walks: every row is withheld.
{
  const file = world();
  show(file, 'l5', 1);
  let to = ID;
  for (let i = 1; i <= 12; i++) { L.film(file, 'film:old' + i); sqlite(file, `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old${i}',${q(to)},${q(AT)});`); to = 'film:old' + i; }
  await compare(file, {old: ['ch1@1'], now: [], state: 'partial', coverage: 'incomplete', reason: 'identity_fanout', reasons: ['identity_fanout']}, 'fan-out');
}

// ---- 4. Served now, not before: rows bound to this Film (or to a Film merged into it) under a key that is not one of its claims ----
{
  const file = world();
  show(file, 'l5', 1);
  show(file, 'old-slug', 2, {channel: 'c2', lid: 'l5'});
  L.film(file, 'film:merged');
  sqlite(file, `INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:merged',${q(ID)},${q(AT)});`);
  show(file, 'tmdb_77', 3, {channel: 'c3', film: 'film:merged', tmdb: '5'});
  await compare(file, {old: ['ch1@1'], now: ['ch1@1', 'c2@2', 'c3@3']}, 'bound under another key');
}

// ---- 5. Unchanged states ----
{
  const tv = world([['tmdb_tv', '9']], 'film:tv:9');
  const {section} = await read(tv, 'film:tv:9');
  assert.deepEqual([section.state, section.reason, section.shows, section.lifecycle], ['unknown', 'no_verified_alias', [], null]);
  const held = world();
  sqlite(held, "UPDATE published_epg_authority SET cutover='held' WHERE id=1;");
  assert.equal((await read(held)).section.reason, 'published_epg_unavailable');
  const unpinned = world();
  sqlite(unpinned, 'UPDATE published_epg_authority SET programme_run_id=NULL WHERE id=1;');
  assert.equal((await read(unpinned)).section.reason, 'no_published_generation');
  // More movie ids than the resolver keeps: the list stays partial under its own reason.
  const many = world([['letterboxd', 'l5'], ...Array.from({length: 10}, (_, i) => ['tmdb', String(100 + i)])]);
  show(many, 'l5', 1);
  const section2 = (await read(many)).section;
  assert.deepEqual([section2.state, section2.reason, section2.shows.map(slot)], ['partial', 'alias_overflow', ['ch1@1']]);
}
console.log('film-page-availability: ok');
