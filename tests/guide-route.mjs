// AIR-1043 (ADR 0284, implementation item 3): GET/HEAD /api/guide/index and /api/guide/cards on the real migration chain and through the built Worker.
// Offline scratch sqlite only: no Cloudflare, no provider, no network.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {world,exec,q,AT} from './support/person-search-fixture.mjs';
import {guideCards,guideIndex} from '../src/guide-route.js';
import {commitImport,planImport,setOwnerCategory} from '../src/epg-channel-d1.js';
import {PREDICTION_WIRING_LINE} from '../scripts/bundle-scope.mjs';

globalThis.fetch=()=>{throw new Error('network is forbidden for the guide routes');};
const NOW=Date.now(),H=3600000;
const F=[1,2,3].map(n=>'film:tmdb:'+(1000+n));
const file=world();
exec(file,F.map((film,n)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (${q(film)},1,${q('tmdb:'+(1001+n))},${q('Original '+n)},'${AT}');`
 +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(film)},'tmdb','${1001+n}',1,0);`
 +`INSERT INTO film_metadata (film_id,schema_version,year,runtime,genres_json,payload_json,updated_at) VALUES (${q(film)},1,2020,${n?'NULL':100},'["Drama"]','{}','${AT}');`).join('\n'));
const generation=`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('run-1','published','${AT}','${'a'.repeat(64)}','${AT}','${AT}');`;
const show=(n,channel,start,end=start+2*H,basis='discovery',reason=null)=>`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id) VALUES ('run-1','tmdb_${1001+n}',${q(channel)},${start},${end??'NULL'},${q('Row '+channel)},'T',${q(basis)},${q(reason)},NULL,'${1001+n}',${q(F[n])});`;
const BASE=Math.floor(NOW/1000)*1000;
exec(file,"UPDATE started_authority SET mode='d1',generation=1 WHERE id=1;"+generation
 +"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run-1',generation=5;"
 +show(0,'ch001',BASE-4*H)+show(1,'ch002',BASE+3*H,null,'title_duration','r')+show(0,'ch002',BASE+100*H)+show(2,'ch003',BASE+5*H)+show(2,'ch009',BASE+6*H));
const copy=(name,sql='')=>{const next=file.replace(/\.sqlite$/,'-'+name+'.sqlite');fs.copyFileSync(file,next);if(sql)exec(next,sql);return next;};
const bare=copy('bare');

// The channel catalog through its own writers: ch001 and ch009 by the provider category, ch002 moved by the owner, ch003 without one, ch004 without any show.
const db={DB:d1Standin(file)};
const planned=planImport({groups:[{name:'Кино',policy:'discover'},{name:'Спорт',policy:'known_only'}],entries:[['tvg_1','Первый','Спорт'],['tvg_2','Второй','Спорт'],['tvg_3','Третий',null],['tvg_4','Пустой','Кино'],['tvg_9','Девятый','Спорт']].map(([sourceId,name,group])=>({sourceId,name,group}))});
assert.equal((await commitImport(db,{expectedRevision:0,sourceSha256:'b'.repeat(64),plan:planned,now:AT})).ok,true);
assert.equal((await setOwnerCategory(db,{expectedRevision:1,channelId:'ch002',categoryKey:'кино',now:AT})).ok,true);
const sha=()=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),before=sha();
const params=query=>new URLSearchParams(query);
const sec=ms=>ms/1000;

// ---- index ----
{
 const {status,body}=await guideIndex(db,params(''),{nowMs:NOW});
 assert.equal(status,200);
 assert.deepEqual(Object.keys(body),['asOf','epoch','state','reasons','window','categories','channels','films','facts','selected']);
 assert.deepEqual([body.asOf,body.state,body.reasons,body.window,body.selected],[NOW,'complete',[],{fromMs:NOW-72*H,toMs:NOW+168*H},null]);
 assert.deepEqual(body.categories,[{key:'кино',name:'Кино',position:0},{key:'спорт',name:'Спорт',position:1}]);
 assert.deepEqual(body.films,[[F[0],100,0,null],[F[1],null,0,null],[F[2],null,0,null]]);
 assert.deepEqual(body.facts,{watchlist:'ok',watched:'unavailable'});
 const flags={basis:'discovery',matchReason:null};
 assert.deepEqual(body.channels,[
  {channelId:'ch001',name:'Первый',category:'спорт',shows:[[sec(BASE-4*H),sec(BASE-2*H),0,flags]]},
  {channelId:'ch002',name:'Второй',category:'кино',shows:[[sec(BASE+3*H),null,1,{basis:'title_duration',matchReason:'r'}],[sec(BASE+100*H),sec(BASE+102*H),0,flags]]},
  {channelId:'ch003',name:'Третий',category:null,shows:[[sec(BASE+5*H),sec(BASE+7*H),2,flags]]},
  {channelId:'ch009',name:'Девятый',category:'спорт',shows:[[sec(BASE+6*H),sec(BASE+8*H),2,flags]]},
 ]);
 const chosen=async channel=>{const answer=await guideIndex(db,params('channel='+encodeURIComponent(channel)),{nowMs:NOW});assert.deepEqual(answer.body.channels,body.channels,'the parameter does not filter');return answer.body.selected;};
 assert.deepEqual(await chosen('ch004'),{channelId:'ch004',name:'Пустой',known:true});
 assert.deepEqual(await chosen('ch777'),{channelId:'ch777',name:null,known:false});
 for(const bad of ['channel=','channel=a%0Ab','channel=ch001&channel=ch002','channel='+'x'.repeat(101)])assert.deepEqual(await guideIndex(db,params(bad)),{status:400,body:{state:'invalid',reason:'invalid_channel'}},bad);

 // Without the channel catalog: the names on the rows, one group, partial.
 const closed=await guideIndex({DB:d1Standin(bare,{rewrite:sql=>sql.replaceAll('epg_channel_revision','no_such_table')})},params('channel=ch777'),{nowMs:NOW});
 assert.deepEqual([closed.status,closed.body.state,closed.body.reasons,closed.body.categories,closed.body.channels.map(channel=>[channel.name,channel.category])],
  [200,'partial',['channel_catalog_unavailable'],[],['ch001','ch002','ch003','ch009'].map(id=>['Row '+id,null])]);
 assert.deepEqual(closed.body.selected,{channelId:'ch777',name:null,known:true});

 assert.deepEqual(await guideIndex({DB:d1Standin(copy('none','UPDATE published_epg_authority SET programme_run_id=NULL;'))},params('')),{status:503,body:{state:'unavailable',reason:'no_published_generation'}});
 assert.equal((await guideIndex({},params(''))).status,503);
}

