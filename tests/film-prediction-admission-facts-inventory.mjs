import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-896: inventory of the owner facts behind the P5 `admission` provider columns `eligible` and the actual admission / need time, PINNED to the migration prefix through 0083 (the chain before the
// numbered migration that follows it). A later migration may add a fact without failing this probe, and this probe is then not evidence about it. L0: real migrated sqlite stand-in, no production read.
// It states what exists and what does not. It decides no rule: eligibility stays ADR 0245 decision 4 and ADR 0154 / 0217 / 0241; nothing here substitutes an approximate admission time.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {planOf} from './film-discovery-order-reader-lib.mjs';

const file = migrated(83);
const names = text => sql(file, text).map(row => Object.values(row)[0]);
const columns = table => names(`SELECT name FROM pragma_table_info('${table}')`);

// 1. The Film has no admission or need clock. Its time columns are updated_at and the discovery order fact (ADR 0257, another clock).
{
  const film = columns('film');
  assert.deepEqual(film.filter(name => /admit|admission|need|arose/.test(name)), [], 'film has no admission or need column');
  assert.ok(film.includes('discovered_at_ms') && film.includes('updated_at'));
}

// 2. Admission-like clocks exist only per route, in tables that are not the Film and are not total: a Film can exist with none of them.
{
  const clocks = sql(file, `SELECT m.name AS tbl, p.name AS col FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%' AND (p.name LIKE '%admitted%' OR p.name IN ('verified_at'))`).map(row => row.tbl + '.' + row.col).sort();
  assert.deepEqual(clocks, ['catalog_enrichment_member.admitted_at', 'film_lid_admission.admitted_at', 'film_rated_admission.verified_at'], 'the per-route clocks of this prefix');
  sql(file, "INSERT INTO film (id,contract_version,updated_at) VALUES ('film:bare',1,'t')");
  for (const table of ['catalog_enrichment_member', 'film_lid_admission', 'film_rated_admission']) {
    assert.equal(sql(file, `SELECT COUNT(*) AS n FROM ${table} WHERE film_id='film:bare'`)[0].n, 0, table + ': a Film exists with no row of this route');
  }
  // These clocks differ in meaning: the lid route admits at a proof, the rated route verifies a receipt, the enrichment member records a scope signal (ADR 0244 retires scopes and members).
  assert.ok(columns('film_lid_admission').includes('proof_digest') && columns('film_rated_admission').includes('receipt_key') && columns('catalog_enrichment_member').includes('scope'));
}

// 3. The documentary / concert policy is not a stored fact of a Film: no policy, documentary or concert column on any film-keyed table. It is evaluated in code (src/discovery-authority.js).
{
  const policy = sql(file, `SELECT m.name AS tbl, p.name AS col FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type='table' AND (p.name LIKE '%policy%' OR p.name LIKE '%documentary%' OR p.name LIKE '%concert%')`).map(row => row.tbl + '.' + row.col).sort();
  assert.deepEqual(policy, ['epg_channel.override_policy', 'epg_channel_category.policy'], 'only EPG channel policies exist, none per Film');
  assert.deepEqual(names("SELECT sql FROM sqlite_master WHERE name='discovery_admission'").map(text => /state TEXT NOT NULL CHECK \(state IN \('current', 'superseded', 'pending'\)\)/.test(text)), [true], 'a catalog row has a state, not a policy class');
}

// 4. The structural facts of eligibility that DO exist are indexed point reads by film id (no scan): redirect, external id state, TMDB retirement.
{
  const plans = {
    redirect: "SELECT 1 FROM film_redirect WHERE from_id='film:x'",
    externalId: "SELECT 1 FROM film_external_id WHERE film_id='film:x' AND scheme='tmdb'",
    retirementByFilm: "SELECT 1 FROM tmdb_retirement_decision WHERE film_id='film:x'"
  };
  const out = Object.fromEntries(Object.entries(plans).map(([name, text]) => [name, planOf(file, text).split('\n').filter(line => /SEARCH|SCAN/.test(line)).join(' ')]));
  assert.match(out.redirect, /SEARCH film_redirect/);
  assert.match(out.externalId, /SEARCH film_external_id/);
  console.log('structural fact plans:', JSON.stringify(out));
  assert.match(out.retirementByFilm, /SEARCH tmdb_retirement_decision/);
}

console.log('film-prediction-admission-facts-inventory: ok');
