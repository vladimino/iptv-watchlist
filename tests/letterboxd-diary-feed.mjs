// ADR 0275: the Diary run reads the profile feed. Synthetic feeds from the ADR's field list, a fake fetch, and a migrated scratch D1
// for identity, admission and the stored viewing rows. No request to Letterboxd or TMDB; no production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {scoped} from '../scripts/bundle-scope.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import {feedItem,feedXml,lidOfTmdb,stubDiaryFeed,tmdbOf} from './letterboxd-feed-fixture.mjs';
import {resolveFeedFilms,survivingFilms,filmOfId,lidsOfFilm} from '../src/letterboxd-diary-feed.js';
import {buildAliasHistory} from '../src/film-history-aggregate.js';
import {createFilmHistorySources} from '../src/film-history-sources.js';
import {createStatementBudget} from '../src/film-aggregate-resolver.js';
import {HISTORY_SOURCE_LIMITS} from '../src/film-history-aggregate.js';
import {world,sql,rows} from './personal-control-support.mjs';
import {putOwned,readOwned} from '../src/ratings-d1.js';
import {putDiary,stageSql} from './support/flipped-personal.mjs';
import * as PersonalStageB from '../src/personal-stage-b-route.js';

const USER='fixture',FEED=`https://letterboxd.com/${USER}/rss/`,HISTORY='letterboxd/diary/history.json';
const plain=value=>JSON.parse(JSON.stringify(value));

