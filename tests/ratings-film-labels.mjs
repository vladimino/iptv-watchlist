import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-939 (ADR 0243 decisions 2, 9 and 10): the Ratings bridge reads the shared canonical display title.
// Real schema, sqlite3-CLI stand-in, no production read or write. A confirmed Letterboxd id or tmdb_<n> shows the same
// current title displayTitles returns for that survivor, including after an owner change and when a localization
// projection is stale. An owner conflict and a missing tier store no title. An unconfirmed id stores no title and
// admits no Film. Year and the TMDB claim stay on the metadata read. Nothing here touches R2 or the network.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {webcrypto} from 'node:crypto';
import * as CanonicalCatalogReader from '../src/canonical-catalog-reader.js';
import {displayTitles} from '../src/canonical-read-model.js';
import * as CanonicalReadModel from '../src/canonical-read-model.js';
import * as EventAuthority from '../src/event-authority.js';
import * as EventRecordReader from '../src/event-record-reader.js';
import * as EventLegacyShape from '../src/event-legacy-shape.js';
import * as Store from '../src/event-record-store.js';
import {ratingsFilmLabels,ratingsPresentedTitle} from '../src/ratings-film-labels.js';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {makeBucket,makeClock,makeNetwork,loadContext,baseEnv,diaryPage,diaryRow,migrated,SEPARATE,g} from './ratings-harness.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-ratings-film-labels-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1";
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
const raw=path.join(root,'raw.sqlite');
fs.copyFileSync(schema,raw);
sqlite(schema,OPEN);
let n=0;
function database(){const file=path.join(root,'f-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;}
const AT='2026-12-13T10:00:00.000Z';
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
function film(file,id,claims=[]){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
  +claims.map(([scheme,value,trusted=1,conflicting=0])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`).join(''));
}
const redirect=(file,from,to)=>sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(from)},${q(to)},${q(AT)})`);
const meta=(file,id,year)=>sqlite(file,`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES (${q(id)},1,${year},NULL,NULL,NULL,NULL,'[]',NULL,'{}',NULL,NULL,${q(AT)})`);
const dimension=(file,id,value,{status='provisional',source='wikidata',authority='automatic',provenance='{"sources":[]}'}={})=>sqlite(file,`INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES (${q(id)},'localization',${q(status)},${q(source)},'p',${q(provenance)},${q(value)},${q(authority)},${q(AT)})`);
const sourceRow=(file,id,source,value)=>sqlite(file,`INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(id)},${q(source)},${q(value)},'1','{}','req',${q(AT)},${q(AT)})`);
const ownerMarker=file=>sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const ownerEntry=(file,key,link,value)=>{
 const payload=JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:AT}});
 sqlite(file,`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film',${q(key)},${q(payload)},${q(link)},'verified',1)`);
};
const noR2=new Proxy({},{get(){throw new Error('object storage must not be touched');}});
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
globalThis.fetch=()=>{throw new Error('network must not be touched');};
const ask=async(file,ids,extra={})=>{
 const db=d1Standin(file,extra);
 const before=sha(file);
 const map=await ratingsFilmLabels({DB:db,R2:noR2},ids);
 assert.equal(sha(file),before,'a label read writes nothing');
 assert.equal(db.calls.batches,0,'a label read issues no write batch');
 return {map,queries:db.calls.queries};
};
const shape=(label)=>{assert.ok(label&&typeof label==='object');assert.ok(!('filmId' in label)&&!('permalink' in label),'a label is not a link');};

// A confirmed lid and tmdb_<n> of one Film show the title displayTitles returns, not the metadata row's title.
{
 const file=database();
 film(file,'film:heat',[['letterboxd','heat-1995'],['tmdb','7']]);
 meta(file,'film:heat',1995);
 dimension(file,'film:heat','Жара');
 const direct=await displayTitles({DB:d1Standin(file),R2:noR2},['film:heat']);
 const {map}=await ask(file,['heat-1995','tmdb_7']);
 for(const id of ['heat-1995','tmdb_7']){
  const label=map.get(id);
  shape(label);
  assert.equal(label.title,direct.titles.get('film:heat').value,id);
  assert.equal(label.titleTier,direct.titles.get('film:heat').tier,id);
  assert.equal(label.titleState,'resolved',id);
  assert.equal(label.year,1995,id);
  assert.equal(label.tmdb,'7',id);
 }
 assert.equal(map.get('heat-1995').title,'Жара');
}

