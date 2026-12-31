// AIR-896: the DORMANT concrete admission provider (src/film-prediction-admission-provider.js) on the real migrated schema (prefix through 0083) and the real P5 planner. L0, reads only.
// Fixtures that do not depend on an owner schema choice: structural eligibility (trusted claim, lid-only, conflicting, untrusted, redirected, retired, restored), typed unknown eligibility with no policy relation,
// a policy relation labelled as an ASSUMED owner shape (a fixture table, not a schema), the nullable admission clock (unknown by default; known only through a route discriminator; 0 to 1 attach, late settlement,
// pair dedup, merge survivor), one row per Film, indexed plans, and the planner keyset over the provider.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {planOf} from './film-discovery-order-reader-lib.mjs';
import * as S from '../src/film-prediction-selection.js';
import {DISCOVERY_ORDER_EXPR} from '../src/film-discovery-order.js';
import {policyExcludedPresentedFilm} from '../src/presented-film-policy.js';
import {admissionProvider, admissionClockSql, canonicalPolicyRelation} from '../src/film-prediction-admission-provider.js';

const file = migrated(83);
sql(file, 'CREATE TABLE film_removed (film_id TEXT)'); // ADR 0311: production has the view over this prefix
const triggers = sql(file, "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='canonical_write_receipt'").map(row => row.name);
for (const name of triggers) sql(file, `DROP TRIGGER ${name}`); // fixture only: applied rows are inserted directly
const film = (id, at) => sql(file, `INSERT INTO film (id,contract_version,updated_at,discovered_at_ms) VALUES ('${id}',1,'t',${at})`);
const claim = (id, scheme, value, trusted, conflicting) => sql(file, `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${id}','${scheme}','${value}',${trusted},${conflicting},'{}')`);
const receipt = (id, key, rev0, rev1, at, origin = 'fixture_route') => sql(file, `INSERT INTO canonical_write_receipt (request_id,operation,origin,target_kind,target_id,content_digest,planned_revision,applied_revision,marker_generation,state,attempts,created_at,updated_at,settled_at) VALUES ('${key}','film_admission','${origin}','film','${id}','${'a'.repeat(64)}',${rev0},${rev1},1,'applied',1,'${at}','${at}','${at}')`);

film('film:ok', 100); claim('film:ok', 'tmdb', '1', 1, 0);
film('film:lidonly', 90);
film('film:conflict', 80); claim('film:conflict', 'tmdb', '2', 1, 0); claim('film:conflict', 'letterboxd', 'x', 0, 1);
film('film:untrusted', 70); claim('film:untrusted', 'tmdb', '3', 0, 0);
film('film:redirected', 60); claim('film:redirected', 'tmdb', '4', 1, 0); sql(file, "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:redirected','film:ok','t')");
film('film:docu', 50); claim('film:docu', 'tmdb', '5', 1, 0);
film('film:ambig', 40); claim('film:ambig', 'tmdb', '6', 1, 0);
film('film:nopolicy', 30); claim('film:nopolicy', 'tmdb', '7', 1, 0);
const retire = (id, movie, seq) => sql(file, `INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r:${id}','${id}','retire','L${movie}','${movie}','${Number(movie)+100}',json('{}'),json('{"by":"owner","at":"t","source":"s"}'),'owner_request','{}','t')`);
film('film:retired', 20); claim('film:retired', 'tmdb', '8', 1, 0); retire('film:retired', '8');
film('film:restored', 10); claim('film:restored', 'tmdb', '9', 1, 0); retire('film:restored', '9');
sql(file, "INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,supersedes_seq,payload_json,recorded_at) VALUES ('s:r','film:restored','restore','L9','9','109',json('{}'),json('{\"by\":\"owner\",\"at\":\"t\",\"source\":\"s\"}'),'owner_request',(SELECT seq FROM tmdb_retirement_decision WHERE film_id='film:restored' AND kind='retire'),'{}','t')");
// ASSUMED owner shape of the policy relation: a fixture table, not a schema.
sql(file, "CREATE TABLE policy_fixture (film_id TEXT PRIMARY KEY, policy_class TEXT NOT NULL)");
for (const [id, c] of [['film:ok', 'clear'], ['film:docu', 'documentary'], ['film:ambig', 'ambiguous'], ['film:retired', 'clear'], ['film:restored', 'clear'], ['film:redirected', 'clear']]) sql(file, `INSERT INTO policy_fixture VALUES ('${id}','${c}')`);