// ---- index: the Watchlist and watched marks (AIR-1044) ----
{
 const fact=(film,kind,value,n)=>`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES (${q(film)},'${kind}',${value},'${AT}','letterboxd_export','k','${String(n).padStart(64,'0')}',1,'${AT}');`;
 // F0: in the Watchlist, explicit watched=0. F1: watched. F2: a stored rating only.
 const marked=copy('facts',`INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',3,3,'${AT}');`
  +`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(F[0])},'${AT}');`+fact(F[0],'watched',0,1)+fact(F[1],'watched',1,2)+fact(F[2],'rating',4,3));
 const read=async rewrite=>{
  const {status,body}=await guideIndex({DB:d1Standin(marked,rewrite?{rewrite}:{})},params(''),{nowMs:NOW});
  assert.deepEqual([status,body.state,body.reasons],[200,'complete',[]]);
  return [body.facts,body.films.map(film=>film.slice(2))];
 };
 const both={watchlist:'ok',watched:'ok'},noList={watchlist:'unavailable',watched:'ok'},noWatched={watchlist:'ok',watched:'unavailable'};
 assert.deepEqual(await read(),[both,[[1,0],[0,1],[0,1]]]);
 const listless=[noList,[[null,0],[null,1],[null,1]]],unseen=[noWatched,[[1,null],[0,null],[0,null]]];
 assert.deepEqual(await read(sql=>sql.replaceAll('watchlist_membership_authority','no_such_table')),listless,'no Watchlist marker');
 assert.deepEqual(await read(sql=>sql.replace('SELECT film_id FROM watchlist_film','SELECT film_id FROM no_such_table')),listless,'the membership statement fails');
 assert.deepEqual(await read(sql=>sql.replace('FROM personal_stage WHERE','FROM no_such_table WHERE')),unseen,'no Personal authority');
 assert.deepEqual(await read(sql=>sql.replace('FROM personal_fact x','FROM no_such_table x')),unseen,'the watched statement fails');
 // The closing fence: an authority that moved between the two reads says nothing.
 let asked=0;
 assert.deepEqual(await read(sql=>sql.startsWith('SELECT mode,generation FROM watchlist_membership_authority')&&++asked>1?sql.replace('generation FROM','generation+1 AS generation FROM'):sql),listless,'the Watchlist marker moved');
}

// ---- cards ----
{
 const {status,body}=await guideCards(db,params([['film',F[0]],['film','film:tmdb:404']]),{nowMs:NOW});
 assert.deepEqual([status,Object.keys(body),body.asOf],[200,['asOf','epoch','films'],NOW]);
 assert.equal(body.epoch,(await guideIndex(db,params(''))).body.epoch);
 const first=body.films[F[0]];
 assert.deepEqual(Object.keys(first),['filmId','title','titleState','originalTitle','year','runtime','genres','synopsis','poster','metadata','links','credits','prediction','chips','personal','watchlist','started']);
 assert.deepEqual([first.filmId,first.title,first.titleState,first.originalTitle,first.year,first.runtime,first.genres,first.links,first.prediction,first.chips,first.watchlist],
  [F[0],null,'title_missing','Original 0',2020,100,['Drama'],{state:'present',tmdbId:'1001'},{state:'unavailable'},{state:'unavailable',moodIds:[],moodGroups:[],plotMechanics:[]},{state:'absent',member:false}]);
 assert.deepEqual([first.personal.rating,first.started],[null,{state:'present',id:'tmdb_1001'}]);
 assert.deepEqual(body.films['film:tmdb:404'],{state:'unavailable',reason:'film_absent'});
 for(const bad of [[],[['film','tmdb_1']],Array.from({length:25},(_,n)=>['film','film:tmdb:'+n])])assert.deepEqual(await guideCards(db,params(bad)),{status:400,body:{state:'invalid',reason:'invalid_film'}});
 const moved=await guideCards({DB:d1Standin(bare,{rewrite:sql=>sql.replaceAll('published_epg_authority','no_such_table')})},params([['film',F[0]]]));
 assert.deepEqual([moved.status,moved.body.epoch,moved.body.films[F[0]].filmId],[200,null,F[0]]);
}
assert.equal(sha(),before,'the reads left the database byte for byte unchanged');

