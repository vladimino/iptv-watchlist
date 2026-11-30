import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {loadBundle,buildFilmWorld,Probe,effectsOf} from './get-write-audit-lib.mjs';

// AIR-651: the built Worker serves GET /api/enrichment/history. Open uses the real reader. Before open (no Film/Person tables, local stand-in) the legacy page remains. Held refuses.
const bundle=await loadBundle();
const probe=Probe(bundle);
const open=await buildFilmWorld({open:true});
open.snapshot.set('enrichment/diagnostics/rating-observations.json',{text:JSON.stringify([{filmId:'stranger-fact',before:null,after:1,observedAt:'2026-09-01T00:00:00.000Z',source:'scan'}]),customMetadata:{}});
const closed=await buildFilmWorld({open:false});
const blank=path.join(os.tmpdir(),'history-blank-'+process.pid+'.sqlite');
d1Standin(blank).sql('SELECT 1');
fs.copyFileSync(blank,closed.dbFile);
const held=await buildFilmWorld({open:true});
d1Standin(held.dbFile).sql("UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");

const read=await probe.run(open,['/api/enrichment/history?filmId=tmdb_5',{method:'GET'}]);
assert.equal(effectsOf(read).join(','),'','the open history route writes nothing');
assert.ok(read.queries>0&&read.queries<=40,'counted statements '+read.queries+' body '+String(read.body).slice(0,240));
const body=JSON.parse(read.body);
assert.equal(body.contract,'film-history-aggregate/v1');
assert.equal(body.identity?.verdict,'found');
assert.ok(!JSON.stringify(body).includes('stranger-fact'),'a foreign legacy fact is not in the page');
const stale=await probe.run(open,['/api/enrichment/history?filmId=tmdb_5&cursor=1.abcdef',{method:'GET'}]);
assert.equal(stale.status,400);
assert.equal(JSON.parse(stale.body).error,'invalid_request');

const legacy=await probe.run(closed,['/api/enrichment/history?filmId=w1',{method:'GET'}],{env:{FILM_PERSON_DB_OPTIONAL:'standin'}});
assert.equal(effectsOf(legacy).join(','),'');
const legacyBody=JSON.parse(legacy.body);
assert.equal(legacy.status,200);
assert.ok(legacyBody.schemaVersion);
assert.equal(legacyBody.contract,undefined);

const refused=await probe.run(held,['/api/enrichment/history?filmId=tmdb_5',{method:'GET'}]);
assert.equal(effectsOf(refused).join(','),'');
assert.deepEqual([refused.status,JSON.parse(refused.body).error,JSON.parse(refused.body).reason],[503,'identity_unavailable','film_person_held']);
probe.restore();
console.log('film-history route: built Worker, open reader, legacy before open, held refusal, stale cursor, no writes');
