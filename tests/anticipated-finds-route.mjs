import assert from 'node:assert/strict';
import {loadBundle,buildScenario,SITE} from './get-write-audit-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';

// AIR-1051: the route branch of GET /api/catalog/available?anticipated=1 on the production bundle: the subscribed shows reach the page statement before its LIMIT,
// an empty list cuts the page to nothing, and an unread list is a typed 503, never an unfiltered page.
const bundle=await loadBundle();
const scenario=await buildScenario('d1',{byFilm:true});
d1Standin(scenario.dbFile).sql(STAGE_A_OPEN_SQL);
const bucket=new MemoryBucket();
for(const [key,item] of scenario.snapshot)bucket.objects.set(key,{text:item.text,customMetadata:{}});

// The bound show-Film set of every Finds page statement the request ran (null: the request ran none).
async function call(path,{noShowings=false}={}){
 const db=d1Standin(scenario.dbFile),pages=[];
 const prepare=db.prepare.bind(db);
 db.prepare=text=>{
  // Only the window read asks for the run's unattached rows.
  if(noShowings&&/canonical_film_id IS NULL/.test(text))throw new Error('showings unreadable');
  const statement=prepare(text);
  if(!/ AS k1,/.test(text))return statement;
  const bind=statement.bind.bind(statement);
  statement.bind=(...values)=>{pages.push({cut:/pe\.value(?:\))? IN \(SELECT value FROM json_each\(\?\)\)/.test(text),values});return bind(...values);};
  return statement;
 };
 const response=await bundle.worker.fetch(new Request(SITE+path),{DB:db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}});
 return {status:response.status,body:await response.json(),pages};
}
const FILTERED='/api/catalog/available?anticipated=1';

const plain=await call('/api/catalog/available');
assert.equal(plain.status,200,JSON.stringify(plain.body));
// The page is read twice: it is picked, then read again in the batch of its showings, an empty page too.
const cuts=pages=>[...new Set(pages.map(page=>page.cut))],bound=(pages,value)=>pages.length>0&&pages.every(page=>page.cut&&page.values.includes(value));
assert.deepEqual(cuts(plain.pages),[false],'without the filter the page is not cut');

const empty=await call(FILTERED);
assert.equal(empty.status,200,JSON.stringify(empty.body));
assert.deepEqual(empty.body.films,[]);
assert.ok(bound(empty.pages,'[]'),'an empty list is an empty page, not no filter');
assert.equal((await call(FILTERED,{noShowings:true})).status,503,'showings that cannot be read refuse an empty page too');

const at='2026-10-01T00:00:00.000Z';
d1Standin(scenario.dbFile).sql(`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:603',1,'${at}');
INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:603','tmdb','603',1,0,NULL);
INSERT INTO film_anticipation (film_id,subscribed_at,subscribed_on) VALUES ('film:tmdb:603','${at}','2026-10-01')`);
const listed=await call(FILTERED);
assert.equal(listed.status,200,JSON.stringify(listed.body));
assert.ok(bound(listed.pages,'["tmdb_603"]'),'the subscribed shows are cut before the LIMIT');

d1Standin(scenario.dbFile).sql('DROP TABLE film_anticipation');
const unread=await call(FILTERED);
assert.equal(unread.status,503);
assert.equal(unread.body.code,'anticipated_unavailable');
assert.deepEqual(unread.pages,[],'no page is read, so no unfiltered answer');
assert.equal((await call('/api/catalog/available')).status,200,'the unfiltered route does not need the table');
// «Недосмотрено» cuts the same page: the marked shows only (their TMDB spelling), and nothing marked is an empty page, not no filter.
const none=await call('/api/catalog/available?started=1');
assert.equal(none.status,200,JSON.stringify(none.body));
assert.ok(bound(none.pages,'[]'));
d1Standin(scenario.dbFile).sql("UPDATE started_authority SET mode='d1',generation=1 WHERE id=1;INSERT INTO started_mark (id,started,started_at,rev) VALUES ('tmdb_603',1,'2026-10-01T00:00:00.000Z',1)");
const begun=await call('/api/catalog/available?started=1');
assert.equal(begun.status,200,JSON.stringify(begun.body));
assert.ok(bound(begun.pages,'["tmdb_603"]'),'the marked show is cut before the LIMIT');
// AIR-1254: the owner's «Находки» values reach the page statement and the answer; unchanged values add no field, and a failed read is refused.
const limit=pages=>[...new Set(pages.map(page=>page.values.at(-1)))];
const before=await call('/api/catalog/available');
assert.equal('finds' in before.body,false);
assert.deepEqual(limit(before.pages),[16]);
const settings=d1Standin(scenario.dbFile);
if(!settings.sql("SELECT name FROM sqlite_master WHERE name='owner_setting'").length)settings.sql('CREATE TABLE owner_setting (key TEXT PRIMARY KEY, value TEXT, revision INTEGER, changed_at TEXT, changed_by TEXT)');
for(const [key,value] of [['home_finds.rating',3.5],['home_finds.chance',50],['home_finds.cards',12]])settings.sql(`INSERT INTO owner_setting VALUES ('${key}','${value}',1,'${at}','owner')`);
const chosen=await call('/api/catalog/available');
assert.equal(chosen.status,200,JSON.stringify(chosen.body));
assert.deepEqual(chosen.body.finds,{minRating:3.5,minProbability:0.5,cards:12});
assert.deepEqual(limit(chosen.pages),[23]);
assert.ok(chosen.pages.every(page=>page.values.includes(3.5)&&page.values.includes(0.5)),'the owner floor is in the page statement');
const failed=await (async()=>{
 const db=d1Standin(scenario.dbFile),prepare=db.prepare.bind(db);
 db.prepare=text=>{if(/FROM owner_setting/.test(text))throw new Error('D1_ERROR: overloaded');return prepare(text);};
 const response=await bundle.worker.fetch(new Request(SITE+'/api/catalog/available'),{DB:db,BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}});
 return {status:response.status,body:await response.json()};
})();
assert.deepEqual([failed.status,failed.body.reason],[503,'owner_settings_unavailable']);
console.log('anticipated-finds-route: ok');