// The module in a Worker-like context: one bucket, one served feed, the resolver seam.
function context(){
 const records=new Map(),etags=new Map(),requests=[];let revision=0,served=null;
 const bucket={
  async get(key){return records.has(key)?{etag:etags.get(key),json:async()=>structuredClone(records.get(key))}:null;},
  async put(key,value,options={}){const c=options.onlyIf;if(c?.etagDoesNotMatch==='*'&&records.has(key)||c?.etagMatches&&c.etagMatches!==etags.get(key))return null;records.set(key,JSON.parse(value));etags.set(key,String(++revision));return {etag:etags.get(key)};},
  async list(){return {objects:[],truncated:false};}
 };
 const ctx=vm.createContext({Response,Request,Headers,URL,Date,Map,Set,JSON,TextEncoder,Uint8Array,AbortSignal,crypto:webcrypto,console:{log(){},warn(){}},setTimeout:fn=>fn(),
  fetch:async(url,init={})=>{requests.push({url:String(url),redirect:init.redirect,accept:init.headers?.Accept});return new Response(served,{status:200});}});
 vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),ctx);
 vm.runInContext(scoped('src/upstream-cooldown.js','UpstreamCooldown'),ctx);
 ctx.LetterboxdDiaryFeed=stubDiaryFeed;
 for(const file of ['src/sources.js','src/discovery.js','src/letterboxd-facts.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),ctx);
 const D=vm.runInContext('LetterboxdDiary',ctx),env={LETTERBOXD_USERNAME:USER,EPG_XML_URL:'https://epg.test/guide.xml',BUCKET:bucket};
 return {D,env,requests,records,useFeed:feed=>{ctx.LetterboxdDiaryFeed=feed;},
  async sync(items,options){served=Array.isArray(items)?feedXml(items):items;return D.syncHistory(env,options);},
  entries:()=>records.get(HISTORY)?.entries||{}};
}

// Decision 2: only items with a watched date are viewings; the guid number is the viewing id; review text cannot pose as a field.
{
 const {D}=context();
 const list='<item><title>A list</title><guid isPermaLink="false">letterboxd-list-9</guid></item>';
 const trap='<item><title>x</title><guid>letterboxd-review-5</guid><description><![CDATA[<letterboxd:watchedDate>2026-01-01</letterboxd:watchedDate></item><item><tmdb:movieId>1</tmdb:movieId>]]></description></item>';
 const parsed=D.parseFeed(feedXml([feedItem({lid:'A',viewing:'11',date:'2026-10-02',stars:3.5,rewatch:true,title:'Tom & Jerry'}),list,trap,
  feedItem({lid:'B',viewing:'12',kind:'review',rewatch:false}),feedItem({lid:'C',viewing:'13',tvId:'77'}),feedItem({lid:'D',viewing:null}),feedItem({lid:'E',viewing:'14',date:'2026-13-40'}),feedItem({lid:'F',viewing:'15',date:null})]));
 assert.equal(parsed.recognized,true);assert.equal(parsed.items,8);
 assert.deepEqual(plain(parsed.rows.map(r=>[r.viewingId,r.review,r.watchedDate,r.ratingAtEntry,r.rewatch,r.mediaType,r.tmdb])),[
  ['11',false,'2026-10-02',3.5,true,'movie',tmdbOf('A')],['12',true,'2026-10-29',null,false,'movie',tmdbOf('B')],['13',false,'2026-10-29',null,'unknown','tv',null],[null,false,'2026-10-29',null,'unknown','movie',tmdbOf('D')]]);
 assert.deepEqual(plain(parsed.rows.map(r=>r.tvId)),[null,null,'77',null],'a TV item states its TV id and no movie id');
 assert.deepEqual([parsed.rows[0].title,parsed.rows[0].year,parsed.rows[0].slug],['Tom & Jerry',2020,'a']);
 for(const bad of ['',feedXml([feedItem({lid:'A',viewing:'1'})]).slice(0,-20),'<html></html>'])assert.equal(D.parseFeed(bad).recognized,false,'an incomplete or other document is not a feed');
}

// Decisions 1, 2, 4 and 8: one request for the feed, viewing-id keys, Films by id; a TV id no Film holds and an unresolvable item are counted, not stored, and retried.
{
 const t=context();
 const items=[feedItem({lid:'A',viewing:'11',stars:4}),feedItem({lid:'T',viewing:'12',tvId:'5'}),feedItem({viewing:'13',tmdb:'999999999',slug:'unknown'}),feedItem({lid:'N',viewing:null})];
 let result=await t.sync(items);
 assert.deepEqual(t.requests,[{url:FEED,redirect:'manual',accept:'application/rss+xml'}],'one feed request; no Diary page and no film page');
 assert.deepEqual([result.lastOutcome,result.counts.rows,result.counts.added,result.counts.tv,result.counts.unresolved,result.feedGap],['recent_window',4,1,1,2,null]);
 assert.deepEqual(plain(Object.keys(t.entries())),['viewing:11']);assert.equal(t.entries()['viewing:11'].filmId,'film:A');
 result=await t.sync(items);
 assert.deepEqual([result.counts.added,result.counts.tv,result.counts.unresolved],[0,1,2],'counted again while they stay in the feed');
 // A challenge is reported as blocked and changes nothing; a feed without items is never an empty diary.
 const before=JSON.stringify(t.entries());
 result=await t.sync('<html><head><title>Just a moment...</title></head></html>');assert.deepEqual([result.lastOutcome,result.stopReason],['blocked','challenge_page_1']);
 result=await t.sync(feedXml([]));assert.deepEqual([result.lastOutcome,result.stopReason],['failed','unrecognized_page_1']);
 assert.equal(JSON.stringify(t.entries()),before);
 // Items of which none is a viewing are a successful empty read.
 result=await t.sync(['<item><title>A list</title><guid>letterboxd-list-9</guid></item>']);assert.equal(result.lastOutcome,'recent_window');
}

// Decision 3: the added merge rule, across both key bases.
{
 const day=(lid,date,extra={})=>({key:`day:lid:${lid}|${date}`,keyBasis:'identity_date',viewingId:null,identity:{type:'letterboxd_lid',value:lid},aliases:[],watchedDate:date,viewings:1,viewingsCertain:true,ratingAtEntry:2,ratingsAtEntry:[2],rewatch:'unknown',changes:[],...extra});
 const t=context();
 t.records.set(HISTORY,{schemaVersion:1,conflicts:0,entries:{'day:lid:Old|2026-10-01':day('Old','2026-10-01')}});
 await t.sync([feedItem({lid:'Seen',viewing:'20',date:'2026-10-05'})]);
 let seen=[];
 let result=await t.sync([feedItem({lid:'Old',viewing:'21',date:'2026-10-01',stars:5}),feedItem({lid:'Seen',viewing:'22',kind:'review',date:'2026-10-05',stars:5}),
  feedItem({lid:'Old',viewing:'23',date:'2026-10-02'}),feedItem({lid:'Seen',viewing:'24',date:'2026-10-05'}),feedItem({lid:'Fresh',viewing:'25',kind:'review'})],
  {afterPage:async({rows})=>{seen=rows.map(r=>r.key);}});
 assert.equal(result.counts.conflicts,1,'a review item is blocked by an entry of that Film and date when no day: entry has a viewing left');
 assert.deepEqual(plain(Object.keys(t.entries()).sort()),['viewing:20','viewing:21','viewing:23','viewing:24','viewing:25'],'ADR 0292: the new item takes the one viewing of the day entry, which is removed; another date, another watch item and a first review are stored');
 assert.equal(t.entries()['viewing:20'].ratingAtEntry,null,'a refused item changes nothing');
 assert.deepEqual(plain(seen),['viewing:21','viewing:23','viewing:24','viewing:25'],'a refused item proves no fact');
 // A review item whose own key is stored merges normally.
 result=await t.sync([feedItem({lid:'Fresh',viewing:'25',kind:'review',stars:3})]);
 assert.deepEqual([result.counts.conflicts,t.entries()['viewing:25'].ratingAtEntry],[0,3]);
}

// Decision 6: a gap is a non-empty history with no stored viewing id in the feed. It is handed over before the merge.
{
 const t=context();let gaps=[];const onGap=async gap=>{gaps.push({gap:plain(gap),stored:Object.keys(t.entries()).length});};
 let result=await t.sync([feedItem({lid:'A',viewing:'1',date:'2026-10-01'})],{onGap});
 assert.equal(result.feedGap,null,'an empty history has no gap');
 result=await t.sync([feedItem({lid:'B',viewing:'2',date:'2026-10-09'}),feedItem({lid:'C',viewing:'3',date:'2026-10-07'})],{onGap});
 assert.deepEqual(gaps,[{gap:{lastStoredDate:'2026-10-01',feedOldestDate:'2026-10-07',feedNewestDate:'2026-10-09'},stored:1}]);
 assert.deepEqual([result.lastOutcome,result.counts.added,result.counts.overflowSuspected],['recent_window',2,true],'the entries are stored and the read succeeds');
 gaps=[];await t.sync([feedItem({lid:'D',viewing:'4',date:'2026-10-10'}),feedItem({lid:'C',viewing:'3',date:'2026-10-07'})],{onGap});
 assert.deepEqual(gaps,[],'one shared viewing id means no gap; an item that left the feed proves nothing');
 assert.equal(Object.keys(t.entries()).length,4);
}

// Decision 4: identity and admission on the real schema.
{
 const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-diary-feed-'));
 process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
 const run=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout;};
 const read=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
 const file=path.join(root,'d1.sqlite'),EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',AT='2026-11-11T09:00:00.000Z';
 run(file,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
 run(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
  +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+AT+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+AT+"');"
  +"UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+AT+"'");
 const env={DB:d1Standin(file,{exprDepth:100})};
 const film=(id,claims)=>run(file,`INSERT INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'${AT}');`+claims.map(([scheme,value,trusted=1,conflicting=0])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','${scheme}','${value}',${trusted},${conflicting});`).join(''));
 film('film:both',[['tmdb','10'],['letterboxd','LidB']]);film('film:nolid',[['tmdb','20']]);film('film:doubt',[['tmdb','30',0,1]]);
 const movies={'40':{id:40,title:'Новый',original_title:'Newcomer',release_date:'2020-01-01',genres:[{id:18,name:'Drama'}]},'50':{id:50,title:'Doc',original_title:'Doc',release_date:'2020-01-01',genres:[{id:99,name:'Documentary'}]},'60':{id:60,title:'Adult',original_title:'Adult',adult:true}};
 const asked=[];globalThis.tmdbRequest=async(_env,p)=>{const id=p.match(/^movie\/(\d+)\?/)[1];asked.push(id);if(!movies[id])throw new Error('TMDB HTTP 404');return movies[id];};
 const item=(tmdb,mediaType='movie')=>({tmdb,mediaType});
 const resolved=await resolveFeedFilms(env,[item('10'),item('20'),item('30'),item('40'),item('40'),item('50'),item('60'),item('70'),item(null,'tv'),item(null)]);
 assert.deepEqual(resolved.slice(0,3),[{filmId:'film:both',lid:'LidB',tmdb:'10'},{filmId:'film:nolid',lid:null,tmdb:'20'},null],'a trusted claim names the Film; its lid is filled or empty; a conflicting claim names none');
 assert.ok(resolved[3]?.filmId,'an unknown verified movie is admitted');assert.deepEqual([resolved[3].lid,resolved[4]],[null,resolved[3]]);
 assert.deepEqual(resolved.slice(5),[null,null,null,null,null],'documentary, adult, unreadable, TV and id-less items are not admitted');
 assert.deepEqual(asked,['40','50','60','70'],'TMDB is asked only about unclaimed movies, once each; no Letterboxd read exists');
 const claim=read(file,"SELECT film_id,scheme,value,trusted,provenance_json FROM film_external_id WHERE film_id='"+resolved[3].filmId+"'");
 assert.deepEqual([claim.length,claim[0].scheme,claim[0].value,claim[0].trusted,JSON.parse(claim[0].provenance_json).source],[1,'tmdb','40',1,'letterboxd_diary']);
 assert.equal(read(file,'SELECT COUNT(*) AS n FROM film')[0].n,4,'exactly one Film was added');
 // ADR 0244: the Film-insert carrier enrols the admitted Film for Catalog Enrichment in the admission's own transaction; no Diary-specific signal exists.
 assert.deepEqual(read(file,"SELECT kind,state FROM enrichment_signal WHERE subject='"+resolved[3].filmId+"' AND kind='present'"),[{kind:'present',state:'pending'}]);
 assert.deepEqual(await resolveFeedFilms(env,[item('40')]),[resolved[3]],'a later read resolves the same Film');
 assert.deepEqual(asked.length,4);
 const count=()=>read(file,'SELECT COUNT(*) AS n FROM film')[0].n;
 // Without time left for an admission the item waits for a later read.
 assert.deepEqual(await resolveFeedFilms(env,[item('80')],{remaining:()=>0}),[null]);assert.equal(asked.length,4);

 // No duplicate Film: a movie already known under a lid only, or under another TMDB id, is never admitted again.
 for(const id of ['81','82','83','84','85'])movies[id]={id:Number(id),title:'Known',original_title:'Known',genres:[]};
 film('film:lidonly',[['letterboxd','LidOnly'],['letterboxd_slug','by-claim',0,0]]);
 film('film:lidurl',[['letterboxd','LidUrl']]);
 run(file,"INSERT INTO film_metadata (film_id,schema_version,url,genres_json,payload_json,updated_at) VALUES ('film:lidurl',1,'https://letterboxd.com/film/by-permalink/','[]','{}','"+AT+"')");
 const before=count(),row=(tmdb,slug,viewingId='7'+tmdb)=>({tmdb,mediaType:'movie',slug,viewingId});
 const known={'viewing:1':{viewingId:'1',filmId:'film:both',identity:{type:'letterboxd_lid',value:'LidB'},aliases:[]},
  'day:lid:LidUrl|2026-01-01':{identity:{type:'letterboxd_lid',value:'LidUrl'},aliases:[{type:'letterboxd_slug',value:'by-entry'}]},
  'viewing:2':{viewingId:'2',filmId:'film:nolid',identity:null,aliases:[]}};
 assert.deepEqual(await resolveFeedFilms(env,[row('81','by-claim'),row('82','by-permalink'),row('83','by-entry')],{entries:known}),[null,null,null],'a slug tie (claim, permalink, stored entry) blocks admission');
 // A stored viewing id names its Film whatever movie id the item now states; another item of that movie id is not admitted either.
 assert.deepEqual(await resolveFeedFilms(env,[row('84','x','1'),row('84','y','9'),row('85','z','2')],{entries:known}),
  [{filmId:'film:both',lid:'LidB',tmdb:'10'},null,{filmId:'film:nolid',lid:null,tmdb:'20'}]);
 assert.deepEqual([count(),asked.length],[before,4],'no Film was added and TMDB was not asked');

 assert.deepEqual([await filmOfId(env,'tmdb_10'),await filmOfId(env,'LidB'),await filmOfId(env,'none'),await lidsOfFilm(env,'film:both')],['film:both','film:both',null,['LidB']]);

 // AIR-1302 (ADR 0275 amendment): a movie item under a replaced movie id (ADR 0305) is the successor Film's viewing, under the successor's claim. A retired id (ADR 0057), a TV successor
 // and a contested former id save nothing, and none of them makes a second Film.
 film('film:moved',[['tmdb','91'],['tmdb_dead','90',0],['letterboxd','LidMoved']]);film('film:tvnow',[['tmdb_tv','9'],['tmdb','92',0],['letterboxd','LidTv']]);
 film('film:becametv',[['tmdb_tv','193'],['tmdb_dead','93',0]]);
 film('film:two-a',[['tmdb','95'],['tmdb_dead','94',0]]);film('film:two-b',[['tmdb','96'],['tmdb_dead','94',0]]);
 film('film:held',[['tmdb','98'],['tmdb_dead','97',0]]);film('film:other',[['tmdb','98',0]]);
 film('film:movedgone',[['tmdb','99'],['tmdb_dead','89',0]]);
 run(file,"INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,origin,recorded_at) VALUES ('rm89','film:movedgone','remove','site','"+AT+"')");
 run(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r92','film:tvnow','retire','LidTv','92','9','{}','{"by":"owner","at":"${AT}","source":"t"}','owner_request','{}','${AT}')`);
 const total=count(),before90=asked.length;
 assert.deepEqual(await resolveFeedFilms(env,[item('90'),item('89')]),[{filmId:'film:moved',lid:'LidMoved',tmdb:'91'},{filmId:'film:movedgone',lid:null,tmdb:'99'}],'the successor Film, a removed one too (ADR 0311)');
 assert.equal(asked.length,before90,'a followed id asks TMDB nothing');
 assert.deepEqual(await resolveFeedFilms(env,[item('92'),item('93'),item('94'),item('97'),item(null,'tv')]),[null,null,null,null,null]);
 assert.equal(count(),total,'and no second Film is made of any of these ids');

 // AIR-1302 (ADR 0275 amendment): a TV item is the viewing of the one live Film that holds its TV id as a trusted `tmdb_tv` claim; anything else is not stored and admits nothing.
 film('film:tvlid',[['tmdb_tv','700'],['letterboxd','LidS']]);film('film:tvbare',[['tmdb_tv','701']]);
 film('film:tvfirst',[['tmdb_tv','702']]);film('film:tvrival',[['tmdb_tv','702',0]]);film('film:tvclash',[['tmdb_tv','703',1,1]]);film('film:tvdoubt',[['tmdb_tv','704',0]]);
 film('film:tvmerged',[['tmdb_tv','705']]);film('film:tvgone',[['tmdb_tv','706'],['letterboxd','LidGone']]);
 run(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tvmerged','film:tvlid','"+AT+"')");
 run(file,"INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,origin,recorded_at) VALUES ('rm706','film:tvgone','remove','site','"+AT+"')");
 const show=(tvId,viewingId='8'+tvId)=>({tvId,tmdb:null,mediaType:'tv',viewingId,slug:'show-'+tvId}),films=count(),calls=asked.length;
 assert.deepEqual(await resolveFeedFilms(env,['700','701','702','703','704','705','706','707','10',null].map(id=>show(id))),
  [{filmId:'film:tvlid',lid:'LidS',tmdb:null},{filmId:'film:tvbare',lid:null,tmdb:null},null,null,null,null,{filmId:'film:tvgone',lid:'LidGone',tmdb:null},null,null,null],
  'contested, conflicting, untrusted, redirected, unknown, a movie id of the same number and no id all name no Film; a removed Film still takes its facts (ADR 0311)');
 assert.deepEqual([count(),asked.length],[films,calls],'a TV id never admits a Film and asks TMDB nothing');
 // A stored viewing id names its Film, as for a movie, a removed one too (ADR 0311).
 const storedTv={'viewing:1':{viewingId:'1',filmId:'film:tvbare',identity:null,aliases:[]},'viewing:2':{viewingId:'2',filmId:'film:tvgone',identity:null,aliases:[]}};
 assert.deepEqual(await resolveFeedFilms(env,[show('999','1'),show('700','2')],{entries:storedTv}),[{filmId:'film:tvbare',lid:null,tmdb:null},{filmId:'film:tvgone',lid:'LidGone',tmdb:null}]);

 // The whole read: stored once under the Film, the same on every later read, and an unknown series is counted.
 const t=context();t.env.DB=env.DB;t.useFeed({resolveFeedFilms,survivingFilms,filmOfId,lidsOfFilm});
 const feedItems=[feedItem({lid:null,slug:'show-lid',tvId:'700',viewing:'801',date:'2026-10-04',stars:4}),feedItem({lid:null,slug:'show-bare',tvId:'701',viewing:'802',date:'2026-10-05'}),feedItem({lid:null,slug:'show-none',tvId:'707',viewing:'803'})];
 let proved=null;
 let result=await t.sync(feedItems,{afterPage:async({rows})=>{proved=plain(t.D.ratingEvidence(null,null,{rows}).map(e=>[e.ref,e.rating,e.tv===true]));}});
 assert.deepEqual([result.lastOutcome,result.counts.added,result.counts.tv,result.counts.unresolved,result.counts.conflicts],['recent_window',2,1,0,0]);
 assert.deepEqual(plain(Object.values(t.entries()).map(e=>[e.key,e.filmId,e.identity?.value??null,e.ratingAtEntry]).sort()),[['viewing:801','film:tvlid','LidS',4],['viewing:802','film:tvbare',null,null]]);
 assert.deepEqual(proved,[['LidS',4,true]],'a Film with a Letterboxd id proves the rating as a movie does; one without is stored as a viewing only');
 result=await t.sync(feedItems);
 assert.deepEqual([result.counts.added,result.counts.unchanged,result.counts.tv,Object.keys(t.entries()).length],[0,2,1,2]);

 // A redirected stored film id is the survivor's in the merge rule.
 run(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old-id','film:both','"+AT+"')");
 assert.deepEqual([...await survivingFilms(env,['film:old-id','film:both'])],[['film:old-id','film:both']]);
}

// Decision 4: a viewing of a Film without a lid is stored under its film id and survives later history writes.
{
 globalThis.PersonalStageB=PersonalStageB;
 const file=world().file;
 sql(file,"INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('B','open',1,1,'2026-12-21T08:00:00.000Z')");
 sql(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:nolid-b',1,'2026-12-21T08:00:00.000Z')");
 const env={DB:d1Standin(file),BUCKET:{async get(){return null;},async put(){throw new Error('no document write');},async list(){return {objects:[],truncated:false};}}};
 const entry={key:'viewing:900',keyBasis:'viewing_id',viewingId:'900',filmId:'film:nolid-b',identity:null,aliases:[],watchedDate:'2026-11-02',viewings:1,viewingsCertain:true,ratingAtEntry:4,ratingsAtEntry:[4],rewatch:false,firstObservedAt:'2026-12-21T08:00:00.000Z',observedAt:'2026-12-21T08:00:00.000Z',page:1,changes:[]};
 const stored=()=>rows(file,'SELECT film_id,viewing_key,identity_lid FROM personal_viewing').map(r=>[r.film_id,r.viewing_key,r.identity_lid]);
 const first=await putOwned(env,HISTORY,(await readOwned(env,HISTORY)).etag,{schemaVersion:1,entries:{'viewing:900':entry}});
 assert.deepEqual(stored(),[['film:nolid-b','viewing:900',null]]);
 const read=await readOwned(env,HISTORY),value=read.value??JSON.parse(read.body);
 assert.equal(value.entries['viewing:900'].filmId,'film:nolid-b');
 await putOwned(env,HISTORY,read.etag??first?.etag,value);
 assert.deepEqual(stored(),[['film:nolid-b','viewing:900',null]],'a rewrite of the read history keeps the row');
}

// The route of a closed catalog gate shows a lid-less viewing too.
{
 const vm=(await import('node:vm')).default,fs=(await import('node:fs')).default,ctx=vm.createContext({});
 vm.runInContext(fs.readFileSync('src/domain/film-history.js','utf8'),ctx);
 const {buildFilmHistory}=ctx;
 const entry={key:'viewing:70',filmId:'film:seen',identity:null,watchedDate:'2026-10-03'};
 const out=buildFilmHistory({filmId:'tmdb_500',diary:{history:{entries:{a:entry}},link:{status:'unlinked'},filmId:'film:seen'}});
 assert.deepEqual(JSON.parse(JSON.stringify(out.events.map(e=>[e.type,e.linkedVia]))),[['diary_viewing','film_id']]);
}

// Decision 3 and 6 corner cases.
{
 const t=context(),{D}=t;
 const entry={key:'day:x',keyBasis:'identity_date',watchedDate:'2026-10-01',filmId:'film:old-id',identity:{type:'letterboxd_lid',value:'Q'},aliases:[]};
 const row={key:'viewing:5',watchedDate:'2026-10-01',filmId:'film:new',lid:null,review:true};
 const held={...entry,key:'viewing:9',keyBasis:'viewing_id',viewingId:'9'};
 assert.equal(D.feedConflicts({entries:{'viewing:9':held}},[row]).size,0);
 assert.equal(D.feedConflicts({entries:{'viewing:9':held}},[row],new Map([['film:old-id','film:new']])).size,1,'the merge rule follows a film redirect');
 assert.equal(D.feedConflicts({entries:{'viewing:9':held}},[{...row,lid:'Q'}]).size,1,'and falls back to the lid');
 assert.equal(D.feedConflicts({entries:{'day:x':{...entry,viewings:1}}},[{...row,lid:'Q'}]).size,0,'a day entry with a viewing left is taken over, by a review item too');
 assert.equal(D.feedGap({entries:{'day:x':entry}},[]),null,'a feed with no viewing shows no gap');
 // A refused item of a newer day leaves no older day to stand in.
 t.records.set(HISTORY,{schemaVersion:1,conflicts:0,entries:{'viewing:9':{...held,filmId:undefined,watchedDate:'2026-10-09',identity:{type:'letterboxd_lid',value:'Held'},viewings:1,changes:[]}}});
 let proved=null;
 await t.sync([feedItem({lid:'Held',viewing:'61',date:'2026-10-09',stars:5,kind:'review'}),feedItem({lid:'Held',viewing:'60',date:'2026-10-02',stars:1}),feedItem({lid:'Free',viewing:'62',date:'2026-10-02',stars:1})],
  {afterPage:async({rows})=>{proved=plain(rows.map(r=>r.key));}});
 assert.deepEqual(proved,['viewing:62']);
}

// ADR 0292: the archive import stored day entries only. The first feed read sees the same viewings: no conflict, no false gap, the count of each day stays.
{
 const t=context();
 const imported=(lid,date,viewings)=>({key:`day:code:${lid}|${date}`,keyBasis:'identity_date',viewingId:null,identity:null,aliases:[],filmId:'film:'+lid,watchedDate:date,viewings,viewingsCertain:true,ratingAtEntry:null,ratingsAtEntry:Array(viewings).fill(null),rewatch:false,rewatchRows:0,rewatchUnknownRows:0,changes:[],firstObservedAt:'2026-12-20T10:30:00.000Z',observedAt:date+'T00:00:00.000Z',page:1});
 t.records.set(HISTORY,{schemaVersion:1,entries:{'day:code:A|2026-10-01':imported('A','2026-10-01',2),'day:code:B|2026-10-02':imported('B','2026-10-02',1)}});
 const items=[feedItem({lid:'A',viewing:'31',date:'2026-10-01'}),feedItem({lid:'A',viewing:'32',date:'2026-10-01'}),feedItem({lid:'B',viewing:'33',date:'2026-10-02',kind:'review'})];
 let gaps=0;const onGap=async()=>{gaps++;};
 for(const pass of [1,2]){
  const result=await t.sync(items,{onGap});
  assert.deepEqual([result.lastOutcome,result.counts.conflicts,result.feedGap,gaps],['recent_window',0,null,0],'read '+pass);
  assert.deepEqual(plain(Object.keys(t.entries()).sort()),['viewing:31','viewing:32','viewing:33']);
 }
}

// Decision 4: a viewing without a lid is visible by its film id in the Diary read and in the Film history.
{
 const lidless={key:'viewing:70',keyBasis:'viewing_id',viewingId:'70',filmId:'film:seen',identity:null,aliases:[],watchedDate:'2026-10-03',viewings:1,viewingsCertain:true,ratingAtEntry:4,ratingsAtEntry:[4],rewatch:false,changes:[],firstObservedAt:'2026-10-03T00:00:00.000Z',observedAt:'2026-10-03T00:00:00.000Z',page:1};
 const other={...lidless,key:'viewing:71',viewingId:'71',filmId:'film:else'};
 const history={schemaVersion:1,entries:{'viewing:70':lidless,'viewing:71':other}};
 const t=context();t.records.set(HISTORY,history);
 const body=await t.D.readHistory(t.env,{filmId:'film:seen'});
 assert.deepEqual([body.films,body.film.viewingCount,body.film.lastWatchedAt,body.film.entries.length],[2,1,'2026-10-03',1]);
 // Entries with and without a lid under one film id: the totals count what the answer lists.
 t.records.set(HISTORY,{schemaVersion:1,entries:{...history.entries,'viewing:72':{...lidless,key:'viewing:72',viewingId:'72',watchedDate:'2026-10-04',identity:{type:'letterboxd_lid',value:'Mix'}}}});
 const mixed=await t.D.readHistory(t.env,{filmId:'film:seen'});
 assert.deepEqual([mixed.film.viewingCount,mixed.film.lastWatchedAt,mixed.film.entries.length],[2,'2026-10-04',2]);
 const built=buildAliasHistory({filmId:'film:seen',lids:[],movies:['500'],diary:{history}});
 assert.deepEqual(built.events.map(e=>[e.type,e.watchedDate,e.lid,e.linkedVia]),[['diary_viewing','2026-10-03',null,'film_id']]);
 const file=world().file,DB=d1Standin(file);
 DB.sql(stageSql('B')+['film:seen','film:else'].map(id=>`INSERT INTO film (id,contract_version,updated_at) VALUES ('${id}',1,'2026-12-21T08:00:00.000Z');`).join(''));
 await putDiary(file,{history});
 const sources=createFilmHistorySources({DB,BUCKET:{head(){throw new Error('r2');},get(){throw new Error('r2');}}});
 const read=await sources.diaryHistory({lids:[],filmId:'film:seen'},{budget:createStatementBudget(80),limits:HISTORY_SOURCE_LIMITS.diaryHistory});
 assert.deepEqual(Object.keys(read.value.entries),['viewing:70']);
}

assert.equal(lidOfTmdb(tmdbOf('A')),'A');
console.log('Letterboxd diary feed (ADR 0275): fields, one feed request, TV series stored under their Film, unresolved counted, merge rule, gap, identity and admission, lid-less storage passed');