// ---- the built Worker ----
const bucket=()=>{const objects=new Map();return {get:async()=>null,head:async()=>null,put:async(key,value)=>{objects.set(key,value);},list:async()=>({objects:[],truncated:false})};};
const served=(worker,env)=>(url,init)=>worker.fetch(new Request('https://x.test'+url,init),env,{waitUntil(){}});
const built=workerBundle().index;
{
 const worker=(await import(pathToFileURL(built))).default,at=copy('worker'),store=bucket();
 const ask=served(worker,{DB:d1Standin(at),BUCKET:store,IPTV_DATA:store,R2:store});
 const index=await ask('/api/guide/index?channel=ch002'),listed=await index.json();
 assert.deepEqual([index.status,index.headers.get('cache-control'),listed.selected.name,listed.channels.length],[200,'no-store','Второй',4]);
 const head=await ask('/api/guide/index',{method:'HEAD'});assert.deepEqual([head.status,await head.text()],[200,'']);
 assert.equal((await ask('/api/guide/index?channel=')).status,400);
 assert.equal((await ask('/api/guide/cards')).status,400);
 assert.equal((await ask('/api/guide/cards?film=x',{method:'HEAD'})).status,400);
 const answer=await ask('/api/guide/cards?film='+encodeURIComponent(F[1])),cards=await answer.json(),card=cards.films[F[1]];
 assert.equal(answer.status,200);assert.equal(cards.epoch,listed.epoch);
 // The Worker's prediction seam is dormant (`legacy`), so there is no scoped prediction reader: typed unavailable, never "no prediction".
 assert.deepEqual([card.prediction.state,card.chips.state],['unavailable','unavailable']);
 // The «started» mark of a card of a Film outside the Watchlist is accepted by the existing POST /api/started.
 assert.deepEqual([card.watchlist.member,card.started],[false,{state:'present',id:'tmdb_1002'}]);
 const marked=await ask('/api/started',{method:'POST',body:JSON.stringify({id:card.started.id,started:true})});
 assert.deepEqual([marked.status,await marked.json()],[200,{id:'tmdb_1002',started:true}]);
 const again=(await (await ask('/api/guide/cards?film='+encodeURIComponent(F[1]))).json()).films[F[1]];
 assert.deepEqual(again.started,{state:'present',id:'tmdb_1002'});
 assert.deepEqual((await (await ask('/api/started')).json()).ids,['tmdb_1002'],'on or off is read from the existing route');
}
// The marks through the bundled Worker: its own scope supplies the fact readers.
{
 const worker=(await import(pathToFileURL(built))).default,store=bucket();
 const ask=served(worker,{DB:d1Standin(file.replace(/\.sqlite$/,'-facts.sqlite')),BUCKET:store,IPTV_DATA:store,R2:store});
 const listed=await (await ask('/api/guide/index')).json();
 assert.deepEqual([listed.facts,listed.films.map(film=>film.slice(2))],[{watchlist:'ok',watched:'ok'},[[1,0],[0,1],[0,1]]]);
}
// The `film_id` route of the same bundle (the seam of the wiring line replaced): the card route reaches the scoped prediction reader with the Worker's chip functions.
{
 const source=fs.readFileSync(built,'utf8');assert.ok(source.includes(PREDICTION_WIRING_LINE));
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-guide-route-')),flipped=path.join(dir,'index.mjs');
 process.on('exit',()=>{try{fs.rmSync(dir,{recursive:true,force:true});}catch{/* best effort */}});
 fs.writeFileSync(flipped,source.replace(PREDICTION_WIRING_LINE,"const PredictionWiring=FilmPredictionWiring.createPredictionWiring({route:async()=>({route:'film_id',token:'test'}),planner:null,context:null,recovery:null});"));
 const worker=(await import(pathToFileURL(flipped))).default,store=bucket();
 const ask=served(worker,{DB:d1Standin(copy('film-id')),BUCKET:store,IPTV_DATA:store,R2:store});
 const card=(await (await ask('/api/guide/cards?film='+encodeURIComponent(F[0]))).json()).films[F[0]];
 assert.deepEqual([card.prediction,card.chips.state],[{state:'absent'},'absent']);
}
console.log('guide-route: all sections passed');
