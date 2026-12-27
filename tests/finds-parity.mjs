// AIR-1155: the read-only Finds/coverage parity statements run on the real migrated schema and name each difference with its cause.
import assert from 'node:assert/strict';
import {STATEMENTS} from '../scripts/finds-parity.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import {ATTACH_SHOWS_SQL} from './attach-shows.mjs';

const hour=3600000,now=Date.now(),RUN='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const file=migrated();
sql(file,`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${RUN}','published','2026-12-20T00:00:00Z','x','2026-12-20T00:00:00Z')`);
sql(file,`UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${RUN}',generation=1,watchlist_generation=1`);
sql(file,`INSERT INTO published_epg_document (programme_run_id,kind,ordinal,payload_json) VALUES ('${RUN}','programme',0,'{"films":[]}')`);
const show=(key,n)=>sql(file,`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES ('${RUN}','${key}','c${n}',${now-n*hour},${now-n*hour+hour},'C','discovery','slot')`);
show('tmdb_1',1);show('tmdb_2',2);
sql(file,ATTACH_SHOWS_SQL);
show('tmdb_3',3); // never attached: the old reading keeps it, the new one does not
for(const n of [1,2,3])sql(file,`INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('tmdb_${n}','${n}','movie','tmdb:${n}',1,'current','{}')`);
const run=name=>sql(file,STATEMENTS.find(item=>item[0]===name)[1]);
for(const [name] of STATEMENTS){assert.ok(!/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE)\s/.test(STATEMENTS.find(item=>item[0]===name)[1]),name+' only reads');assert.ok(Array.isArray(run(name)),name);}
assert.deepEqual(run('coverage')[0],{films:3,inWindowOld:3,inWindowNew:2,leaveWindow:1,leaveWindowWithPrediction:0,enterWindow:0,enterWindowWithPrediction:0});
assert.deepEqual(run('coverageCauses'),[{side:'leaves',cause:'reference_less:reference_less',films:1}]);
console.log('finds-parity: all sections passed');
