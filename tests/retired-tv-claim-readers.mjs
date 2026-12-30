// ADR 0057 correction, the stored shape of the four Films moved from movie to TV (film:1IUo, 3tCe, daU4, g97G): a trusted `tmdb_tv`, the old movie id kept as an UNTRUSTED `tmdb` row and
// an owner retirement in the append-only ledger. A retired claim is history, never a conflicting identity: every identity reader must agree with the Film resolver. Real conflicts stay refused.
// Offline: a migrated sqlite D1 stand-in. No network, no production read.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {
 catalogEventFilmTitles,
 catalogFilmIdentityBridge,
 catalogFilmIdentityProofs,
 catalogMetadataFromD1,
 catalogReaderGate,
 catalogStartedFilm,
 catalogSurfaceTitles,
 catalogWatchlistFactsFromD1,
 eventFilmKey,
} from '../src/canonical-catalog-reader.js';
import {resolveFilmIdentity} from '../src/film-aggregate-resolver.js';
import {resolveConsumerItems} from '../src/personal-consumer-route.js';
import {readCanonicalFilmRows} from '../src/prediction-recovery-intent.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-retired-tv-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const run=(file,text)=>{const r=sqlite(file,text);assert.equal(r.status,0,r.stderr);};
const template=path.join(root,'template.sqlite');
run(template,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
run(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
let n=0;
function open(){
 const file=path.join(root,'r-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 run(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1");
 run(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 return file;
}
const T='2026-12-20T21:00:00.000Z';
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
function film(file,{id,canonical=null,claims=[]}){
 run(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (${q(id)},1,${q(canonical)},'Mini series',${q(T)});`
  +claims.map(([scheme,value,trusted=1,conflicting=0])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`).join(''));
}
const retire=(file,filmId,movie,tv,lid)=>run(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,input_sha256,supersedes_seq,payload_json,recorded_at) VALUES ('r-${movie}',${q(filmId)},'retire',${q(lid)},'${movie}','${tv}','{}','{"by":"owner","at":"${T}","source":"t"}','owner_request',NULL,NULL,'{}','${T}')`);
const titles=()=>async ids=>({titles:new Map(ids.map(id=>[id,{value:'Title of '+id,tier:'automatic'}]))});
// Exactly what applyTmdbRetirement leaves in D1.
function corrected(file){
 film(file,{id:'film:1IUo',canonical:'tmdb_tv:9687',claims:[['letterboxd','1IUo'],['tmdb','17266',0,0],['tmdb_tv','9687']]});
 retire(file,'film:1IUo','17266','9687','1IUo');
}
const counting=file=>{const calls=[];return {env:{DB:d1Standin(file,{onQuery:async text=>{calls.push(text);}})},calls};};
const ID='film:1IUo';

{
 const file=open(),env={DB:d1Standin(file)};
 corrected(file);
 const gate=await catalogReaderGate(env);
 // the Film page resolver is the reference verdict
 const page=await resolveFilmIdentity(env,'1IUo');
 assert.equal(page.verdict,'found');
 assert.deepEqual([page.authorized.tmdb_movie,page.authorized.tmdb_tv],[[],['9687']]);
 assert.deepEqual((await catalogFilmIdentityProofs(env,[ID])).get(ID),{state:'ok',tmdb:null,tmdbTv:'9687',lid:'1IUo',retiredTmdb:['17266']});
 assert.deepEqual(await catalogFilmIdentityBridge(env,'1IUo'),{state:'ok',filmId:ID,tmdb:null,tmdbTv:'9687',lid:'1IUo'});
 assert.equal((await catalogStartedFilm(env,'1IUo')).state,'found');
 // Event links (a stored reference states the movie id Letterboxd still shows) and programme / Watchlist slot links
 for(const tmdb of [undefined,'17266']){
  const shown=await catalogEventFilmTitles(env,[{scheme:'letterboxd',value:'1IUo',tmdb}],titles());
  assert.equal(shown.get(eventFilmKey('letterboxd','1IUo',tmdb??'')),'Title of '+ID,'event reference, stated movie '+tmdb);
  assert.equal((await catalogSurfaceTitles(env,[{id:'1IUo',tmdbId:tmdb??null}],titles())).get('1IUo').filmId,ID,'slot, stated movie '+tmdb);
 }
 const meta=(await catalogMetadataFromD1(env,['1IUo'],gate))['1IUo'];
 assert.deepEqual([meta.tmdbId,meta.identityBlocked],[null,undefined]);
 assert.deepEqual((await catalogWatchlistFactsFromD1(env,['1IUo'],gate)).get('1IUo').tmdbTv,'9687');
 // personal history / diary attribution: by lid, with or without the old movie id beside it
 for(const tmdbId of [undefined,'17266']){
  const [item]=await resolveConsumerItems(env,[{key:'1IUo',letterboxd:'1IUo',tmdbId}]);
  // AIR-1302: the retired movie id is no claim, but listing evidence stored under it is still this Film's.
  assert.deepEqual([item.filmId,item.sourceKeys],[ID,['letterboxd:1IUo','tmdb:17266']],'personal, stated movie '+tmdbId);
 }
 const recovery=(await readCanonicalFilmRows(env,[ID])).films.get(ID);
 assert.deepEqual([recovery.claimConflict,recovery.tmdb,recovery.lid],[false,null,'1IUo']);
 // the retired movie id itself is still no identity: a reference by it names no Film
 assert.equal((await catalogEventFilmTitles(env,[{scheme:'tmdb',value:'17266'}],titles())).size,0);
 assert.equal((await resolveConsumerItems(env,[{key:'tmdb_17266'}]))[0].filmId,null);
 assert.notEqual((await catalogFilmIdentityBridge(env,'tmdb_17266')).state,'ok');
 // another stated movie id is still a disagreement
 assert.equal((await catalogEventFilmTitles(env,[{scheme:'letterboxd',value:'1IUo',tmdb:'555'}],titles())).size,0);
 assert.equal((await resolveConsumerItems(env,[{key:'1IUo',letterboxd:'1IUo',tmdbId:'555'}]))[0].filmId,null);
}

// Real conflicts stay refused, each beside the correct shape.
async function refused(name,arrange,{personal=true}={}){
 const file=open(),env={DB:d1Standin(file)};
 arrange(file);
 assert.notEqual((await catalogFilmIdentityProofs(env,[ID])).get(ID).state,'ok',name+': proofs');
 assert.notEqual((await catalogFilmIdentityBridge(env,'1IUo')).state,'ok',name+': bridge');
 assert.equal((await catalogSurfaceTitles(env,[{id:'1IUo'}],titles())).get('1IUo').filmId,null,name+': slot');
 // the personal reader reads movie and Letterboxd claims only (unchanged here)
 if(personal)assert.equal((await resolveConsumerItems(env,[{key:'1IUo',letterboxd:'1IUo'}]))[0].filmId,null,name+': personal');
}
const base=claims=>file=>film(file,{id:ID,canonical:'tmdb_tv:9687',claims:[['letterboxd','1IUo'],['tmdb_tv','9687'],...claims]});
await refused('untrusted movie claim with no retirement',base([['tmdb','17266',0,0]]));
await refused('conflicting movie claim with no retirement',base([['tmdb','17266',0,1]]));
await refused('retirement of another movie id',file=>{base([['tmdb','17266',0,0]])(file);retire(file,ID,'555','9687','1IUo');});
await refused('a restored retirement',file=>{corrected(file);run(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,input_sha256,supersedes_seq,payload_json,recorded_at) SELECT 'restore',film_id,'restore',lid,movie_id,tv_id,evidence_json,confirmation_json,origin,NULL,seq,'{}','${T}' FROM tmdb_retirement_decision`);});
await refused('a second, unretired untrusted movie claim',file=>{corrected(file);run(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(ID)},'tmdb','999',0,0)`);});
await refused('an untrusted TV claim',file=>{corrected(file);run(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(ID)},'tmdb_tv','999',0,0)`);},{personal:false});
await refused('two trusted TV values',file=>{corrected(file);run(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(ID)},'tmdb_tv','999',1,0)`);},{personal:false});
await refused('the TV id claimed elsewhere',file=>{corrected(file);film(file,{id:'film:other',claims:[['tmdb_tv','9687',0,0]]});},{personal:false});

// No added read for a Film without an untrusted movie claim, and at most one for a Film with it.
{
 const file=open();
 film(file,{id:'film:tmdb:1',canonical:'tmdb:1',claims:[['tmdb','1'],['letterboxd','plain']]});
 corrected(file);
 const plain=counting(file);
 await catalogFilmIdentityBridge(plain.env,'plain');
 assert.equal(plain.calls.filter(text=>text.includes('tmdb_retirement_decision')).length,0);
 const tv=counting(file);
 await catalogFilmIdentityBridge(tv.env,'1IUo');
 assert.equal(tv.calls.filter(text=>text.includes('tmdb_retirement_decision')).length,1);
 const both=counting(file);
 await catalogFilmIdentityProofs(both.env,['film:tmdb:1',ID]);
 assert.equal(both.calls.filter(text=>text.includes('tmdb_retirement_decision')).length,1);
}

console.log('retired-tv-claim-readers: ok');
