// GET /api/programme keeps in the isolate the cast (credit holders under the Film revision, names under the Person revision) and the Discovery show rows (under the publication and Discovery generations), for at most
// an hour. A warm read answers as a cold one without reading the credits and names again; every write that bumps a revision or a generation (the owner's name write and merge among them) shows on the next read.
// Offline sqlite stand-in over the real migration chain.
import assert from 'node:assert/strict';
import {migrated, sql} from './prediction-d1-flow-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Store from '../src/canonical-person-store.js';
import * as Members from '../src/canonical-person-membership.js';
import {recordPersonState} from '../src/canonical-person-state.js';
import {CAST_MEMORY_TTL_MS, catalogEmbeddedCast} from '../src/canonical-catalog-reader.js';
import {ASSIGNED_ROWS_TTL_MS, readCompletedProgramme} from '../src/published-epg.js';

const AT = '2026-12-28T10:00:00.000Z', TA = 'person:tmdb_actor/190', TB = 'person:actor/bea', FILM = 'film:tmdb:1';
const file = migrated();
const exec = text => { const result = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 28}); if (result.status !== 0) throw new Error(result.stderr); };
exec(`UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1;
UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;
UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;
INSERT INTO film (id,contract_version,canonical_identity,updated_at) VALUES ('${FILM}',1,'tmdb:1','${AT}');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${FILM}','tmdb','1',1,0,NULL);
INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${TA}','tmdb_actor/190',1,'${AT}'),('${TB}','actor/bea',1,'${AT}');`);
const revision = (kind, id) => Number(sql(file, `SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='${kind}' AND id='${id}'),0) r`)[0].r);
const write = (personId, name, ordinal, role = 'actor') => {
  const source = personId.startsWith('person:tmdb') ? 'tmdb' : 'letterboxd';
  const key = (scheme, value, obtained) => ({scheme, value, trusted: true, source, obtained, observedAt: AT});
  return Store.writeRecordEvidence({DB: d1Standin(file)}, {personId, expectedRevision: revision('person', personId), at: AT, records: [{recordId: personId, source, externalIds: [key(source + '_person', personId.split('/')[1], 'credit'), key('imdb_nm', 'nm0000001', 'external_ids')], aliases: [{kind: 'name', value: name, source, type: 'original', observedAt: AT}], credits: [{filmId: FILM, role, source, sourceOrdinal: ordinal, observedAt: AT}]}]});
};
await write(TA, 'Ada', 0);
await write(TB, 'Bea', 1);
exec(`UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;`);

let reads = 0;
const bucket = {};// one isolate: every request has its own D1 wrapper and the same bucket binding
const count = text => { if (/0 AS guard|holder_revision/.test(text)) reads++; };
const env = () => ({BUCKET: bucket, DB: d1Standin(file, {onBatch: statements => statements.forEach(item => count(item.text))})});
const names = async () => (await catalogEmbeddedCast(env(), [{id: 'tmdb_1'}], {keep: bucket})).cast.get('tmdb_1').actors.map(item => item.name);

const clock = Date.now;
let now = clock();
Date.now = () => now;
assert.deepEqual(await names(), ['Ada', 'Bea']);
assert.equal(reads, 2, 'cold: the credit rows and the names');
assert.deepEqual(await names(), ['Ada', 'Bea']);
assert.equal(reads, 2, 'warm: neither is read again');

// a credit added with its bumps
const directors = async () => (await catalogEmbeddedCast(env(), [{id: 'tmdb_1'}], {keep: bucket})).cast.get('tmdb_1').directors.length;
assert.equal(await directors(), 0);
await write(TA, 'Ada', 0, 'director');
assert.equal(await directors(), 1);

// the owner names a Person: at once
await recordPersonState({DB: d1Standin(file)}, {id: TA, expectedRevision: revision('person', TA), at: AT, requestId: 'owner-name', person: {localization: {dimension: 'localization', status: 'reviewed', source: 'owner', sourceVersion: 'owner', value: 'Ада', provenance: {authority: 'owner', value: 'Ада'}, nextAction: 'keep_reviewed', updatedAt: AT}}});
assert.deepEqual(await names(), ['Ада', 'Bea']);

