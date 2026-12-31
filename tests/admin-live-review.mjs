// AIR-1027: the title review subject by point read over the real migration chain: membership of the current published run, the persisted title options, the POST over the same
// record (write, conflict, replay, readback), a GET that writes nothing, and reads that never touch the programme document, object storage or credits.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {context, env, file, get, counters, sqlite, T} from './support/admin-canonical-fixture.mjs';

for (const source of ['src/domain/film-title-review.js', 'src/admin/owner-reviews.js', 'src/admin/film-title-route.js']) vm.runInContext(fs.readFileSync(source, 'utf8'), context);
const rowStats = {read: 0, written: 0}, statements = [];
const db = d1Standin(file, {rowStats});
const prepare = db.prepare.bind(db);
db.prepare = sql => { statements.push(sql); return prepare(sql); };
env.DB = db;
const ORIGIN = 'https://example.test';
const post = async (storedId, command) => {
  const url = new URL(ORIGIN + '/api/admin/films/' + encodeURIComponent(storedId) + '/title-review');
  const request = new Request(url, {method: 'POST', headers: {'Content-Type': 'application/json', Origin: ORIGIN, 'Cf-Access-Jwt-Assertion': 'owner', 'X-IPTV-Admin-Action': 'film_title_review'}, body: JSON.stringify(command)});
  const response = await vm.runInContext('filmTitleReviewRoute', context)(request, env, url);
  return {status: response.status, body: await response.json()};
};
const card_of = async id => (await get('/api/admin/film-id/' + encodeURIComponent(id))).body.review;
const card = async (query = '') => (await get('/api/admin/film-id/' + encodeURIComponent('film:m1') + query)).body.review;
sqlite(file, `INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ('film:m1','title','Схватка','{"source":"programme"}'),('film:m1','title','Heat','{"source":"epg"}'),('film:m1','letterboxd_short_code','zz9',NULL);`);

// stored conflicts of automatic sources only (ADR 0273 amendment 2), next to one that displaced the owner's value
sqlite(file, `INSERT INTO localization_conflict (id,entity_kind,entity_id,value,source,authority,reason,at) VALUES ('k-auto','film','film:m1','Автоматическое','tmdb','automatic','unresolved','${T}'),('k-human','film','film:m1','Старое владельца','tmdb','owner','owner_kept','${T}');`);

// ---- the record: persisted options only, no programme document, no credit read, no write -----------------------------------------------------------------------------------------
statements.length = 0; rowStats.written = 0;
let review = await card('?pin=2%7Cold');
assert.equal(review.state, 'member', 'a pin of an older tab is ignored');
const item = review.item;
assert.equal(item.storedId, 'heatlid');
assert.equal(item.id, 'film:heatlid');
assert.equal(item.preferred, 'Жара');
assert.deepEqual(item.localizationConflicts.map(conflict => conflict.value), ['Старое владельца'], 'a stored conflict of automatic sources is not a conflict of the record');
const values = item.titleReview.options.map(option => option.value);
assert.deepEqual([...values].sort(), ['Heat', 'Жара', 'Схватка'].sort(), 'effective, original and the stored title rows; an alias of another kind is not a title variant');
assert.equal(item.titleReview.options.find(option => option.value === 'Схватка').provenance?.source, 'programme');
// the detail verdict around it reads credits for its own sections; the record itself does not
const beforeRecord = statements.length;
assert.equal((await vm.runInContext('adminReviewSubject', context)(env, {filmId: 'film:m1'})).state, 'member');
assert.ok(statements.length > beforeRecord);
assert.equal(statements.slice(beforeRecord).some(sql => /credit/i.test(sql)), false, 'a review record reads no credits');
assert.equal(statements.some(sql => /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql)), false, 'a card read writes nothing');
assert.equal(rowStats.written, 0);
assert.equal(counters.snapshot, 0, 'the snapshot is never loaded');

