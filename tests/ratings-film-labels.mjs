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
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {displayTitles} from '../src/canonical-read-model.js';
import {ratingsFilmLabels,ratingsPresentedTitle} from '../src/ratings-film-labels.js';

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

// A redirect source is labelled with the survivor's title.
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
 assert.equal(label.title,'Жара');
 assert.equal(label.titleState,'resolved');
 assert.notEqual(label.title,'Источник');
 assert.equal(label.year,1994,'year stays on the metadata read of the id, which does not follow the redirect');
 assert.equal(label.tmdb,'9');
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

// The Worker no longer computes a private title, and the diary step still stores only title, year and tmdb.
{
 const worker=fs.readFileSync('src/worker.js','utf8');
 const start=worker.indexOf('async function ratingsFilmLabels');
 const body=worker.slice(start,worker.indexOf('\nasync function',start+1));
 assert.ok(!body.includes('titles.json')&&!body.includes('catalogTitlesFromD1')&&!body.includes('eventFilm('),'ratingsFilmLabels no longer reads a private title');
 assert.match(body,/RatingsFilmLabels\.ratingsFilmLabels\(env,ids\)/);
 const diary=fs.readFileSync('src/letterboxd-ratings.js','utf8');
 assert.match(diary,/ratingsFilmLabels\(env,\s*ids\)/);
 assert.match(diary,/known\.title/);
 const build=fs.readFileSync('build.mjs','utf8');
 assert.equal(build.split("scopedImports('src/ratings-film-labels.js','RatingsFilmLabels'").length,2,'the bridge is scoped once');
}

console.log('ratings-film-labels: ok');
