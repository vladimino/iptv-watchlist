import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {sha256Hex} from '../src/sha256-sync.js';
import {HISTORY_SOURCE_KEYS} from '../src/film-history-sources.js';
import {loadBundle,Probe,effectsOf,TEAM,ADMIN_AUD,OWNER} from './get-write-audit-lib.mjs';

// The same stored shapes as tests/film-history-work.mjs, served by the built Worker.
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-history-route-'));
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
const at='2026-11-25T10:00:00.000Z';
function canonical(value){
 if(Array.isArray(value))return value.map(canonical);
 if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
 return value;
}
const hashOf=value=>sha256Hex(JSON.stringify(canonical(value)));
const bodyCurrent={predictedRating:4,probability4Plus:0.5,confidence:'high',generatedAt:'2026-11-01T00:00:00.000Z',runId:'run-current',tasteProfileVersion:1,tasteProfileHash:'p'};
const bodyPast={predictedRating:3,probability4Plus:0.4,confidence:'low',generatedAt:'2026-10-01T00:00:00.000Z',runId:'run-past'};
const aliasBody={predictedRating:4.5,probability4Plus:0.6,confidence:'high',generatedAt:'2026-11-02T00:00:00.000Z',runId:'run-alias'};
const hashCurrent=hashOf(bodyCurrent),hashPast=hashOf(bodyPast),hashAlias=hashOf(aliasBody);
const keyCurrent='enrichment/films/tmdb_5/predictions/versions/'+hashCurrent+'.json';
const keyPast='enrichment/films/tmdb_5/predictions/versions/'+hashPast+'.json';
const keyAlias='enrichment/films/a1/predictions/versions/'+hashAlias+'.json';
const profileBody={profileHash:'p',version:1};
const fact={schemaVersion:1,factKey:'tmdb-5',links:{letterboxd:'a1',tmdb:'5'},redirectTo:null,migrating:null,rating:{value:4,observedAt:'2026-09-06T10:00:00.000Z',source:'owner',observationId:'o1'},ratingHistory:[{kind:'first_observed',recordedAt:'2026-09-06T10:00:00.000Z',value:4,observedAt:'2026-09-06T10:00:00.000Z',source:'owner',observationId:'o1'}]};
const diary={schemaVersion:1,entries:{
 keep:{key:'day:lid:a1|2026-09-03',identity:{type:'letterboxd_lid',value:'a1'},keyBasis:'identity_date',watchedDate:'2026-09-03',viewings:1,viewingsCertain:true,rewatch:false,rewatchRows:0,rewatchUnknownRows:0,aliases:[],firstObservedAt:'2026-09-28T10:00:00.000Z',observedAt:'2026-09-28T10:00:00.000Z',page:1,changes:[]},
 stranger:{key:'day:lid:stranger|2026-09-04',identity:{type:'letterboxd_lid',value:'stranger'},keyBasis:'identity_date',watchedDate:'2026-09-04',viewings:1,viewingsCertain:true,rewatch:false,observedAt:'2026-09-28T10:00:00.000Z'},
}};
const legacyLog=[{filmId:'tmdb_5',observedAt:'2026-09-07T10:00:00.000Z',before:null,after:4,source:'scan'},{filmId:'a1',observedAt:'2026-09-08T10:00:00.000Z',before:4,after:4,source:'scan'},{filmId:'stranger',observedAt:'2026-09-09T10:00:00.000Z',before:1,after:1,source:'scan'}];
const schema=path.join(root,'schema.sqlite');
sqlite(schema,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const world=path.join(root,'world.sqlite');
fs.copyFileSync(schema,world);
const putDoc=(key,value)=>{const text=JSON.stringify(value);sqlite(world,`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},0,${q(text)},${q(sha256Hex(text))},${q(at)})`);};
sqlite(world,[
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1","UPDATE film_person_baseline SET state='verified' WHERE id=1","UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1",
 "UPDATE prediction_domain_authority SET mode='d1',writes='open' WHERE id=1",
 "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
 `INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:5',1,${q(at)})`,`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:5',1,${q(at)})`,
 `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:5','tmdb','5',1,0),('film:tmdb:5','letterboxd','a1',1,0)`,
].join(';\n'));
putDoc('letterboxd/facts/links.json',{'tmdb:5':'tmdb-5','letterboxd:a1':'tmdb-5'});
putDoc('letterboxd/facts/films/tmdb-5.json',fact);
putDoc(HISTORY_SOURCE_KEYS.diaryHistory,diary);
putDoc(HISTORY_SOURCE_KEYS.diaryState,{lastOutcome:'complete',coverage:{reachedEnd:true}});
sqlite(world,`INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('tmdb_5','tmdb-5',1,4,NULL,1,${q(at)}),('a1','tmdb-5',1,4,NULL,1,${q(at)})`);
sqlite(world,`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_5',${q(keyCurrent)},${q(hashCurrent)},${q(at)},'{}'),('a1',${q(keyAlias)},${q(hashAlias)},${q(at)},'{}')`);
sqlite(world,`INSERT INTO prediction_lineage (film_id,replaced_at,r2_key,content_sha256,display_json) VALUES ('tmdb_5',${q('2026-10-02T00:00:00.000Z')},${q(keyPast)},${q(hashPast)},'{}')`);
sqlite(world,`INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256,lineage_json) VALUES (1,'p',1,${q(at)},'profiles/p',${q(hashOf(profileBody))},'null')`);
const snapshot=new Map([[keyCurrent,JSON.stringify(bodyCurrent)],[keyPast,JSON.stringify(bodyPast)],[keyAlias,JSON.stringify(aliasBody)],['profiles/p',JSON.stringify(profileBody)],[HISTORY_SOURCE_KEYS.legacyLog,JSON.stringify(legacyLog)]].map(([key,text])=>[key,{text,customMetadata:{}}]));
const scenario={name:'history-work',spec:{label:'AIR-651 work fixture',d1:{mirrors:'none'},seeded:false},dbFile:world,snapshot};

const bundle=await loadBundle();
const probe=Probe(bundle);
const page=await probe.run(scenario,['/api/enrichment/history?filmId=tmdb_5&limit=1',{method:'GET'}]);
assert.equal(effectsOf(page).join(','),'','open history writes nothing');
assert.ok(page.queries>0&&page.queries<=80,'statements '+page.queries);
const body=JSON.parse(page.body);
assert.equal(page.status,200);
assert.equal(body.contract,'film-history-aggregate/v1');
assert.ok(body.history.events.length>0,'authorized events');
assert.ok(body.history.events.some(event=>String(event.storageId||'').includes('a1')||String(event.identity||'').includes('a1')),'an alias event is on the page');
assert.ok(!JSON.stringify(body.history.events).includes('stranger'),'the stranger diary entry is not an event');
assert.ok(body.history.page.nextCursor,'the first page has a cursor');
const next=await probe.run(scenario,['/api/enrichment/history?filmId=tmdb_5&limit=1&cursor='+encodeURIComponent(body.history.page.nextCursor),{method:'GET'}]);
assert.equal(next.status,200);
assert.equal(JSON.parse(next.body).history.page.offset,1);
const broken=path.join(root,'broken.sqlite');
fs.copyFileSync(world,broken);
sqlite(broken,`UPDATE ratings_document SET body='{',etag=${q('f'.repeat(64))} WHERE key=${q(HISTORY_SOURCE_KEYS.diaryHistory)}`);
const degraded=await probe.run({...scenario,dbFile:broken,live:null},['/api/enrichment/history?filmId=tmdb_5&limit=2',{method:'GET'}]);
assert.equal(effectsOf(degraded).join(','),'');
const degradedBody=JSON.parse(degraded.body);
assert.ok(degradedBody.history.status!=='present'&&degradedBody.history.reason,'a broken Diary is a typed partial or refusal');

// AIR-651 final slice (ADR 0216 amendment of 6a and 7), through the built Worker. (1) The registered aggregate route answers a typed on-demand pointer and reads no history source; (2) a standalone history read
// that needs more than the former 40 statements is served inside the new ceiling of 80 with every statement counted (batches included); (3) the pointer names the survivor the history route resolves.
const AGGREGATE={MCP_ACCESS_TEAM_DOMAIN:TEAM,ADMIN_ACCESS_AUD:ADMIN_AUD,ADMIN_OWNER_EMAIL:OWNER};
const aggregate=async(sc,id)=>probe.run(sc,['/api/internal/film-aggregate?id='+id,{method:'GET'}],{env:AGGREGATE,headers:{'Cf-Access-Jwt-Assertion':await probe.token({})}});
{
 const viaAggregate=await aggregate(scenario,'tmdb_5');
 const standalone=JSON.parse((await probe.run(scenario,['/api/enrichment/history?filmId=tmdb_5&limit=50',{method:'GET'}])).body).history;
 assert.equal(viaAggregate.status,200);
 assert.equal(effectsOf(viaAggregate).join(','),'');
 assert.equal(viaAggregate.d1Changed,false);
 assert.deepEqual(viaAggregate.r2Reads,[],'the aggregate reads no history source (no rating log, no prediction body, no Diary): '+viaAggregate.r2Reads.join(','));
 assert.ok(viaAggregate.queries>0&&viaAggregate.queries<=80,'aggregate statements '+viaAggregate.queries);
 const section=JSON.parse(viaAggregate.body).history;
 assert.deepEqual([section.status,section.reason,section.source,section.survivor,section.href,section.token],['limited','history_on_demand','film_history','film:tmdb:5','/api/enrichment/history?filmId=film%3Atmdb%3A5',null]);
 assert.deepEqual(Object.keys(section).sort(),['href','reason','source','status','survivor','token','tokenStatus'],'no events, no cursor, no completeness claim');
 // The pointer is bound to the canonical survivor and the history route accepts that typed id: it leads to the same Film for the film request and for a lid request.
 assert.equal(section.href,'/api/enrichment/history?filmId=film%3Atmdb%3A5');
 const byLid=JSON.parse((await aggregate(scenario,'a1')).body).history;
 assert.equal(byLid.href,section.href);
 const followed=JSON.parse((await probe.run(scenario,[section.href,{method:'GET'}])).body);
 assert.equal(followed.identity.filmId,section.survivor,'the href resolves the pointer\'s survivor');
 assert.ok(['present','partial'].includes(followed.history.status),'the route answers a typed history: '+followed.history.status);
 assert.deepEqual(followed.history.events.map(event=>event.identity),standalone.events.map(event=>event.identity),'by canonical id the history is the one read by alias');
 assert.equal((await probe.run(scenario,['/api/enrichment/history?filmId=film%3Anope',{method:'GET'}])).status,404,'an unknown canonical id is the typed absence, never another Film');
 assert.equal((await probe.run(scenario,['/api/enrichment/history?filmId=film%3Atmdb%3A5%2F..',{method:'GET'}])).status,400,'a malformed filmId is refused before any read');
}
{
 // Claim reassignment between the aggregate answer and the follow-up GET: the pointer, being the canonical id, still reads the Film it was issued for, while the moved alias now resolves another Film.
 const moved=path.join(root,'moved.sqlite');
 fs.copyFileSync(world,moved);
 sqlite(moved,[
  `INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:9',1,${q(at)})`,`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:9',1,${q(at)})`,
  `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:9','tmdb','9',1,0)`,
  `UPDATE film_external_id SET film_id='film:tmdb:9' WHERE scheme='letterboxd' AND value='a1'`,
 ].join(';\n'));
 const sc={...scenario,dbFile:moved,live:null};
 const issued=JSON.parse((await aggregate(scenario,'tmdb_5')).body).history;
 const afterMove=JSON.parse((await probe.run(sc,[issued.href,{method:'GET'}])).body);
 assert.equal(afterMove.identity.filmId,'film:tmdb:5','the pointer still reads the Film it was issued for');
 const viaAlias=JSON.parse((await probe.run(sc,['/api/enrichment/history?filmId=a1',{method:'GET'}])).body);
 assert.equal(viaAlias.identity.filmId,'film:tmdb:9','the moved alias now resolves another Film: the reason the href is not an alias');
 assert.ok(!JSON.stringify(afterMove.history.events||[]).includes('"a1"'),'the moved lid is no longer an authorized alias of the pointer\'s Film');
}
{
 // Redirect: a pointer whose Film was merged since follows the redirect to the current survivor and says so (verdict redirected, redirectedFrom), never another Film silently.
 const merged=path.join(root,'merged.sqlite');
 fs.copyFileSync(world,merged);
 sqlite(merged,[
  `INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:9',1,${q(at)})`,`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:tmdb:9',1,${q(at)})`,
  `INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:9','tmdb','9',1,0)`,
  `INSERT INTO film_redirect VALUES ('film:old:5','film:tmdb:5',${q(at)})`,
 ].join(';\n'));
 const redirected=JSON.parse((await probe.run({...scenario,dbFile:merged,live:null},['/api/enrichment/history?filmId=film%3Aold%3A5',{method:'GET'}])).body);
 assert.deepEqual([redirected.identity.verdict,redirected.identity.filmId],['redirected','film:tmdb:5']);
 assert.deepEqual(redirected.identity.redirectedFrom?.map(hop=>hop.filmId??hop),['film:old:5']);
}
{
 // A Film with more authorized aliases makes the history cost more than 40 statements, which the former ceiling refused: served inside 80, counted, answer typed.
 const many=path.join(root,'many.sqlite');
 fs.copyFileSync(world,many);
 const extra=['a2','a3','a4','a5','a6','a7','a8'];
 const links={'tmdb:5':'tmdb-5','letterboxd:a1':'tmdb-5',...Object.fromEntries(extra.map(lid=>['letterboxd:'+lid,'tmdb-5']))};
 const linksText=JSON.stringify(links);
 sqlite(many,[
  `UPDATE ratings_document SET body=${q(linksText)},etag=${q(sha256Hex(linksText))} WHERE key='letterboxd/facts/links.json'`,
  ...extra.map(lid=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:5','letterboxd',${q(lid)},1,0)`),
  ...extra.map(lid=>`INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES (${q(lid)},'tmdb-5',1,4,NULL,1,${q(at)})`),
  ...extra.map(lid=>`INSERT INTO prediction_pointer (film_id,r2_key,content_sha256,updated_at,display_json) VALUES (${q(lid)},${q('enrichment/films/'+lid+'/predictions/versions/'+hashAlias+'.json')},${q(hashAlias)},${q(at)},'{}')`),
 ].join(';\n'));
 const heavy=await probe.run({...scenario,dbFile:many,live:null},['/api/enrichment/history?filmId=tmdb_5&limit=50',{method:'GET'}]);
 assert.equal(heavy.status,200);
 assert.equal(effectsOf(heavy).join(','),'');
 assert.ok(heavy.queries>40,'the read is past the former ceiling: '+heavy.queries);
 assert.ok(heavy.queries<=80,'and inside the new one: '+heavy.queries);
 const heavyBody=JSON.parse(heavy.body);
 assert.notEqual(heavyBody.history.reason,'budget_exceeded','a read between 41 and 80 statements is served, not refused');
 assert.ok(['present','partial'].includes(heavyBody.history.status),'typed answer: '+heavyBody.history.status+' '+heavyBody.history.reason);
 assert.equal(heavyBody.history.aliases.lids.length,8,'every authorized alias is read');
 // The route's own gate statements are part of the same request ceiling (AIR-651 review): the built Worker is rebuilt with a smaller ceiling and the SAME heavy read. It needs `heavy.queries` statements in
 // all, the three of the catalog gate included, so a ceiling one below must refuse it with the typed budget_exceeded (final identity fence still run) and the exact ceiling must serve it; a gate that was
 // not charged to the ceiling would let the reader keep its full budget and serve both.
 const needed=heavy.queries;
 const withCeiling=async ceiling=>{
  const file=path.join(root,'ceiling-'+ceiling+'.mjs');
  assert.ok(bundle.source.includes('const REQUEST_STATEMENT_BUDGET=80;'),'the bundled ceiling is one literal');
  fs.writeFileSync(file,bundle.source.replace('const REQUEST_STATEMENT_BUDGET=80;','const REQUEST_STATEMENT_BUDGET='+ceiling+';'));
  const patched=Probe({...bundle,worker:(await import(pathToFileURL(file).href)).default});
  const out=await patched.run({...scenario,dbFile:many,live:null},['/api/enrichment/history?filmId=tmdb_5&limit=50',{method:'GET'}]);
  patched.restore();
  return out;
 };
 const exact=await withCeiling(needed);
 assert.equal(exact.status,200);
 assert.ok(['present','partial'].includes(JSON.parse(exact.body).history.status),'the exact ceiling serves the read: '+JSON.parse(exact.body).history.reason);
 assert.ok(exact.queries<=needed,'statements '+exact.queries+' of '+needed);
 const short=await withCeiling(needed-1);
 assert.equal(short.status,200);
 const shortBody=JSON.parse(short.body);
 assert.deepEqual([shortBody.identity.verdict,shortBody.history.status,shortBody.history.reason,shortBody.history.events],['found','unavailable','budget_exceeded',undefined],'one statement short: typed refusal with the identity fence run');
 assert.ok(short.queries<=needed-1,'the refused read stays inside its ceiling, gate included: '+short.queries);
 assert.equal(effectsOf(short).join(','),'');
}

const heldFile=path.join(root,'held.sqlite');
fs.copyFileSync(world,heldFile);
sqlite(heldFile,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
const held=await probe.run({...scenario,dbFile:heldFile,live:null},['/api/enrichment/history?filmId=film%3Atmdb%3A5',{method:'GET'}]);
assert.deepEqual([held.status,JSON.parse(held.body).reason],[503,'film_person_held']);

const prepared=path.join(root,'prepared.sqlite');
fs.copyFileSync(schema,prepared);
sqlite(prepared,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1");
const beforeOpen=await probe.run({...scenario,dbFile:prepared,snapshot:new Map(),live:null},['/api/enrichment/history?filmId=film%3Atmdb%3A5',{method:'GET'}]);
assert.equal(beforeOpen.status,503);
assert.equal(JSON.parse(beforeOpen.body).reason,'film_person_unavailable');
probe.restore();
console.log('film-history route: built Worker on the work fixture, aliases, cursor, degradation, held and prepared');