// a merge moves a record: at once
await Members.mergePersons({DB: d1Standin(file)}, {mergeId: 'm:1', personIds: [TA, TB], expectedRevisions: {[TA]: revision('person', TA), [TB]: revision('person', TB)}, basis: 'external_bridge', evidence: {note: 'fixture'}, at: AT});
assert.deepEqual(await names(), (await catalogEmbeddedCast({DB: d1Standin(file)}, [{id: 'tmdb_1'}])).cast.get('tmdb_1').actors.map(item => item.name));
assert.equal((await names()).length, 1, 'one holder after the merge');

// a write that bumps no revision is the only one that waits for the hour
const held = await names();
exec(`UPDATE person_dimension SET value='Без ревизии' WHERE dimension='localization'`);
assert.deepEqual(await names(), held);
now += CAST_MEMORY_TTL_MS;
assert.deepEqual(await names(), ['Без ревизии']);

// The Discovery show rows of the page read.
const RUN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
exec(`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${RUN}','published','${AT}','x','${AT}');
UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${RUN}',generation=1,watchlist_generation=1;
INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('${RUN}','programme',0,'{"films":[]}');`);
const show = start => exec(`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES ('${RUN}','tmdb_1','c',${start},${start + 1},'C','discovery','slot')`);
show(1);
const starts = async (keep = true) => (await readCompletedProgramme({...env(), keepAssignedShows: keep}, RUN)).catalogFilms[0].shows.map(item => item.start);
assert.deepEqual(await starts(), [1]);
show(2);
assert.deepEqual(await starts(), [1], 'kept while neither generation moves');
assert.deepEqual(await starts(false), [1, 2], 'every other reader reads the rows');
exec(`UPDATE discovery_authority SET generation=generation+1 WHERE id=1`);
assert.deepEqual(await starts(), [1, 2], 'a Discovery write shows at once');
show(3);
exec(`UPDATE published_epg_authority SET generation=generation+1 WHERE id=1`);
assert.deepEqual(await starts(), [1, 2, 3], 'a publication shows at once');
show(4);
now += ASSIGNED_ROWS_TTL_MS;
assert.deepEqual(await starts(), [1, 2, 3, 4]);

// A read D1 refuses partway keeps what it already read, so the next request reads only the rest (the burst of 29 Dec 2026: a refused cold cast read started over).
const refusing = test => ({BUCKET: {}, DB: d1Standin(file, {onBatch: statements => { if (statements.some(item => test(item.text))) throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'); statements.forEach(item => count(item.text)); }})});
const isolate = {};
const attempt = target => catalogEmbeddedCast(target, [{id: 'tmdb_1'}], {keep: isolate});
reads = 0;
await assert.rejects(attempt(refusing(text => /holder_revision/.test(text))), {code: 'canonical_read_unavailable'});
assert.equal(reads, 1, 'the credit rows were read, the names were refused');
reads = 0;
await attempt(env());
assert.equal(reads, 2, 'the next request reads the names only: the stored names, then the fallback for the Persons without a row (ADR 0334)');
now += CAST_MEMORY_TTL_MS;
reads = 0;
const late = refusing(() => false), prepare = late.DB.prepare.bind(late.DB);
let modeReads = 0;
late.DB.prepare = text => { if (text === 'SELECT mode,generation FROM canonical_person_authority WHERE id=1' && ++modeReads === 2) throw new Error('D1_ERROR: D1 DB is overloaded.'); return prepare(text); };
await assert.rejects(attempt(late));
assert.equal(reads, 3, 'refused at the closing check, after the credit rows and both name reads');
reads = 0;
await attempt(env());
assert.equal(reads, 0, 'both are kept from the refused request');
Date.now = clock;
console.log('programme-read-memory: ok');