const run = provider => Object.fromEntries(sql(file, provider.sql).map(row => [row.film_id, row]));
const policy = {sql: 'SELECT film_id, policy_class FROM policy_fixture'};

// 1. No policy relation: structural failures are known exclusions, structurally clean Films are typed UNKNOWN (NULL, flagged), never 1.
{
  const rows = run(admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR}));
  for (const id of ['film:lidonly', 'film:conflict', 'film:untrusted', 'film:redirected', 'film:retired']) assert.deepEqual([rows[id].eligible, rows[id].eligibility_unknown], [0, 0], id);
  for (const id of ['film:ok', 'film:docu', 'film:ambig', 'film:nopolicy', 'film:restored']) assert.deepEqual([rows[id].eligible, rows[id].eligibility_unknown], [null, 1], id);
}
// 2. With the assumed policy relation: documentary excluded; clear and ambiguous eligible (no new ban); a Film missing from the relation unknown; a retired Film restored is structurally eligible.
{
  const rows = run(admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy}));
  assert.deepEqual(Object.fromEntries(Object.entries(rows).map(([id, r]) => [id, r.eligible])), {
    'film:ok': 1, 'film:lidonly': 0, 'film:conflict': 0, 'film:untrusted': 0, 'film:redirected': 0, 'film:docu': 0, 'film:ambig': 1, 'film:nopolicy': null, 'film:retired': 0, 'film:restored': 1});
  assert.equal(rows['film:nopolicy'].eligibility_unknown, 1);
  assert.equal(rows['film:docu'].eligibility_unknown, 0, 'a known exclusion is not an unknown');
  assert.equal(sql(file, `SELECT COUNT(*) AS n FROM (${admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy}).sql}) GROUP BY film_id HAVING n>1`).length, 0, 'one row per Film');
}
// 3. The admission clock: unknown for everyone by default, whatever the receipts say.
film('film:mint', 15); receipt('film:mint', 'q1', 0, 1, '2026-12-01T10:00:00.000Z');
film('film:attach', 14); receipt('film:attach', 'q2', 0, 1, '2026-12-02T10:00:00.000Z', 'other_route'); // an attach 0 to 1 is shaped like a mint
film('film:late', 13); receipt('film:late', 'q3', 0, 1, '2026-12-03T10:00:00.000Z'); receipt('film:late', 'q3b', 1, 2, '2026-12-09T10:00:00.000Z');
film('film:pair', 12); receipt('film:pair', 'q4a', 0, 1, '2026-12-04T10:00:00.000Z'); receipt('film:pair', 'q4b', 0, 1, '2026-12-04T10:00:05.000Z');
film('film:loser', 11); receipt('film:loser', 'q5', 0, 1, '2026-11-01T10:00:00.000Z');
film('film:survivor', 10.5 | 0); receipt('film:survivor', 'q6', 3, 4, '2026-12-05T10:00:00.000Z');
sql(file, "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:loser','film:survivor','t')");
{
  const rows = run(admissionClockSql());
  assert.ok(Object.values(rows).every(row => row.admitted_ms === null), 'unknown for every Film without a discriminator');
}
// 4. Known only through a route discriminator (a FIXTURE: the real discriminator is Admission's). Later settlement, attach, pair and merge are not the creation.
{
  const rows = run(admissionClockSql({discriminators: [{route: 'fixture_route', sql: "w.origin='fixture_route' AND w.planned_revision=0 AND w.applied_revision=1"}]}));
  const ms = text => Date.parse(text);
  assert.equal(rows['film:mint'].admitted_ms, ms('2026-12-01T10:00:00.000Z'));
  assert.equal(rows['film:attach'].admitted_ms, null, 'another route stays unknown');
  assert.equal(rows['film:late'].admitted_ms, ms('2026-12-03T10:00:00.000Z'), 'the first settlement, never the later one');
  assert.equal(rows['film:pair'].admitted_ms, ms('2026-12-04T10:00:00.000Z'), 'a pair of receipts gives one deterministic time');
  assert.equal(rows['film:survivor'].admitted_ms, null, 'a survivor with its own non-mint receipt does not inherit the loser time');
  assert.equal(rows['film:loser'].admitted_ms, ms('2026-11-01T10:00:00.000Z'), 'the loser keeps its own, and it is a redirect source so it is not eligible');
  assert.equal(sql(file, `SELECT COUNT(*) AS n FROM (${admissionClockSql({discriminators: [{route: 'fixture_route', sql: '1'}]}).sql}) GROUP BY film_id HAVING n>1`).length, 0);
}
// 5. Indexed plans: every correlated read is a SEARCH by Film id; no scan of a fact table.
{
  const text = admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy}).sql + " WHERE f.id='film:ok'";
  const plan = planOf(file, text).split('\n').filter(line => /SEARCH|SCAN/.test(line)).join('\n');
  assert.ok(!/SCAN (film_external_id|film_redirect|tmdb_retirement_decision)/.test(plan), plan);
  const clock = planOf(file, admissionClockSql({discriminators: [{route: 'fixture_route', sql: '1'}]}).sql + " WHERE f.id='film:ok'");
  assert.match(clock, /canonical_write_receipt_target/);
  const composed = planOf(file, admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy, discriminators: [{route: 'fixture_route', sql: '1'}]}).sql + " WHERE f.id='film:ok'");
  assert.match(composed, /canonical_write_receipt_target/);
  assert.ok(!/SCAN (film_external_id|film_redirect|tmdb_retirement_decision|canonical_write_receipt)/.test(composed), composed);
}
// 6. The real planner over the provider: keyset order equals the oracle among known-eligible Films; unknown eligibility is not selected as eligible (typed unknown is the planner's next step).
{
  const context = {now: Date.parse('2026-12-19T00:00:00Z'), profileHash: 'a'.repeat(64), profileVersion: 1, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 1};
  const verdictOf = async facts => new Map(facts.map(f => [f.filmId, {verdict: 'compatible', migration: false}]));
  const planner = S.createSelectionPlanner(d1Standin(file), {providers: {admission: admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy})}, verdictOf, pageSize: 2});
  const out = await planner.select({size: 50, context});
  const expected = sql(file, `SELECT film_id FROM (${admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy}).sql}) WHERE eligible=1 ORDER BY discovered_ms DESC, film_id`).map(row => row.film_id);
  assert.deepEqual([...out.ids].sort(), [...expected].sort(), 'the planner selects exactly the known-eligible Films');
}
// 6b. The composed admission relation carries the nullable clock; diagnostics age missing work from it, never from discovery or from the refresh need fact.
{
  const NOW = Date.parse('2026-12-19T00:00:00Z'), DAY = 86400000, HOUR = 3600000;
  const inputAt = NOW - 2 * DAY, mintAt = NOW - HOUR;
  claim('film:mint', 'tmdb', '10', 1, 0);
  sql(file, "INSERT INTO policy_fixture VALUES ('film:mint','clear')");
  sql(file, `UPDATE canonical_write_receipt SET settled_at='${new Date(mintAt).toISOString()}', created_at='${new Date(mintAt).toISOString()}', updated_at='${new Date(mintAt).toISOString()}' WHERE request_id='q1'`);
  const disc = [{route: 'fixture_route', sql: "w.origin='fixture_route' AND w.planned_revision=0 AND w.applied_revision=1"}];
  const scoped = provider => ({sql: `SELECT * FROM (${provider.sql}) WHERE film_id IN ('film:ok','film:mint')`, binds: provider.binds});
  const unknownClock = admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy, inputAvailableMs: String(inputAt)});
  const knownClock = admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy, inputAvailableMs: String(inputAt), discriminators: disc});
  assert.equal(run(unknownClock)['film:ok'].admitted_ms, null);
  assert.equal(run(unknownClock)['film:mint'].admitted_ms, null, 'without a discriminator the composed clock stays unknown');
  assert.equal(run(knownClock)['film:mint'].admitted_ms, mintAt);
  assert.equal(run(knownClock)['film:ok'].admitted_ms, null, 'a Film with no proven mint stays unknown');
  assert.equal(run(knownClock)['film:mint'].eligible, 1);
  const context = {now: NOW, profileHash: 'a'.repeat(64), profileVersion: 1, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 1};
  const verdictOf = async facts => new Map(facts.map(f => [f.filmId, {verdict: 'compatible', migration: false}]));
  const need = {sql: `SELECT 'film:ok' AS film_id, ${NOW - HOUR} AS need_arose_ms UNION ALL SELECT 'film:mint', ${NOW - HOUR}`};
  const age = async admission => (await S.createSelectionPlanner(d1Standin(file), {providers: {admission: scoped(admission), need}, verdictOf}).diagnostics(context)).categories.not_watched;
  let d = await age(unknownClock);
  assert.deepEqual([d.missing, d.unknownAge, d.oldestReadySinceMs, d.oldestAgeMs], [2, 2, null, null], 'unknown admission is never replaced by discovery, input availability or the refresh need');
  d = await age(knownClock);
  assert.deepEqual([d.missing, d.unknownAge, d.oldestAgeMs, d.oldestAgeIsLowerBound], [2, 1, HOUR, true], 'known admission ages missing work; the Film without a clock stays unknown-age');
  const before = await S.createSelectionPlanner(d1Standin(file), {providers: {admission: scoped(unknownClock)}, verdictOf, pageSize: 2}).select({size: 10, context});
  const after = await S.createSelectionPlanner(d1Standin(file), {providers: {admission: scoped(knownClock)}, verdictOf, pageSize: 2}).select({size: 10, context});
  assert.deepEqual(before.ids, after.ids, 'unknown age does not change selection');
  assert.equal(run(unknownClock)['film:ok'].eligible, run(knownClock)['film:ok'].eligible, 'unknown age does not change eligibility');
}
// 6c. The unwrapped admissionProvider SQL is the natural composition path: diagnostics must read admitted_ms without a SELECT * wrap.
{
  const NOW = Date.parse('2026-12-19T00:00:00Z'), DAY = 86400000, HOUR = 3600000;
  const inputAt = NOW - 2 * DAY;
  const disc = [{route: 'fixture_route', sql: "w.origin='fixture_route' AND w.planned_revision=0 AND w.applied_revision=1"}];
  const unknownClock = admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy, inputAvailableMs: String(inputAt)});
  const knownClock = admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy, inputAvailableMs: String(inputAt), discriminators: disc});
  const context = {now: NOW, profileHash: 'a'.repeat(64), profileVersion: 1, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 1};
  const verdictOf = async facts => new Map(facts.map(f => [f.filmId, {verdict: 'compatible', migration: false}]));
  const need = {sql: `SELECT 'film:ok' AS film_id, ${NOW - HOUR} AS need_arose_ms UNION ALL SELECT 'film:mint', ${NOW - HOUR}`};
  const diag = async (admission, extra = {}) => (await S.createSelectionPlanner(d1Standin(file), {providers: {admission, need, ...extra}, verdictOf}).diagnostics(context)).categories.not_watched;
  let d = await diag(unknownClock);
  assert.ok(d.missing >= 2, 'unwrapped unknown clock still has missing work');
  assert.deepEqual([d.unknownAge, d.oldestReadySinceMs, d.oldestAgeMs], [d.missing, null, null], 'unwrapped NULL clock stays unknown-age and is never replaced by the refresh need');
  d = await diag(knownClock);
  assert.equal(d.oldestAgeMs, HOUR, 'unwrapped known admitted_ms ages missing work');
  assert.equal(d.unknownAge, d.missing - 1, 'the unwrapped Film without a proven mint stays unknown-age even when a refresh need is present');
  d = (await S.createSelectionPlanner(d1Standin(file), {providers: {admission: knownClock}, verdictOf}).diagnostics(context)).categories.not_watched;
  assert.equal(d.oldestAgeMs, HOUR, 'unwrapped known admitted_ms ages missing work even without a need provider');
  assert.equal(d.unknownAge, d.missing - 1);
  const before = await S.createSelectionPlanner(d1Standin(file), {providers: {admission: unknownClock}, verdictOf, pageSize: 2}).select({size: 10, context});
  const after = await S.createSelectionPlanner(d1Standin(file), {providers: {admission: knownClock}, verdictOf, pageSize: 2}).select({size: 10, context});
  assert.deepEqual(before.ids, after.ids, 'unwrapped unknown age does not change selection');
  const view = Object.fromEntries((await S.createSelectionPlanner(d1Standin(file), {providers: {admission: unknownClock}, verdictOf}).inspect(['film:ok', 'film:mint'], context)).map(r => [r.filmId, r]));
  const viewKnown = Object.fromEntries((await S.createSelectionPlanner(d1Standin(file), {providers: {admission: knownClock}, verdictOf}).inspect(['film:ok', 'film:mint'], context)).map(r => [r.filmId, r]));
  assert.deepEqual([view['film:ok'].eligible, view['film:mint'].eligible, view['film:ok'].ready, view['film:mint'].ready], [viewKnown['film:ok'].eligible, viewKnown['film:mint'].eligible, viewKnown['film:ok'].ready, viewKnown['film:mint'].ready], 'unwrapped unknown age does not change eligibility or readiness');
}