// A redirect is not labelled with the survivor's title beside the source Film's year and movie claim.
{
 const file=database();
 film(file,'film:source',[['letterboxd','old-heat'],['tmdb','9']]);
 film(file,'film:survivor',[['tmdb','8']]);
 redirect(file,'film:source','film:survivor');
 dimension(file,'film:source','Источник');
 dimension(file,'film:survivor','Жара');
 meta(file,'film:source',1994);
 const {map}=await ask(file,['old-heat']);
 const label=map.get('old-heat');
 shape(label);
 assert.equal(label.title,null);
 assert.equal(label.titleState,'withheld');
 assert.notEqual(label.title,'Жара');
 assert.notEqual(label.title,'Источник');
 assert.equal(label.year,1994,'year stays the source Film metadata, not the survivor');
 assert.equal(label.tmdb,'9','the movie claim stays the source Film, not the survivor');
 assert.equal(ratingsPresentedTitle(label,'Чек приёма'),null,'a withheld redirect does not take the admission receipt');
}

// Absent, untrusted and competing ids store no title and invent no TMDB id.
{
 const file=database();
 film(file,'film:soft',[['letterboxd','soft-lid',0]]);
 film(file,'film:a',[['letterboxd','same-lid'],['tmdb','11']]);
 film(file,'film:b',[['letterboxd','same-lid',0],['tmdb','12']]);
 meta(file,'film:a',2001);meta(file,'film:b',2002);
 const {map}=await ask(file,['missing-lid','soft-lid','same-lid','not a lid']);
 for(const id of ['missing-lid','soft-lid','same-lid','not a lid']){
  const label=map.get(id);
  shape(label);
  assert.equal(label.title,null,id);
  assert.equal(label.titleState,'unresolved',id);
  assert.equal(label.tmdb,null,id);
  assert.equal(label.year,null,id);
 }
}

// Owner evidence beats a stale projection; a revoked projection is not a title; two owner values are a conflict with no fallback.
{
 const file=database();
 ownerMarker(file);
 film(file,'film:lag',[['letterboxd','lag-lid'],['tmdb','21']]);
 meta(file,'film:lag',1995);
 dimension(file,'film:lag','Старая проекция');
 sourceRow(file,'film:lag','letterboxd','Текущий источник');
 film(file,'film:revoked',[['letterboxd','revoked-lid']]);
 dimension(file,'film:revoked','Отозванная',{status:'reviewed',source:'owner',authority:'owner',provenance:'{"projection":"owner_review"}'});
 film(file,'film:clash',[['letterboxd','clash-lid']]);
 ownerEntry(file,'k-lag','film:lag','Жара владельца');
 ownerEntry(file,'k-a','film:clash','Название А');
 ownerEntry(file,'k-b','film:clash','Название Б');
 const {map}=await ask(file,['lag-lid','revoked-lid','clash-lid']);
 const owned=map.get('lag-lid');
 shape(owned);
 assert.equal(owned.title,'Жара владельца');
 assert.equal(owned.titleState,'resolved');
 assert.equal(owned.titleTier,'owner');
 assert.notEqual(owned.title,'Старая проекция');
 assert.equal(owned.year,1995);
 assert.equal(owned.tmdb,'21');
 const revoked=map.get('revoked-lid');
 shape(revoked);
 assert.equal(revoked.title,null);
 assert.equal(revoked.titleState,'title_missing');
 assert.equal(ratingsPresentedTitle(revoked,'Чек приёма'),null,'a missing canonical title does not take the admission receipt');
 const clash=map.get('clash-lid');
 shape(clash);
 assert.equal(clash.title,null);
 assert.equal(clash.titleState,'title_conflict');
 assert.deepEqual(clash.titleConflict.map(item=>item.value).sort(),['Название А','Название Б']);
 assert.equal(ratingsPresentedTitle(clash,'Чек приёма'),null,'an owner conflict does not take the admission receipt');
}

// A current automatic source beats the stale dimension when no owner value is in force.
{
 const file=database();
 film(file,'film:stale',[['letterboxd','stale-lid']]);
 dimension(file,'film:stale','Старая проекция');
 sourceRow(file,'film:stale','letterboxd','Текущий источник');
 const {map}=await ask(file,['stale-lid']);
 const label=map.get('stale-lid');
 assert.equal(label.title,'Текущий источник');
 assert.equal(label.titleState,'resolved');
 assert.equal(label.titleTier,'automatic');
 assert.equal(label.titleSource,'letterboxd');
}

