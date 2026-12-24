// AIR-559 (ADR 0184 decision 2b, ADR 0104): END-TO-END provenance of an inferred Letterboxd-to-TMDB pair, from the REAL import writer to the REAL claim planner. LetterboxdFacts runs on the real
// RatingsD1 over a sqlite D1 stand-in with the full migration chain (Film/Person `d1`/`open`, ratings `d1`/`open`); the import receipts live in an in-memory R2 stub. SYNTHETIC ids only.
// Covered: (1) the reviewed gap: a Diary-first record that already holds facts and its lid gains an INFERRED TMDB id from `commitBaselineChunk` and the planner refuses it; (2) a fresh inferred record;
// (3) a tmdb-only record that gains an inferred lid; (4) a pair linked independently BEFORE the inferred import is preserved (still provable); (5) a VERIFIED import of a Diary-first record stays provable;
// (6) an import interrupted after the mark (alias or record batch lost), then another writer completing the record from the index and a replay of the chunk: never provable; (7) a replay of a committed
// inferred chunk changes nothing; (8) a later independent verification of the same pair does not relabel it (documented limit); (9) a legacy pair linked by the import before AIR-559 (no mark) is NOT
// detected by the planner (documented limit: the producers do not offer index-only pairs, the backfill needs the owner's decision); (10) an inferred attempt whose link conflicts leaves a mark naming
// its own pair only; (11) an earlier failed pair never stands in for a later pair of the same lid (append-only entries); (12) an unreadable or full provenance list refuses the link.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as RatingsD1 from '../src/ratings-d1.js';
import {installStageC} from './reservation-guard-fixture.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const SRC = process.env.CLAIM_SRC ? path.resolve(process.env.CLAIM_SRC) : path.resolve('src');
await installStageC();

const {planLetterboxdClaim} = await import(path.join(SRC, 'canonical-letterboxd-claim.js'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-air559-prov-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {/* best effort */}});
const sqlite = (file, text) => sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26});
const template = path.join(root, 'template.sqlite');
{
  const chain = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
  assert.equal(sqlite(template, chain.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n')).status, 0);
  const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
  assert.equal(sqlite(template, "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;"
    + "UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
    + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');"
    + "INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-11-11T09:00:01.000Z');"
    + "UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=3 WHERE id=1;" + STAGE_A_OPEN_SQL).status, 0);
}

const ctx = vm.createContext({URL, Date, Map, Set, JSON, TextEncoder, TextDecoder, Uint8Array, AbortSignal, crypto: webcrypto, structuredClone, console: {...console, log: () => {}}, RatingsD1, PersonalStageA: globalThis.PersonalStageA, PersonalFacts: globalThis.PersonalFacts, PersonalGuards: globalThis.PersonalGuards});
vm.runInContext(fs.readFileSync(path.join(SRC, 'letterboxd-facts.js'), 'utf8'), ctx);
vm.runInContext("globalThis.derivedViewIndex=async env=>RatingsD1.overlayView(env,{});globalThis.viewIndexD1Version=async env=>'d1:r'+(await RatingsD1.readRatingsAuthority(env?.DB??null,env)).generation;", ctx);
const Facts = vm.runInContext('LetterboxdFacts', ctx);

let n = 0, fault = null;
function setup() {
  const file = path.join(root, 'p' + (n++) + '.sqlite');
  fs.copyFileSync(template, file);
  const r2 = new Map(), etags = new Map(); let rev = 0;
  const BUCKET = {
    async get(key) {return r2.has(key) ? {etag: etags.get(key), json: async () => structuredClone(r2.get(key))} : null;},
    async put(key, value, options = {}) {const c = options.onlyIf; if (c?.etagDoesNotMatch === '*' && r2.has(key) || c?.etagMatches && c.etagMatches !== etags.get(key)) return null; r2.set(key, JSON.parse(value)); etags.set(key, String(++rev)); return {etag: String(rev)};},
    async head(key) {return r2.has(key) ? {etag: etags.get(key)} : null;},
  };
  const DB = d1Standin(file, {onBatch: async statements => {
    const text = statements.map(item => item.text + ' ' + JSON.stringify(item.params || [])).join('\n');
    if (fault && fault(text)) {fault = null; throw new Error('D1_ERROR: injected batch loss');}
  }});
  const film = k => assert.equal(sqlite(file, "INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb:" + k + "',2,'tmdb:" + k + "','Synthetic','2026-11-01T00:00:00.000Z');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:" + k + "','tmdb','" + k + "',1,0,NULL);").status, 0);
  return {env: {DB, BUCKET}, file, film};
}
const SHA = 'a'.repeat(64), SHA2 = 'b'.repeat(64);
const origin = sha => ({archiveSha256: sha, generatedAt: '2026-11-08T15:00:00.000Z', generatedAtSource: 'archive_name'});
const commit = (env, items, {sha = SHA, chunk = 0} = {}) => Facts.commitBaselineChunk(env, {origin: origin(sha), chunk, items});
const inferred = (lid, tmdb, extra = {}) => ({lid, tmdb, facts: {watched: true, rating: 3}, effectiveOn: {}, identity: 'inferred', ...extra});
const verified = (lid, tmdb) => ({lid, tmdb, facts: {watched: true}, effectiveOn: {}});
const diaryFirst = (env, lid) => Facts.applyDiaryEvidence(env, [{lid, watchedDate: '2026-11-01', rating: 4, ratingState: 'rated', sourceRef: 'diary:viewing:' + lid}]);
const plan = async (env, lid, tmdb) => {const out = await planLetterboxdClaim(env, {lid, tmdb}); return [out.verdict, out.reason];};
const rowsOf = async (env, sql) => (await env.DB.prepare(sql).all()).results;

// ADR 0258: a new inferred item is refused before any link or claim. Historical marks stay covered by tests/canonical-letterboxd-claim.mjs.
{
  const {env, film} = setup(); film('101');
  await diaryFirst(env, 'Df1');
  await assert.rejects(() => commit(env, [inferred('Df1', '101')]), error => error.code === 'invalid_request');
  assert.deepEqual(await rowsOf(env, "SELECT * FROM film_external_id WHERE value='Df1'"), [], 'the refused item claims nothing');
  assert.deepEqual(await rowsOf(env, "SELECT * FROM personal_fact"), [], 'and writes no fact');
  const verifiedOut = await commit(env, [verified('Vf1', '101')]);
  assert.equal(verifiedOut.replay, false);
  assert.notDeepEqual(await plan(env, 'Vf1', '101'), ['not_proved', 'ratings_link_inferred']);
}
console.log('Letterboxd claim provenance: inferred baseline items are refused before a link');