// 7. Policy on CANONICAL metadata (no assumed class table): exact where decidable, typed unknown elsewhere, inspect parity, unknown is not exhausted, metadata update and merge.
{
  const q = text => text.replace(/'/g, "''");
  const canon = canonicalPolicyRelation();
  const cases = [
    ['film:c_doc', 'documentary', ['Документальный'], 'Plain', 0],
    ['film:c_docen', 'documentary english', ['Documentary', 'Drama'], 'Plain', 0],
    ['film:c_feat', 'drama', ['Драма'], 'Plain', 1],
    ['film:c_musfeat', 'music feature', ['Музыкальный', 'Драма'], 'Plain', 1],
    ['film:c_concert', 'actual concert', ['Музыкальный'], 'Queen Live at Wembley', 0],
    ['film:c_musicplain', 'music alone, plain ASCII text', ['Музыкальный'], 'Plain', 1],
    ['film:c_empty', 'empty genres, plain ASCII text', [], 'Plain', 1],
    ['film:c_upper', 'non canonical spelling', ['ДОКУМЕНТАЛЬНЫЙ'], 'Plain', null],
    ['film:c_nometa', 'no metadata row', null, 'Plain', null]];
  let at = 5;
  for (const [id, , genres, title] of cases) {
    film(id, at++); claim(id, 'tmdb', String(1000 + at), 1, 0);
    sql(file, `UPDATE film SET original_title='${q(title)}' WHERE id='${id}'`);
    if (genres) sql(file, `INSERT INTO film_metadata (film_id,schema_version,synopsis,genres_json,payload_json,updated_at) VALUES ('${id}',1,'','${q(JSON.stringify(genres))}','{}','t')`);
  }
  const provider = admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy: canon});
  const rows = run(provider);
  for (const [id, label, genres, title, want] of cases) {
    assert.equal(rows[id].eligible, want === null ? null : want, label);
    assert.equal(rows[id].eligibility_unknown, want === null ? 1 : 0, label + ' unknown flag');
    // parity: whenever SQL decides, it equals the code (documentary or concert excluded = 0)
    if (want !== null) assert.equal(policyExcludedPresentedFilm({title, original: title, aliases: [], genres, overview: ''}) ? 0 : 1, want, label + ' parity with the code');
  }
  // the code excludes the non canonical spelling: the SQL did NOT call it clear (never 1)
  assert.equal(policyExcludedPresentedFilm({title: 'Plain', original: 'Plain', aliases: [], genres: ['ДОКУМЕНТАЛЬНЫЙ'], overview: ''}), true);
  // 7b. TEXT decisions on stored title / original / alias / synopsis, parity with the code, ASCII exact and Cyrillic honest.
  {
    const text = [
      // id, genres, presented title (localization), original, aliases, synopsis, expected class (null = typed unknown)
      ['t_orig', ['Музыкальный'], null, 'Queen Live at Wembley', [], '', 'concert'],
      ['t_alias', ['Музыкальный'], null, 'Q', ['Queen: Live at Wembley'], '', 'concert'],
      ['t_syn', ['Музыкальный'], null, 'Q', [], 'A band recorded live at the arena.', 'concert'],
      ['t_loc', ['Музыкальный'], 'Queen in concert', 'Q', [], '', 'concert'],
      ['t_punct', ['Музыкальный'], null, 'Queen: Live - at Wembley', [], '', 'concert'],
      ['t_weak', ['Музыкальный'], null, 'Live', [], 'A pop story', 'clear'],
      ['t_tv_both', ['Телефильм'], null, 'Queen Live at Wembley', [], 'Filmed live at the arena', 'concert'],
      ['t_tv_one', ['Телефильм'], null, 'Queen Live at Wembley', [], 'A drama', 'clear'],
      ['t_empty_both', [], null, 'Queen Live at Wembley', [], 'Recorded live at the arena', 'concert'],
      ['t_cyr_low', ['Музыкальный'], null, 'запись концерта группы', [], '', 'concert'],
      ['t_cyr_upper', ['Музыкальный'], null, 'ЗАПИСЬ КОНЦЕРТА ГРУППЫ', [], '', null],
      ['t_cyr_plain', ['Музыкальный'], null, 'Тихий вечер', [], '', null],
      ['t_nfkc', ['Музыкальный'], null, 'Ｌｉｖｅ ａｔ Wembley', [], '', null]];
    for (const [id, genres, localized, original, aliases, synopsis] of text) {
      film('film:' + id, at++); claim('film:' + id, 'tmdb', String(2000 + at), 1, 0);
      sql(file, `UPDATE film SET original_title='${q(original)}' WHERE id='film:${id}'`);
      sql(file, `INSERT INTO film_metadata (film_id,schema_version,synopsis,genres_json,payload_json,updated_at) VALUES ('film:${id}',1,'${q(synopsis)}','${q(JSON.stringify(genres))}','{}','t')`);
      for (const [n, alias] of aliases.entries()) sql(file, `INSERT INTO film_alias (film_id,kind,value) VALUES ('film:${id}','alias${n}','${q(alias)}')`);
      if (localized) sql(file, `INSERT INTO film_dimension (film_id,dimension,status,value,updated_at) VALUES ('film:${id}','localization','reviewed','${q(localized)}','t')`);
    }
    const classes = Object.fromEntries(sql(file, `SELECT film_id, policy_class FROM (${canon.sql})`).map(row => [row.film_id, row.policy_class]));
    for (const [id, genres, localized, original, aliases, synopsis, want] of text) {
      assert.equal(classes['film:' + id], want, id);
      const code = policyExcludedPresentedFilm({title: localized || original, original, aliases, genres, overview: synopsis});
      if (want !== null) assert.equal(code, want === 'concert', id + ' parity with the code');
    }
    // the unknown ones are exactly where the code needs Unicode folding: the code excludes the upper-case and the fullwidth phrase, the SQL does not claim clear
    assert.equal(policyExcludedPresentedFilm({title: 'ЗАПИСЬ КОНЦЕРТА ГРУППЫ', original: 'ЗАПИСЬ КОНЦЕРТА ГРУППЫ', aliases: [], genres: ['Музыкальный'], overview: ''}), true);
    assert.equal(policyExcludedPresentedFilm({title: 'Ｌｉｖｅ ａｔ Wembley', original: 'Ｌｉｖｅ ａｔ Wembley', aliases: [], genres: ['Музыкальный'], overview: ''}), true);
  }
  // metadata update flips the decided class; merge: the redirected loser is structurally ineligible, the survivor is judged on its own metadata
  sql(file, "UPDATE film_metadata SET genres_json='[\"Документальный\"]' WHERE film_id='film:c_feat'");
  assert.equal(run(provider)['film:c_feat'].eligible, 0, 'a metadata update changes the class');
  sql(file, "INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:c_musfeat','film:c_doc','t')");
  assert.deepEqual([run(provider)['film:c_musfeat'].eligible, run(provider)['film:c_doc'].eligible], [0, 0]);
  // merge moves the loser's metadata onto the survivor: the survivor is judged on what it holds after the move, the loser stays out as a redirect source
  sql(file, "UPDATE film_metadata SET genres_json='[\"Драма\"]' WHERE film_id='film:c_doc'");
  assert.deepEqual([run(provider)['film:c_doc'].eligible, run(provider)['film:c_musfeat'].eligible], [1, 0], 'survivor follows its own merged metadata');
  // planner: inspect keeps unknown distinct from a known exclusion; a traversal that ends with an unknown Film is 'unknown', never 'exhausted'
  const context = {now: Date.parse('2026-12-19T00:00:00Z'), profileHash: 'a'.repeat(64), profileVersion: 1, fingerprintSchemaVersion: 1, fingerprintPromptVersion: 1, predictionPromptVersion: 1};
  const verdictOf = async facts => new Map(facts.map(f => [f.filmId, {verdict: 'compatible', migration: false}]));
  const planner = S.createSelectionPlanner(d1Standin(file), {providers: {admission: provider}, verdictOf, pageSize: 3});
  const view = Object.fromEntries((await planner.inspect(['film:c_doc', 'film:c_concert', 'film:c_upper', 'film:c_docen'], context)).map(r => [r.filmId, r]));
  assert.deepEqual([view['film:c_docen'].eligible, view['film:c_docen'].eligibilityUnknown], [false, false]);
  assert.deepEqual([view['film:c_concert'].eligible, view['film:c_concert'].eligibilityUnknown, view['film:c_concert'].ready], [false, false, false]);
  assert.deepEqual([view['film:c_upper'].eligible, view['film:c_upper'].eligibilityUnknown], [null, true]);
  const out = await planner.select({size: 500, context});
  assert.equal(out.outcome, 'unknown', 'unknown eligibility is not an exhausted selection');
  assert.ok(out.reasons.some(reason => /eligibility_unknown/.test(reason)) && out.unknownFilms.length > 0);
  // with every unknown decided away, the same traversal ends exhausted
  const decided = S.createSelectionPlanner(d1Standin(file), {providers: {admission: {sql: `SELECT film_id, discovered_ms, CASE WHEN eligible IS NULL THEN 0 ELSE eligible END AS eligible, 0 AS eligibility_unknown, model_input_ready, input_available_ms, admitted_ms FROM (${provider.sql})`, binds: []}}, verdictOf, pageSize: 3});
  assert.equal((await decided.select({size: 500, context})).outcome, 'exhausted');
}
// ADR 0311: a removed Film is a known exclusion (not selected, and its submit is refused); another Film is not affected.
film('film:gone', 5); claim('film:gone', 'tmdb', '77', 1, 0); sql(file, "INSERT INTO film_removed VALUES ('film:gone')");
{
  const rows = run(admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR}));
  assert.deepEqual([rows['film:gone'].eligible, rows['film:gone'].eligibility_unknown], [0, 0]);
  assert.equal(rows['film:ok'].eligibility_unknown, 1);
}
// Owner decision 31.12: a Film that is not released is not eligible until its release day; missing facts hold back only a Film whose year is still to come.
sql(file, 'CREATE TABLE film_release (film_id TEXT PRIMARY KEY, source TEXT, source_id TEXT, release_date TEXT, release_status TEXT, observed_at TEXT)');
{
  const thisYear = 2026, today = '2026-12-31';
  const cases = [
    // [id, date, status, year, unreleased, source_id the Film holds]
    ['future', '2027-01-01', 'Post Production', 2027, true], ['today', today, 'Planned', thisYear, false], ['past', '2020-01-01', 'Planned', 2020, false],
    ['planned', null, 'Planned', thisYear, true], ['production', null, 'In Production', null, true], ['released', null, 'Released', 2027, false],
    ['canceled', null, 'Canceled', thisYear, false], ['norow', undefined, undefined, thisYear, false], ['noyear', undefined, undefined, null, false],
    ['nextyear', undefined, undefined, 2027, true], ['otherid', '2099-01-01', 'Planned', 2001, false, '999999'],
  ];
  cases.forEach(([name, date, status, year, , sourceId], i) => {
    const id = `film:rel-${name}`, tmdb = String(880000 + i);
    film(id, 1); claim(id, 'tmdb', tmdb, 1, 0);
    sql(file, `INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('${id}',1,${year ?? 'NULL'},'[]','{}','t')`);
    if (date !== undefined) sql(file, `INSERT INTO film_release VALUES ('${id}','tmdb_movie','${sourceId ?? tmdb}',${date ? `'${date}'` : 'NULL'},'${status}','t')`);
    sql(file, `INSERT INTO policy_fixture VALUES ('${id}','clear')`);
  });
  const rows = run(admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy, releaseToday: today}));
  for (const [name, , , , unreleased] of cases) {
    const row = rows[`film:rel-${name}`];
    assert.deepEqual([row.eligible, row.eligibility_unknown], [unreleased ? 0 : 1, 0], name);
  }
  assert.equal(run(admissionProvider({orderExpr: DISCOVERY_ORDER_EXPR, policy}))['film:rel-future'].eligible, 1, 'without the release facts nothing is excluded');
}
console.log('film-prediction-admission-provider: ok');