// An unresolved id may still show a receipt title. A resolved label keeps its own title.
{
 assert.equal(ratingsPresentedTitle({title:null,titleState:'withheld'},'Чек'),null);
 assert.equal(ratingsPresentedTitle({title:null,titleState:'unresolved'},'  Чек  '),'Чек');
 assert.equal(ratingsPresentedTitle({title:'Жара',titleState:'resolved'},'Чек'),'Жара');
 assert.equal(ratingsPresentedTitle(null,'Чек'),'Чек');
 assert.equal(ratingsPresentedTitle({title:null,titleState:'unresolved'},'  '),null);
}

// A generation that moves during the identity capture, and one that moves during the title read, both refuse the page.
{
 const file=database();
 film(file,'film:move',[['letterboxd','move-lid']]);
 dimension(file,'film:move','Жара');
 await assert.rejects(()=>ratingsFilmLabels({DB:d1Standin(file,{rewrite:sql=>/AS marker\b/.test(sql)?sql.replace('MAX(generation)','(MAX(generation)+1)'):sql}),R2:noR2},['move-lid']),error=>error.code==='film_person_generation_moved');
}
{
 const file=database();
 film(file,'film:move',[['letterboxd','move-lid']]);
 dimension(file,'film:move','Жара');
 let armed=true;
 await assert.rejects(()=>ratingsFilmLabels({DB:d1Standin(file,{onQuery:async text=>{if(armed&&/FROM film_localization_source/.test(text)){armed=false;sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1 AND mode='d1' AND cutover='open' AND generation=2");}}}),R2:noR2},['move-lid']),error=>error.code==='film_person_generation_moved');
}

// prepared and held fail closed. The local stand-in does not read a title dictionary.
{
 const prepared=path.join(root,'prepared.sqlite');
 fs.copyFileSync(raw,prepared);
 sqlite(prepared,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1");
 await assert.rejects(()=>ratingsFilmLabels({DB:d1Standin(prepared),R2:noR2},['heat-1995']),error=>error.code==='film_person_unavailable');
 const held=database();
 sqlite(held,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 await assert.rejects(()=>ratingsFilmLabels({DB:d1Standin(held),R2:noR2},['heat-1995']),error=>error.code==='film_person_held');
 await assert.rejects(()=>ratingsFilmLabels({FILM_PERSON_DB_OPTIONAL:'standin',R2:noR2},['heat-1995']),error=>error.code==='canonical_read_not_authoritative');
}

// Empty input reads nothing. Eight films share the capture: fewer statements than eight separate reads, and no write.
{
 const file=database();
 const db=d1Standin(file);
 assert.equal((await ratingsFilmLabels({DB:db,R2:noR2},[])).size,0);
 assert.equal((await ratingsFilmLabels({DB:db,R2:noR2},['',null])).size,0);
 assert.equal(db.calls.queries,0);
 assert.equal(db.calls.batches,0);
}
{
 const one=database();
 film(one,'film:b0',[['letterboxd','lid-0']]);
 dimension(one,'film:b0','Фильм 0');
 const single=await ask(one,['lid-0']);
 const many=database();
 const ids=[];
 for(let i=0;i<8;i++){film(many,'film:b'+i,[['letterboxd','lid-'+i]]);dimension(many,'film:b'+i,'Фильм '+i);ids.push('lid-'+i);}
 const batch=await ask(many,ids);
 assert.ok(batch.queries<single.queries*8,`eight films took ${batch.queries} statements, one film took ${single.queries}`);
 for(const id of ids)assert.equal(batch.map.get(id).title,'Фильм '+id.slice(4));
}

// A generation move between metadata and identity, and one between title chunks, refuses the whole label.
const reopen=file=>sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1 AND mode='d1' AND cutover='open' AND generation=2;UPDATE film_person_authority SET cutover='open',generation=4 WHERE id=1 AND mode='d1' AND cutover='held' AND generation=3");
{
 const file=database();
 film(file,'film:move',[['letterboxd','between-lid']]);
 dimension(file,'film:move','Жара');
 let gates=0;
 // Identity is the second marker read. Reopening before it returns lets that capture succeed on the later open generation; the outer compare refuses it.
 await assert.rejects(()=>ratingsFilmLabels({DB:d1Standin(file,{onQuery:async text=>{if(!/AS marker_rows\b/.test(text))return;if(++gates===2)reopen(file);}}),R2:noR2},['between-lid']),error=>error.code==='film_person_generation_moved');
}
{
 const file=database();
 for(let i=0;i<201;i++){film(file,'film:c'+i,[['letterboxd','chunk-'+i]]);dimension(file,'film:c'+i,'Фильм '+i);}
 let gates=0;
 await assert.rejects(()=>ratingsFilmLabels({DB:d1Standin(file,{onQuery:async text=>{if(!/AS marker_rows\b/.test(text))return;if(++gates===6)reopen(file);}}),R2:noR2},Array.from({length:201},(_,i)=>'chunk-'+i)),error=>error.code==='film_person_generation_moved');
}

// Between the identity capture and the exact-film movie read, the marker stays open at the same generation. A removed,
// retired or newly ambiguous movie is not the one authorized movie any more, so the canonical title and that movie id
// are withheld. A Film that had no movie on either read still takes its title.
{
 const file=database();
 film(file,'film:gap',[['letterboxd','gap-lid'],['tmdb','81']]);
 meta(file,'film:gap',2001);
 dimension(file,'film:gap','Дыра');
 film(file,'film:pair',[['letterboxd','pair-lid'],['tmdb','82']]);
 meta(file,'film:pair',2002);
 dimension(file,'film:pair','Пара');
 film(file,'film:retired',[['letterboxd','retired-lid'],['tmdb','84']]);
 meta(file,'film:retired',2004);
 dimension(file,'film:retired','Снято');
 film(file,'film:still',[['letterboxd','still-lid']]);
 meta(file,'film:still',1977);
 dimension(file,'film:still','Только лист');
 let fired=0;
 const db=d1Standin(file,{onQuery:async text=>{
  if(fired||!/NOT EXISTS \(SELECT 1 FROM film_external_id o WHERE o\.scheme='tmdb'/.test(text))return;
  fired=1;
  sqlite(file,"DELETE FROM film_external_id WHERE film_id='film:gap' AND scheme='tmdb' AND value='81'");
  sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:pair','tmdb','83',1,0)");
  sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r-retired','film:retired','retire','retiredlid','84','5','{}','{"by":"owner","at":"${AT}","source":"t"}','owner_request','{}','${AT}')`);
 }});
 const {clock,FakeDate,crypto}=makeClock(Date.parse('2026-11-09T15:37:00.000Z')),net=makeNetwork(),bucket=makeBucket();
 const ctx=loadContext({net,clock,FakeDate,crypto,extra:{RatingsFilmLabels:{ratingsFilmLabels,ratingsPresentedTitle}}});
 const R=g(ctx,'LetterboxdRatings');
 const labelled=await R.labelledChanges({DB:db,R2:noR2,BUCKET:bucket,LETTERBOXD_USERNAME:'demo-user',...SEPARATE},{added:[
  {id:'gap-lid',title:'Старое имя',year:1900,tmdb:'81',rating:4},
  {id:'pair-lid',title:'Старое имя',year:1900,tmdb:'82',rating:4},
  {id:'retired-lid',title:'Старое имя',year:1900,tmdb:'84',rating:4},
  {id:'still-lid',title:'Черновик',rating:4},
 ],updated:[],rated:[],resolved:[]});
 assert.equal(fired,1,'the current movie set changed before the exact-film read');
 assert.equal(db.calls.batches,0);
 const marker=sqliteSync(['-bail',file],{input:"SELECT generation||' '||cutover FROM film_person_authority WHERE id=1;",encoding:'utf8'});
 assert.equal(marker.status,0);
 assert.match(marker.stdout,/^2 open\b/,'the authority generation stays the generation the read opened');
 const stored=id=>labelled.added.find(item=>item.id===id);
 for(const id of ['gap-lid','pair-lid','retired-lid']){
  const item=stored(id);
  assert.equal(item.title,null,id);
  assert.equal(item.tmdb,null,id);
  assert.equal(item.titleLocked,true,id);
  assert.notEqual(item.title,'Дыра');
  assert.notEqual(item.title,'Пара');
  assert.notEqual(item.title,'Снято');
 }
 assert.equal(stored('gap-lid').year,2001);
 assert.equal(stored('pair-lid').year,2002);
 assert.equal(stored('retired-lid').year,2004);
 assert.equal(stored('still-lid').title,'Только лист');
 assert.equal(stored('still-lid').tmdb,null);
 assert.equal(stored('still-lid').titleLocked,true);
 const filled=R.withIdentityLabels(labelled,new Map([['gap-lid',{title:'Из проверки',tmdb:'81'}],['pair-lid',{title:'Из проверки',tmdb:'82'}],['retired-lid',{title:'Из проверки',tmdb:'84'}]]));
 for(const id of ['gap-lid','pair-lid','retired-lid']){
  assert.equal(filled.added.find(item=>item.id===id).title,null,id);
  assert.equal(filled.added.find(item=>item.id===id).tmdb,null,id);
 }
}

// labelledChanges and withIdentityLabels keep the typed outcome. The published event drops the plan lock.
{
 const file=database();
 film(file,'film:heat',[['letterboxd','heat-1995'],['tmdb','7']]);
 meta(file,'film:heat',1995);dimension(file,'film:heat','Жара');
 film(file,'film:clash',[['letterboxd','clash-lid']]);
 ownerMarker(file);
 ownerEntry(file,'k-a','film:clash','Название А');
 ownerEntry(file,'k-b','film:clash','Название Б');
 film(file,'film:source',[['letterboxd','old-heat'],['tmdb','9']]);
 film(file,'film:survivor',[['tmdb','8']]);
 redirect(file,'film:source','film:survivor');
 dimension(file,'film:survivor','Жара выжившего');
 meta(file,'film:source',1994);
 const T0=Date.parse('2026-11-09T15:37:00.000Z');
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
 const eventAt=new Date(T0-3*3600000).toISOString();
 const eventKey='events/items/'+String(9999999999999-Date.parse(eventAt)).padStart(13,'0')+'-run-1-watchlist.json';
 bucket.set(eventKey,{id:'run-1-watchlist',type:'watchlist',at:eventAt,removed:[{id:'gone-lid',title:'Старое удаление',year:1980}]});
 migrated(bucket,{films:{'gone-lid':{url:'https://letterboxd.com/film/gone-lid/',state:'pending',attempts:0,refs:[{eventKey,resolved:false}]}}});
 const ctx=loadContext({net,clock,FakeDate,crypto,extra:{RatingsFilmLabels:{ratingsFilmLabels,ratingsPresentedTitle}}});
 const R=g(ctx,'LetterboxdRatings');
 const env={DB:d1Standin(file),R2:noR2,BUCKET:bucket,LETTERBOXD_USERNAME:'demo-user',...SEPARATE};
 const labelled=await R.labelledChanges(env,{added:[
  {id:'heat-1995',title:'Старое имя',year:1900,rating:4},
  {id:'clash-lid',title:'Старое имя',rating:3},
  {id:'old-heat',title:'Источник',rating:5},
  {id:'gone-lid',title:null,rating:2},
 ],updated:[],rated:[],resolved:[]});
 const heat=labelled.added.find(item=>item.id==='heat-1995');
 assert.equal(heat.title,'Жара');
 assert.equal(heat.year,1995);
 assert.equal(heat.tmdb,'7');
 assert.equal(heat.titleLocked,true);
 const clash=labelled.added.find(item=>item.id==='clash-lid');
 assert.equal(clash.title,null);
 assert.equal(clash.titleLocked,true);
 const redirected=labelled.added.find(item=>item.id==='old-heat');
 assert.equal(redirected.title,null);
 assert.equal(redirected.year,1994);
 assert.equal(redirected.tmdb,'9');
 assert.equal(redirected.titleLocked,true);
 const gone=labelled.added.find(item=>item.id==='gone-lid');
 assert.equal(gone.title,'Старое удаление');
 assert.equal(gone.year,1980);
 assert.equal(gone.titleLocked,false);
 const identity=new Map([['heat-1995',{title:'Из проверки',year:1,tmdb:'99'}],['clash-lid',{title:'Из проверки',year:1,tmdb:'99'}],['old-heat',{title:'Из проверки',year:1,tmdb:'99'}],['gone-lid',{title:'Из проверки',year:1,tmdb:'99'}]]);
 const filled=R.withIdentityLabels({...labelled,state:'applied',news:2},identity);
 assert.equal(filled.added.find(item=>item.id==='heat-1995').title,'Жара');
 assert.equal(filled.added.find(item=>item.id==='clash-lid').title,null);
 assert.equal(filled.added.find(item=>item.id==='clash-lid').tmdb,null);
 assert.equal(filled.added.find(item=>item.id==='old-heat').title,null);
 assert.equal(filled.added.find(item=>item.id==='gone-lid').title,'Старое удаление','an unresolved id keeps its removal title');
 const event=R.detailsOf({diary:{pageChanges:{1:filled}},removal:{}});
 for(const item of event.details.added)assert.equal(item.titleLocked,undefined);
 assert.equal(event.details.added.find(item=>item.id==='heat-1995').title,'Жара');
 const pageFile=database();
 for(let i=0;i<50;i++){film(pageFile,'film:p'+i,[['letterboxd','page-'+i]]);dimension(pageFile,'film:p'+i,'Страница '+i);}
 const pageDb=d1Standin(pageFile);
 await R.labelledChanges({DB:pageDb,R2:noR2,BUCKET:bucket},{added:Array.from({length:50},(_,i)=>({id:'page-'+i,rating:4})),updated:[],rated:[],resolved:[]});
 // The identity snapshots of one wave travel as read batches (AIR-921). Installed Film/Person gate is two statements (bound marker then schema_contract); the close reads marker rows and does not inventory sqlite_master.
 assert.equal(pageDb.calls.queries+pageDb.calls.statements,27,`a 50-id page took ${pageDb.calls.queries+pageDb.calls.statements} D1 statements`);
 assert.ok(pageDb.calls.queries+pageDb.calls.batches<34,JSON.stringify(pageDb.calls));
}

// A title-read refusal marks the diary page incomplete and still writes the personal fact.
{
 const file=database();
 film(file,'film:move',[['letterboxd','lidA']]);
 dimension(file,'film:move','Жара');
 let gates=0;
 const filmEnv={DB:d1Standin(file,{onQuery:async text=>{if(!/AS marker_rows\b/.test(text))return;if(++gates===3)reopen(file);}}),R2:noR2};
 const T0=Date.parse('2026-11-09T15:37:00.000Z');
 const {clock,FakeDate,crypto}=makeClock(T0),net=makeNetwork(),bucket=makeBucket();
 migrated(bucket);
 net.diary.set(1,diaryPage([diaryRow('lidA',8,'2026-11-08','v1')]));
 const ctx=loadContext({net,clock,FakeDate,crypto,extra:{RatingsFilmLabels:{async ratingsFilmLabels(_env,ids){return ratingsFilmLabels(filmEnv,ids);},ratingsPresentedTitle}}});
 const R=g(ctx,'LetterboxdRatings'),env=baseEnv(bucket,{...SEPARATE});
 const started=await R.start(env,{trigger:'scheduled'});
 let reply;for(let i=0;i<30;i++){reply=await R.step(env,{runId:started.runId});clock.now+=1000;if(reply.nextAction!=='continue')break;}
 assert.equal(reply.state,'finished');
 const event=[...bucket.records.keys()].filter(key=>key.startsWith('events/items/')).map(key=>bucket.records.get(key)).find(item=>item.type==='ratings');
 assert.equal(event.diary.written,1,'the fact is written when the title read refuses');
 assert.equal(event.details.incomplete,true);
 assert.equal(event.details.added,undefined);
}

// The Worker no longer computes a private title, and the diary step still stores only title, year and tmdb.
{
 const worker=fs.readFileSync('src/worker.js','utf8');
 const start=worker.indexOf('async function ratingsFilmLabels');
 const body=worker.slice(start,worker.indexOf('\nasync function',start+1));
 assert.ok(!body.includes('titles.json')&&!body.includes('catalogTitlesFromD1')&&!body.includes('eventFilm('),'ratingsFilmLabels no longer reads a private title');
 assert.match(body,/RatingsFilmLabels\.ratingsFilmLabels\(env,ids\)/);
 const present=worker.slice(worker.indexOf('async function presentRatingsEvents'),worker.indexOf('async function presentEventFilmTitles'));
 assert.ok(present.includes('tmdbForLids'),'a historical line that stored no movie id can still be named from the verified Personal link');
 assert.ok(!present.includes("'tmdb_'+")&&!present.includes('"tmdb_"+'),'the canonical label is not looked up by a Personal movie id');
 const diary=fs.readFileSync('src/letterboxd-ratings.js','utf8');
 assert.match(diary,/ratingsFilmLabels\(env,\s*ids\)/);
 assert.match(diary,/known\.title/);
 const build=fs.readFileSync('build.mjs','utf8');
 assert.equal(build.split("scopedImports('src/ratings-film-labels.js','RatingsFilmLabels'").length,2,'the bridge is scoped once');
}

// A physical row that still spells the requested id is not the Film that now owns the claim.
{
 const file=database();
 film(file,'film:old-lid',[['tmdb','9']]);
 meta(file,'film:old-lid',1994);
 dimension(file,'film:old-lid','Старая строка');
 film(file,'film:current',[['letterboxd','old-lid'],['tmdb','8']]);
 meta(file,'film:current',2010);
 dimension(file,'film:current','Текущий');
 const {map}=await ask(file,['old-lid']);
 const label=map.get('old-lid');
 shape(label);
 assert.equal(label.title,'Текущий');
 assert.equal(label.titleState,'resolved');
 assert.equal(label.year,2010);
 assert.equal(label.tmdb,'8');
 assert.notEqual(label.year,1994);
 assert.notEqual(label.tmdb,'9');
}

// Two Films whose ids and Letterboxd spellings cross. The metadata map must not give one Film the other's year or movie.
{
 const file=database();
 film(file,'film:B',[['letterboxd','C'],['tmdb','9']]);
 meta(file,'film:B',2009);
 dimension(file,'film:B','Би');
 film(file,'film:A',[['letterboxd','B'],['tmdb','8']]);
 meta(file,'film:A',2008);
 dimension(file,'film:A','А');
 const expect=(map,id,title,year,tmdb)=>{
  const label=map.get(id);
  shape(label);
  assert.equal(label.title,title,id);
  assert.equal(label.titleState,'resolved',id);
  assert.equal(label.year,year,id);
  assert.equal(label.tmdb,tmdb,id);
 };
 const forward=['C','B'],backward=['B','C'];
 const first=await ask(file,forward);
 const second=await ask(file,backward);
 assert.deepEqual(forward,['C','B']);
 assert.deepEqual(backward,['B','C']);
 for(const {map} of [first,second]){
  expect(map,'C','Би',2009,'9');
  expect(map,'B','А',2008,'8');
 }
}

// GET /api/events: a stored movie id that is not the current claim is not given that claim's title, and a proven
// owner conflict is visible to the renderer without a stored field. A personal-facts link to the other movie is installed and ignored.
{
 const file=database();
 film(file,'film:old-lid',[]);
 meta(file,'film:old-lid',1994);
 film(file,'film:current',[['letterboxd','old-lid'],['tmdb','8']]);
 meta(file,'film:current',2010);
 dimension(file,'film:current','Текущий');
 ownerMarker(file);
 film(file,'film:clash',[['letterboxd','clash-lid'],['tmdb','3']]);
 meta(file,'film:clash',1999);
 ownerEntry(file,'k-a','film:clash','Название А');
 ownerEntry(file,'k-b','film:clash','Название Б');
 film(file,'film:bare',[['letterboxd','bare-lid'],['tmdb','4']]);
 meta(file,'film:bare',1988);
 film(file,'film:only',[['letterboxd','only-lid']]);
 meta(file,'film:only',1977);
 dimension(file,'film:only','Только лист');
 film(file,'film:open',[['letterboxd','open-lid']]);
 meta(file,'film:open',2001);
 ownerEntry(file,'k-c','film:open','Открытое А');
 ownerEntry(file,'k-d','film:open','Открытое Б');
 film(file,'film:source',[['letterboxd','old-heat'],['tmdb','9']]);
 film(file,'film:survivor',[['tmdb','6']]);
 redirect(file,'film:source','film:survivor');
 dimension(file,'film:survivor','Жара выжившего');
 meta(file,'film:source',1994);
 const at='2026-12-13T12:00:00.000Z';
 const key='events/items/'+String(9999999999999-Date.parse(at)).padStart(13,'0')+'-mix.json';
 const stored={id:'mix',type:'ratings',at,details:{added:[
  {id:'old-lid',title:null,year:1994,tmdb:'9',rating:3},
  {id:'clash-lid',title:null,year:1999,tmdb:'3',rating:1},
  {id:'bare-lid',title:null,year:1988,tmdb:'4',rating:2},
  {id:'old-heat',title:null,year:1994,tmdb:'9',rating:5},
  {id:'gone-lid',title:'Старое удаление',year:1980,rating:2},
  {id:'only-lid',title:null,year:1977,tmdb:'5',rating:4},
  {id:'open-lid',title:null,year:2001,tmdb:'2',rating:4},
  {id:'tmdb_3',title:null,year:1999,tmdb:'3',rating:1},
 ],updated:[],rated:[],resolved:[]}};
 switchEventsToD1(file);
 const refs=stored.details.added.map((film,ord)=>{
  const ref={role:'added',ord,sourceKind:/^tmdb_/.test(film.id)?'tmdb':'letterboxd',sourceRef:film.id,title:film.title??null,year:film.year??null};
  if(film.tmdb!=null)ref.tmdb=String(film.tmdb);
  if(film.rating!=null)ref.rating=film.rating;
  return ref;
 });
 await Store.publishEvent({DB:d1Standin(file)},{id:stored.id,type:'ratings',occurredAt:Store.eventOccurredAt(at),details:{details:{}},refs,sources:[]});
 const bucket=makeBucket();
 bucket.set(key,stored);
 const before=JSON.stringify(bucket.value(key));
 let personal=0;
 const db=d1Standin(file);
 const ctx=vm.createContext({Response,Request,Headers,URL,URLSearchParams,Date,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,btoa,atob,reviewedTitle:()=>null,EPG_GENERATION_KEY:'epg/generation.json',CanonicalCatalogReader,CanonicalReadModel,EventAuthority,EventRecordReader,EventLegacyShape,RatingsFilmLabels:{ratingsFilmLabels,ratingsPresentedTitle},LetterboxdFacts:{async tmdbForLids(){personal+=1;return new Map([['old-lid','8']]);}}});
 vm.runInContext(fs.readFileSync('src/worker.js','utf8').replace('export default','globalThis.worker='),ctx);
 const response=await ctx.worker.fetch(new Request('https://site.example/api/events'),{DB:db,BUCKET:bucket});
 assert.equal(response.status,200);
 const body=await response.json();
 const added=body.events.find(event=>event.id==='mix').details.added;
 const byId=id=>added.find(item=>item.id===id);
 const moved=byId('old-lid');
 assert.equal(moved.title,null);
 assert.equal(moved.tmdb,'9');
 assert.equal(moved.titleState,undefined);
 assert.notEqual(moved.title,'Текущий');
 const clash=byId('clash-lid');
 assert.equal(clash.title,null);
 assert.equal(clash.titleState,'title_conflict');
 assert.equal(clash.tmdb,'3');
 const bare=byId('bare-lid');
 assert.equal(bare.title,null);
 assert.equal(bare.titleState,undefined);
 const redirected=byId('old-heat');
 assert.equal(redirected.title,null);
 assert.notEqual(redirected.title,'Жара выжившего');
 assert.equal(redirected.tmdb,'9');
 assert.equal(byId('gone-lid').title,'Старое удаление');
 const only=byId('only-lid');
 assert.equal(only.title,null);
 assert.equal(only.titleState,undefined);
 assert.equal(only.tmdb,'5');
 assert.notEqual(only.title,'Только лист');
 const open=byId('open-lid');
 assert.equal(open.title,null);
 assert.equal(open.titleState,undefined,'a conflict is not shown when the stored movie is not that Film\'s claim');
 assert.equal(open.tmdb,'2');
 assert.equal(byId('tmdb_3').titleState,'title_conflict');
 assert.equal(personal,0,'the personal-facts link is not read');
 assert.equal(JSON.stringify(bucket.value(key)),before,'the stored event is not rewritten');
 assert.ok(db.calls.queries>0||db.calls.batches>0,'this page reads D1 event_record and the shared Events title proof');
 const page=vm.createContext({URL,URLSearchParams,Set,Map,Date,Intl,document:{querySelector:()=>null,querySelectorAll:()=>[]},window:{location:{href:'https://iptv.example/'}}});
 vm.runInContext(scoped('src/domain/film-search.js','FilmSearch')+'\n'+fs.readFileSync('public/return-home.js','utf8')+'\n'+fs.readFileSync('public/app.js','utf8').replace(/init\(\);\s*$/,''),page);
 page.details=body.events.find(event=>event.id==='mix').details;
 const html=vm.runInContext('ratingsDetailsHTML(details)',page);
 assert.match(html,/Названия расходятся \(1999\)/);
 assert.match(html,/Название недоступно/);
 assert.ok(!html.includes('Текущий')&&!html.includes('Жара выжившего')&&!html.includes('Старая строка')&&!html.includes('Только лист'));
 assert.ok(html.includes('Старое удаление'));
}

console.log('ratings-film-labels: ok');