// a member of an older run does not count
sqlite(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run-0','published','${T}','z','${T}');INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run-0','programme',0,'tmdb_949');`);
assert.equal((await card()).state, 'member');
// two members of one Film and no owner entry yet: no key is chosen
sqlite(file, "INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run-1','programme',1,'tmdb_949')");
assert.equal((await card()).reason, 'ambiguous_review_subject');
const two = await post('heatlid', {filmId: item.id, requestId: 'req-two', mode: 'alias', value: 'Схватка', expectedVersion: item.titleReview.version});
assert.equal(two.status, 409);
assert.equal(two.body.reason, 'ambiguous_review_subject');
sqlite(file, "DELETE FROM published_epg_member WHERE film_id='tmdb_949'");

// ---- the write, its readback, the replay and the conflict -------------------------------------------------------------------------------------------------------------------------
const command = {filmId: item.id, requestId: 'req-1', mode: 'alias', value: 'Схватка', expectedVersion: item.titleReview.version};
const written = await post('heatlid', command);
assert.equal(written.status, 200, JSON.stringify(written.body));
assert.equal(written.body.changed, true);
assert.equal(written.body.readback, true);
assert.equal(written.body.titleReview.preferred.value, 'Схватка');
assert.equal(written.body.titleReview.preferred.authority, 'owner');
review = await card();
assert.equal(review.item.preferred, 'Схватка');
assert.equal(review.item.titleReview.version, written.body.version, 'the next card read carries the version the write returned');
assert.equal(review.item.titleReview.reviews.length, 1);
const stored = JSON.stringify((await vm.runInContext('adminLoadReviews', context)(env)).body.films.heatlid.localizationConflicts);
assert.equal(stored.includes('Старое владельца'), true, 'the human conflict is kept in the owner review');
assert.equal(stored.includes('Автоматическое'), false, 'an automatic stored conflict is not copied into the owner review');
const replay = await post('heatlid', command);
assert.equal(replay.status, 200, JSON.stringify(replay.body));
assert.equal(replay.body.idempotent, true);
assert.equal(replay.body.changed, false);
const stale = await post('heatlid', {...command, requestId: 'req-2', value: 'Heat'});
assert.equal(stale.status, 409);
assert.equal(stale.body.reason, 'version_conflict');
const second = await post('heatlid', {...command, requestId: 'req-3', value: 'Жара', expectedVersion: written.body.version});
assert.equal(second.status, 200, JSON.stringify(second.body));
assert.equal(second.body.titleReview.preferred.value, 'Жара', 'a variant stored by the first review stays selectable');

const sqliteRows = text => { const out = sqliteSync(['-json', '-bail', file], {input: text + ';', encoding: 'utf8'}); assert.equal(out.status, 0, out.stderr); return JSON.parse(out.stdout.trim() || '[]'); };
// ---- an imported title that arrives AFTER the owner's (ADR 0296 amendment): the owner's stays, the imported one is listed to choose from -------------------------------------------
{
  for (const source of ['src/admin/person-owner-view.js']) vm.runInContext(fs.readFileSync(source, 'utf8'), context);
  const P = await import('../src/film-localization-projection.js');
  const before = await card();
  const sources = [{source: 'tmdb', value: 'Жара из TMDB', sourceVersion: 'v1', provenance: null, observedAt: '2027-01-01T00:00:00.000Z'}];
  const revision = Number(JSON.parse(JSON.stringify(sqliteRows("SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:m1'),0) AS r")))[0].r);
  const written = await P.writeFilmLocalizationProjection(env, {id: 'film:m1', expectedRevision: revision, at: '2027-01-01T00:00:00.000Z', requestId: 'arrives-later', sources, inputs: await P.readProjectionInputs(env, 'film:m1', sources)});
  assert.equal(written.written, true, JSON.stringify(written));
  const answer = await card();
  assert.ok(answer.item, JSON.stringify(answer));
  const after = answer.item;
  assert.equal(after.preferred, before.item.preferred, 'the owner title stays the main one');
  const option = after.titleReview.options.find(item => item.value === 'Жара из TMDB');
  assert.deepEqual([option.preferred, option.provenance.imported], [false, 'tmdb']);
  // another write of the owner does not take the source's title into the owner's record
  const added = await post('heatlid', {filmId: after.id, requestId: 'req-own', mode: 'manual', value: 'Мой вариант', expectedVersion: after.titleReview.version, effect: 'add_alias'});
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const stored = JSON.stringify((await vm.runInContext('adminLoadReviews', context)(env)).body.films.heatlid);
  assert.ok(stored.includes('Мой вариант'));
  assert.ok(!stored.includes('Жара из TMDB') && !stored.includes('importedOnly'), stored);
  after.titleReview.version = (await card()).item.titleReview.version;
  const chosen = await post('heatlid', {filmId: after.id, requestId: 'req-switch', mode: 'manual', value: 'Жара из TMDB', expectedVersion: after.titleReview.version, effect: 'promote'});
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  const switched = (await card()).item;
  assert.equal(switched.preferred, 'Жара из TMDB');
  assert.ok(switched.titleReview.options.some(item => item.value === before.item.preferred && item.provenance?.previousPreferred), 'the previous title stays to switch back to');
  const back = await post('heatlid', {filmId: after.id, requestId: 'req-switch-back', mode: 'manual', value: before.item.preferred, expectedVersion: switched.titleReview.version, effect: 'promote'});
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal((await card()).item.preferred, before.item.preferred);
}

// ---- membership -------------------------------------------------------------------------------------------------------------------------------------------------------------------
// AIR-1122: a Film outside the programme is reviewed too, under the key of its own claim
const free = (await card_of('film:n1'));
assert.equal(free.state, 'member', JSON.stringify(free));
const freed = await post(free.item.storedId, {filmId: free.item.id, requestId: 'req-n1', mode: 'manual', value: 'Свободный', expectedVersion: free.item.titleReview.version});
assert.equal(freed.status, 200, JSON.stringify(freed.body));
assert.equal((await card_of('film:n1')).item.preferred, 'Свободный');
const outsider = await post('tmdb_999999', {filmId: 'film:tmdb_999999', requestId: 'req-4', mode: 'manual', value: 'Нет', expectedVersion: 'x'});
assert.equal(outsider.status, 404);
assert.equal(outsider.body.reason, 'missing_film');
sqlite(file, "INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run-1','programme',1,'tmdb_949')");
assert.equal((await card()).item.storedId, 'heatlid', 'with an owner entry, two members of one Film still name that one entry');
sqlite(file, "DELETE FROM published_epg_member WHERE film_id='tmdb_949'");
// a member of an older run is not a member; the Film stays reviewable under the key its owner entry already has
sqlite(file, `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('run-2','published','${T}','y','${T}');UPDATE published_epg_authority SET programme_run_id='run-2',generation=2 WHERE id=1;`);
assert.equal((await card()).item.storedId, 'heatlid');
// it comes back to the programme under another key: the same entry is edited, never a second one
sqlite(file, "INSERT INTO published_epg_member (programme_run_id,kind,ordinal,film_id) VALUES ('run-2','programme',0,'tmdb_949')");
const again = await card();
assert.equal(again.item.storedId, 'heatlid', 'the existing owner entry is reused');
assert.equal((await post('tmdb_949', {...command, requestId: 'req-6'})).status, 404, 'a second entry under the programme key is refused');
// ---- removing a variant the owner added: only that one, from the card, the stored entry and the `film_alias` row ---------------------------------------------------------------------------
const variantRows = async value => Number((await db.prepare(`SELECT COUNT(*) AS n FROM film_alias WHERE kind='owner_title' AND value='${value}'`).first()).n);
let now = (await card()).item;
const added = await post('heatlid', {filmId: now.id, requestId: 'req-add', mode: 'manual', effect: 'add_alias', value: 'Опечтка', expectedVersion: now.titleReview.version});
assert.equal(added.status, 200, JSON.stringify(added.body));
assert.equal(await variantRows('Опечтка'), 1);
now = (await card()).item;
const drop = (requestId, value, version) => post('heatlid', {filmId: now.id, requestId, mode: 'alias', effect: 'remove_alias', value, expectedVersion: version});
const automatic = await drop('req-auto', 'Heat', now.titleReview.version);
assert.deepEqual([automatic.status, automatic.body.reason], [400, 'not_owner_variant'], 'an automatic title is not removed here');
const removed = await drop('req-del', 'Опечтка', now.titleReview.version);
assert.equal(removed.status, 200, JSON.stringify(removed.body));
assert.equal(removed.body.changed, true);
assert.equal(await variantRows('Опечтка'), 0, 'catalogue search and the Film page read this row');
now = (await card()).item;
assert.equal(now.preferred, 'Жара', 'the title is untouched');
assert.equal(now.titleReview.options.some(option => option.value === 'Опечтка'), false);
assert.equal(now.titleReview.reviews.at(-1).effect, 'alias_removed');
assert.equal((await drop('req-del', 'Опечтка', 'old')).body.idempotent, true, 'the same command repeated is one removal');

// ---- AIR-1160: the owner's main title is edited and removed, also when it is the only Russian one; a title another one replaced too ---------------------------------------------------------
{
  const only = async () => (await card_of('film:n1')).item;
  let n1 = await only();
  const send = (requestId, fields) => post(n1.storedId, {filmId: n1.id, requestId, mode: 'manual', expectedVersion: n1.titleReview.version, ...fields});
  const edited = await send('n1-edit', {effect: 'promote', value: 'тест', replaces: 'Свободный'});
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  n1 = await only();
  assert.equal(n1.preferred, 'тест');
  assert.equal(n1.titleReview.options.some(option => option.value === 'Свободный'), false, 'an edit leaves no copy of the old text');
  assert.equal(n1.titleReview.reviews.at(-1).replaces, 'Свободный');
  assert.equal((await send('n1-edit', {effect: 'promote', value: 'тест', replaces: 'Свободный', expectedVersion: 'old'})).body.idempotent, true);
  assert.equal((await send('n1-edit', {effect: 'promote', value: 'тест'})).body.reason, 'request_id_reused');
  // a second title replaces «тест» as main: the old one stays, and it is the owner's to remove
  assert.equal((await send('n1-second', {effect: 'promote', value: 'Второе'})).status, 200);
  n1 = await only();
  assert.equal((await send('n1-drop-old', {mode: 'alias', effect: 'remove_alias', value: 'тест'})).status, 200);
  n1 = await only();
  const gone = await send('n1-drop-main', {mode: 'alias', effect: 'remove_alias', value: 'Второе'});
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  n1 = await only();
  assert.notEqual(n1.titleReview.preferred.status, 'reviewed', 'the Film is back to what the sources give');
  assert.notEqual(n1.titleReview.preferred.authority, 'owner');
  assert.equal(n1.titleReview.options.some(option => ['тест', 'Второе'].includes(option.value)), false);
}

// ---- two owner entries of one Film: no key is chosen, and the card says that a repeat does not help ---------------------------------------------------------------------------------
sqlite(file, "INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) SELECT kind,'tmdb_949',payload_json,identity_link,identity_state,generation FROM owner_review_entry WHERE source_key='heatlid'");
assert.equal((await card()).reason, 'two_owner_entries');
sqlite(file, "DELETE FROM owner_review_entry WHERE source_key='tmdb_949'");

sqlite(file, "UPDATE published_epg_authority SET cutover='held' WHERE id=1");
const held = await post('heatlid', {...command, requestId: 'req-7'});
assert.equal(held.status, 503);
assert.equal(held.body.error, 'programme_unavailable');
assert.equal(counters.snapshot, 0);
console.log('admin-live-review: ok');
