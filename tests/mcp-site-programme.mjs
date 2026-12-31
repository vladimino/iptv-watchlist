// AIR-1087 (ADR 0293): programme_search, watchlist_get, finds_search and events_search on /mcp/site, through the built Worker on the real migration chain.
// Offline scratch sqlite only: the one outbound request is the Access signing keys, answered here.
import assert from 'node:assert/strict';
import crypto,{webcrypto} from 'node:crypto';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {mcpPublicationSources} from '../scripts/mcp-publication-sources.mjs';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {sql} from './prediction-d1-flow-lib.mjs';
import {world,exec,q,AT} from './support/person-search-fixture.mjs';
import {switchEventsToD1} from './event-authority-lib.mjs';
import {buildScenario} from './get-write-audit-lib.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {STAGE_A_OPEN_SQL} from './stage-a-consumed.mjs';
import {buildFilmSearchRows,planFilmSearchReplace} from '../src/domain/film-search-index.js';
import * as Events from '../src/event-record-store.js';
import {addDays} from '../src/airing-rarity.js';
import {madridDayKey} from '../src/domain/orchestration-policy.js';

const TEAM='https://programme-team.cloudflareaccess.com',AUD='b2'.repeat(32),OWNER='owner@example.test';
const signing=await webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const jwk={...await webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'k',alg:'RS256',use:'sig'};
globalThis.fetch=async url=>{assert.equal(String(url),TEAM+'/cdn-cgi/access/certs','only the signing keys are fetched');return Response.json({keys:[jwk]});};
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
// The clock of the Worker under test is set per call, so the Madrid and DST cases do not depend on the day the test runs.
const RealDate=Date;
let NOW=RealDate.parse('2027-03-27T17:00:00.000Z'); // Saturday 18:00 Madrid, the evening before the spring change
globalThis.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[NOW]));}static now(){return NOW;}};
const token=async()=>{const now=Math.floor(NOW/1000),input=encode({alg:'RS256',kid:'k',typ:'JWT'})+'.'+encode({aud:[AUD],email:OWNER,exp:now+3600,iat:now,nbf:now,iss:TEAM,sub:'s',type:'app'});
 return input+'.'+Buffer.from(await webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(input))).toString('base64url');};
const worker=(await import(pathToFileURL(workerBundle().index))).default;
const client=(db,bucket=new MemoryBucket())=>async(name,args={})=>{
 const env={DB:db,BUCKET:bucket,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
 const response=await worker.fetch(new Request('https://x.test/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':await token()},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),env,{waitUntil(){}});
 const {result,error}=await response.json();assert.equal(error,undefined,name);
 return result.isError?{refused:result.structuredContent??{text:result.content?.[0]?.text}}:result.structuredContent;
};

// ---- world ----
const F=[1,2,3,4].map(n=>'film:tmdb:'+(1000+n)),TITLES=['Зимний сигнал','Медный сад','Гранитный порт','Фонарь'];
const file=world();
const at=text=>RealDate.parse(text);
exec(file,F.map((film,n)=>`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES (${q(film)},1,${q('tmdb:'+(1001+n))},${q(TITLES[n])},'${AT}');`
 +`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(film)},'tmdb','${1001+n}',1,0);`
 +`INSERT INTO film_metadata (film_id,schema_version,year,runtime,genres_json,payload_json,updated_at) VALUES (${q(film)},1,${2000+n},100,'["Drama"]','{}','${AT}');`).join('\n'));
exec(file,F.map((film,n)=>planFilmSearchReplace(buildFilmSearchRows({filmId:film,displayTitle:TITLES[n],originalTitle:TITLES[n]})).filter(({sql:text})=>!/^\s*DELETE/i.test(text))
 .map(({sql:text,params})=>{let i=0;return text.replace(/\?/g,()=>{const v=params[i++];return typeof v==='number'?String(v):q(v);})+';';}).join('\n')).join('\n'));
const show=(n,channel,start)=>`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id) VALUES ('run-1','tmdb_${1001+n}',${q(channel)},${at(start)},${at(start)+7200000},${q('Row '+channel)},'T','discovery',NULL,NULL,'${1001+n}',${q(F[n])});`;
exec(file,`INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('run-1','published','${AT}','${'a'.repeat(64)}','${AT}','${AT}');`
 +"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run-1',generation=5;UPDATE started_authority SET mode='d1',generation=1;"
 +`INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',3,3,'${AT}');`
 +`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES (${q(F[1])},'watched',1,'${AT}','letterboxd_export','k','${'1'.repeat(64)}',1,'${AT}');`
 +[0,1,2].map(n=>`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(F[n])},'${AT}');`).join('')
 +show(0,'ch1','2027-03-27T19:59:00Z')  // 20:59 Madrid (+01:00)
 +show(1,'ch1','2027-03-27T20:00:00Z')  // 21:00
 +show(2,'ch2','2027-03-27T23:30:00Z')  // 00:30 next day
 +show(3,'ch2','2027-03-28T03:59:00Z')  // 05:59 (+02:00 after the change)
 +show(0,'ch2','2027-03-28T04:00:00Z')  // 06:00: outside the default evening
 +show(0,'ch3','2027-03-28T19:00:00Z'));// 21:00 next evening (+02:00)
switchEventsToD1(file);
// The table of migration 0102 (the chain of this world stops earlier; the migration's own guards are tested by tests/migration-0102-channel-favourite.mjs).
exec(file,fs.readFileSync('migrations/0102_channel_favourite.sql','utf8').match(/CREATE TABLE channel_favourite[\s\S]*?;/)[0]);
const db=d1Standin(file);
const ref=(n,role='added')=>({role,ord:0,sourceRef:F[n],sourceKind:'film_id',title:TITLES[n],year:2000+n,filmId:F[n]});
for(const [id,type,when,refs] of [['e1','watchlist','2027-03-01T10:00:00.000Z',[ref(0)]],['e2','watchlist','2027-03-02T10:00:00.000Z',[ref(1)]],['e3','sync','2027-03-03T10:00:00.000Z',[]]])
 await Events.publishEvent({DB:db},{id,type,occurredAt:when,details:{n:id},refs});
const sha=()=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),before=sha();
const call=client(db);
const listed=answer=>{assert.equal(answer.refused,undefined,JSON.stringify(answer));return answer.shows.map(item=>[item.start,item.film.filmId]);};

// ---- acceptance: what to watch after 21:00 Madrid, across the spring change ----
{
 const answer=await call('programme_search',{after:'21:00'});
 assert.deepEqual(listed(answer),[['2027-03-27T21:00+01:00',F[1]],['2027-03-28T00:30+01:00',F[2]],['2027-03-28T05:59+02:00',F[3]]]);
 assert.deepEqual([answer.from,answer.to,answer.total,answer.nextCursor],['2027-03-27T21:00+01:00','2027-03-28T06:00+02:00',3,null]);
 const first=answer.shows[0].film;
 assert.deepEqual([first.title??first.originalTitle,first.personal.watched.mark,first.watchlist.state,typeof first.prediction.state],[TITLES[1],'watched','present','string']);
 assert.deepEqual(listed(await call('programme_search',{after:'21:00',watched:false})).map(row=>row[1]),[F[2],F[3]]);
 assert.deepEqual(listed(await call('programme_search',{after:'21:00',watchlist:false})).map(row=>row[1]),[F[3]]);
 assert.deepEqual(listed(await call('programme_search',{after:'21:00',channels:['ch1']})).map(row=>row[1]),[F[1]]);
 assert.deepEqual(listed(await call('programme_search',{after:'21:00',q:'гранит'})).map(row=>row[1]),[F[2]]);
 assert.deepEqual(listed(await call('programme_search',{after:'21:00',q:'нет такого'})),[]);
 assert.deepEqual(listed(await call('programme_search',{date:'2027-03-28',after:'21:00'})),[['2027-03-28T21:00+02:00',F[0]]]);
 // Paged without a gap or a repeat.
 const pages=[];let cursor;
 do{const page=await call('programme_search',{after:'21:00',limit:1,...(cursor?{cursor}:{})});pages.push(...listed(page));cursor=page.nextCursor;}while(cursor);
 assert.deepEqual(pages,listed(answer));
 assert.deepEqual(listed(await call('programme_search',{after:'05:00',date:'2027-03-27',before:'23:00',nextPerFilm:true})).map(row=>row[1]),[F[0],F[1]]);
 // A skipped wall time moves forward; negatives are typed refusals.
 assert.equal((await call('programme_search',{date:'2027-03-28',after:'02:30'})).from,'2027-03-28T03:30+02:00');
 assert.equal((await call('programme_search',{date:'2027-10-31',after:'02:30',before:'02:30'})).to,'2027-11-01T02:30+01:00');
 assert.equal((await call('programme_search',{date:'2027-10-31',after:'02:30'})).from,'2027-10-31T02:30+02:00');
 for(const bad of [{after:'25:00'},{date:'2027-02-30'},{limit:25},{limit:0},{channels:[]},{watched:'no'},{cursor:'!!'},{q:''}])assert.equal((await call('programme_search',bad)).refused?.error,'invalid_arguments',JSON.stringify(bad));
 // A returned cursor is accepted whatever the filters weigh.
 const many=['ch1','ch2',...Array.from({length:18},()=>'ch2')];
 const wide=await call('programme_search',{after:'21:00',limit:1,channels:many});
 assert.ok(wide.nextCursor.length<600);
 assert.equal((await call('programme_search',{after:'21:00',limit:1,channels:many,cursor:wide.nextCursor})).shows.length,1);
 assert.equal((await call('programme_search',{after:'21:00',channels:['nope']})).refused.error,'unknown_channel');
 const held=await call('programme_search',{after:'21:00',limit:1});
 assert.equal((await call('programme_search',{after:'22:00',cursor:held.nextCursor})).refused.error,'invalid_arguments','a cursor of another query');
}

assert.equal(sha(),before,'the reads left the database byte for byte unchanged');
// ---- favourite channels (AIR-1125): the read tool, the admin action and the programme filter ----
{
 const run=confirmation=>call('admin_execute',{action:'channel_favourite',step:'run',confirmation});
 let keys=0;const confirmList=(changes,idempotencyKey='favourite-key-'+String(++keys).padStart(6,'0'))=>call('admin_execute',{action:'channel_favourite',step:'confirm',idempotencyKey,changes});
 const confirm=(channelId,value)=>confirmList([{channelId,value}]);
 const members=async()=>(await call('favourite_channels_get')).channels.map(item=>item.channelId);
 const change=async(channelId,operation)=>{const issued=await confirm(channelId,operation);assert.equal(issued.refused,undefined,JSON.stringify(issued));const done=await run(issued.confirmation);assert.equal(done.refused,undefined,JSON.stringify(done));return {done,confirmation:issued.confirmation};};
 // A readable empty list is a known zero: an empty search, not a refusal.
 assert.deepEqual(await call('favourite_channels_get'),{total:0,channels:[],nextCursor:null});
 assert.deepEqual(listed(await call('programme_search',{after:'21:00',favouritesOnly:true})),[]);
 assert.deepEqual(await call('admin_preview',{action:'channel_favourite',channelIds:['ch2']}),{httpStatus:200,channels:[{channelId:'ch2',favourite:false,addedAt:null,name:'Row ch2',inProgramme:true}]});
 assert.equal(sha(),before,'the favourite reads and the first preview write no database row');
 // The target is given at confirm only; preview refuses it.
 assert.match((await call('admin_preview',{action:'channel_favourite',channelIds:['ch2'],changes:[{channelId:'ch2',value:'add'}]})).refused?.text??'',/^admin_preview accepts only action, /);
 assert.equal((await call('admin_execute',{action:'channel_favourite',step:'confirm',idempotencyKey:'favourite-key-nochange'})).refused?.text,'action "channel_favourite" step "confirm" requires "changes".');
 assert.equal(sha(),before);
 const unchangedSha=sha();await confirm('ch2','add');assert.equal(sha(),unchangedSha,'confirm writes no database row');
 const added=await change('ch2','add');
 assert.deepEqual([added.done.outcome,added.done.changedChannelIds,added.done.readback.channels[0].favourite],['applied',['ch2'],true]);
 assert.deepEqual(listed(await call('programme_search',{after:'21:00',favouritesOnly:true})).map(row=>row[1]),[F[2],F[3]]);
 assert.deepEqual(listed(await call('programme_search',{after:'21:00',favouritesOnly:true,channels:['ch1']})),[]);
 assert.equal(listed(await call('programme_search',{after:'21:00',favouritesOnly:false})).length,3);
 const held=await call('programme_search',{after:'21:00',favouritesOnly:true,limit:1});
 // A favourite the guide does not know has no show: it is listed with unknown name and does not break the filter.
 await change('gone.example','add');
 assert.equal((await call('programme_search',{after:'21:00',favouritesOnly:true,limit:1,cursor:held.nextCursor})).refused.error,'invalid_arguments','the favourites changed');
 assert.equal(listed(await call('programme_search',{after:'21:00',favouritesOnly:true})).length,2);
 const first=await call('favourite_channels_get',{limit:1}),second=await call('favourite_channels_get',{limit:1,cursor:first.nextCursor});
 assert.deepEqual([first.total,[...first.channels,...second.channels].map(item=>[item.channelId,item.name,item.inProgramme]).sort(),second.nextCursor],[2,[['ch2','Row ch2',true],['gone.example',null,false]],null]);
 for(const bad of [{limit:0},{limit:201},{cursor:'junk'}])assert.equal((await call('favourite_channels_get',bad)).refused?.error,'invalid_arguments',JSON.stringify(bad));
 // Refusals refuse the whole list and write nothing.
 const good={channelId:'ch1',value:'add'};
 for(const [bad,refusal] of [[{channelId:'a\u0000b',value:'add'},'invalid_channel'],[{channelId:'x'.repeat(101),value:'add'},'invalid_channel'],[{channelId:'ch3',value:'maybe'},'invalid_change'],[{channelId:'ch3',value:'add',extra:1},'invalid_change'],[good,'duplicate_channel']])
  assert.equal((await confirmList([good,bad])).refused?.error,refusal,JSON.stringify(bad));
 // An unchanged entry is reported, not refused; a list of nothing but unchanged entries writes nothing, also when repeated.
 const mixed=await confirmList([{channelId:'ch2',value:'add'},{channelId:'ch1',value:'remove'},{channelId:'ch3',value:'add'}]);
 assert.deepEqual([mixed.preview.changedChannelIds,mixed.preview.unchangedChannelIds],[['ch3'],['ch2','ch1']]);
 const mixedDone=await run(mixed.confirmation);
 assert.deepEqual([mixedDone.outcome,mixedDone.changedChannelIds,mixedDone.readback.channels.map(row=>row.favourite)],['applied',['ch3'],[true,false,true]]);
 const idle=await confirm('ch3','add'),idleSha=sha();
 assert.deepEqual([(await run(idle.confirmation)).outcome,sha()===idleSha],['noop',true]);
 await change('ch3','remove');
 // One entry that moved since the confirmation refuses the whole list.
 const twoAdds=await confirmList([{channelId:'ch1',value:'add'},{channelId:'ch2',value:'remove'}]);
 await change('ch2','remove');NOW+=1000;await change('ch2','add');
 const beforeStale=sha();
 assert.deepEqual((({error,channelIds})=>[error,channelIds])((await run(twoAdds.confirmation)).refused),['stale_state',['ch2']]);
 assert.equal(sha(),beforeStale);
 // A failing statement in the middle of the batch leaves the whole list unwritten.
 const atomic=await confirmList([{channelId:'ch1',value:'add'},{channelId:'ch3',value:'add'}]);
 d1Standin(file).sql("CREATE TRIGGER favourite_fault BEFORE INSERT ON channel_favourite WHEN NEW.channel_id='ch3' BEGIN SELECT RAISE(ABORT,'fault'); END");
 const beforeFault=sha();
 assert.equal((await run(atomic.confirmation)).refused.error,'channel_favourites_unavailable');
 assert.equal(sha(),beforeFault);
 d1Standin(file).sql('DROP TRIGGER favourite_fault');
 const removal=await confirm('ch2','remove');
 assert.equal((await run({...removal.confirmation,idempotencyKey:'favourite-never-issued'})).refused.error,'confirmation_missing');
 assert.equal((await run({...removal.confirmation,expiresAt:'2099-01-01T00:00:00.000Z'})).refused.error,'confirmation_mismatch');
 // Removed and added again since the confirmation: the old removal is stale.
 await change('ch2','remove');NOW+=1000;await change('ch2','add');
 assert.equal((await run(removal.confirmation)).refused.error,'stale_state');
 // A replay of an executed confirmation writes nothing, also after its expiry.
 NOW+=3600000;
 assert.equal((await run(added.confirmation)).replayed,true);
 const late=await confirm('ch1','add');NOW+=3600000;
 assert.equal((await run(late.confirmation)).refused.error,'confirmation_expired');
 NOW-=7201000;
 await change('gone.example','remove');await change('ch2','remove');
 assert.deepEqual(await members(),[]);
 // The largest list: 200 ids of 100 two-byte characters with long names. Every answer stays far under the 512 KiB cap and both requests under 64 KiB.
 {
  const ids=Array.from({length:200},(_,index)=>String(index).padStart(3,'0')+'ж'.repeat(97));
  assert.equal((await call('admin_preview',{action:'channel_favourite',channelIds:[...ids,'one-more']})).refused?.text,'action "channel_favourite" "channelIds" has the wrong type or is out of bounds.');
  const fits=(value,limit=512*1024)=>{assert.equal(value.refused,undefined,JSON.stringify(value).slice(0,300));const bytes=Buffer.byteLength(JSON.stringify(value));assert.ok(bytes<limit,'answer of '+bytes+' bytes');return value;};
  for(const value of ['add','remove']){
   const changes=ids.map(channelId=>({channelId,value}));
   assert.ok(Buffer.byteLength(JSON.stringify(changes))<60*1024);
   fits(await call('admin_preview',{action:'channel_favourite',channelIds:ids}));
   const issued=fits(await confirmList(changes));
   assert.ok(Buffer.byteLength(JSON.stringify(issued.confirmation))<4096);
   const done=fits(await run(issued.confirmation));
   assert.deepEqual([done.changedChannelIds.length,done.readback.channels.length],[200,200]);
  }
  assert.deepEqual(await members(),[]);
 }
 // Without the table the list is unknown: every surface refuses.
 const pending=await confirm('ch1','add');
 d1Standin(file).sql('ALTER TABLE channel_favourite RENAME TO channel_favourite_away');
 for(const answer of [await call('favourite_channels_get'),await call('programme_search',{after:'21:00',favouritesOnly:true}),await call('admin_preview',{action:'channel_favourite',channelIds:['ch1']}),await confirm('ch1','add'),await run(pending.confirmation)])
  assert.equal(answer.refused?.error,'channel_favourites_unavailable',JSON.stringify(answer));
 assert.equal(listed(await call('programme_search',{after:'21:00'})).length,3,'the unfiltered search does not depend on the table');
 d1Standin(file).sql('ALTER TABLE channel_favourite_away RENAME TO channel_favourite');
}
const after=sha();

// ---- watchlist_get ----
{
 const all=[];let cursor;
 do{const page=await call('watchlist_get',{limit:2,...(cursor?{cursor}:{})});assert.equal(page.refused,undefined,JSON.stringify(page));assert.ok(page.films.length<=2);all.push(...page.films);cursor=page.nextCursor;}while(cursor);
 assert.deepEqual(all.map(item=>item.filmId).sort(),F.slice(0,3),'every member once, the non-member never');
 assert.equal(all.find(item=>item.filmId===F[1]).personal.watched.mark,'watched');
 assert.deepEqual((await call('watchlist_get',{q:'медный'})).films.map(item=>item.filmId),[F[1]]);
 assert.deepEqual((await call('watchlist_get',{q:'фонарь'})).films,[]);
 for(const id of ['tmdb:1002','tmdb_1002','1002',F[1]])assert.deepEqual((await call('watchlist_get',{q:id})).films.map(item=>item.filmId),[F[1]],id);
 assert.deepEqual((await call('watchlist_get',{q:'tmdb:1004'})).films,[],'not a member');
 assert.equal((await call('watchlist_get',{q:'tmdb:1002',yearMin:2000})).refused.error,'invalid_arguments');
 assert.deepEqual((await call('watchlist_get',{yearMin:2002})).films.map(item=>item.filmId),[F[2]]);
 assert.equal((await call('watchlist_get',{limit:25})).refused.error,'invalid_arguments');
 assert.equal((await call('watchlist_get',{cursor:'junk'})).refused.error,'malformed');
}

// ---- finds_search channels: the real id-to-row-name translation ----
assert.equal((await call('finds_search',{channels:['nope']})).refused.error,'unknown_channel');
{
 const {guideChannelNames}=await import('../src/guide-route.js');
 for(const asked of [['ch1'],['row ch1']])assert.deepEqual(await guideChannelNames({DB:db},asked,{nowMs:NOW}),{ok:true,names:['Row ch1']},asked[0]);
}

// ---- events_search ----
{
 const first=await call('events_search',{limit:2});
 assert.deepEqual([first.events.map(event=>event.id),typeof first.nextCursor],[['e3','e2'],'string']);
 assert.deepEqual((await call('events_search',{limit:2,cursor:first.nextCursor})).events.map(event=>event.id),['e1']);
 assert.deepEqual((await call('events_search',{type:'watchlist'})).events.map(event=>event.id),['e2','e1']);
 const found=await call('events_search',{q:'зимний'});
 assert.deepEqual(found.events.map(event=>[event.id,event.films.map(item=>item.filmId),event.filmsTotal,event.details]),[['e1',[F[0]],1,{n:'e1'}]]);
 assert.deepEqual((await call('events_search',{q:'фонарь'})).events,[]);
 for(const bad of [{type:'Bad Type'},{limit:21},{cursor:'junk'}])assert.equal((await call('events_search',bad)).refused?.error,'invalid_arguments',JSON.stringify(bad));
}
assert.equal(sha(),after,'the reads left the database byte for byte unchanged');

// ---- AIR-1272: rarity on the MCP reads; absent until the projection answers ----
{
 const held=NOW;
 const rareRefusal=await call('watchlist_get',{rare:true});
 assert.equal(rareRefusal.refused?.error,'filter_unavailable',JSON.stringify(rareRefusal));
 // Both searches refuse with the reason, never an empty list: the schema is absent here.
 const refusedBoth=async reason=>{
  for(const [name,args] of [['programme_search',{after:'21:00',rare:true}],['film_search',{rare:true}]]){
   const answer=await call(name,args);
   assert.deepEqual([answer.refused?.error,answer.refused?.unavailable],['filter_unavailable',[{kind:'filter',facet:'rare',capability:'unavailable',reason}]],name+' '+JSON.stringify(answer));
  }
 };
 await refusedBoth('schema_absent');
 assert.doesNotMatch(JSON.stringify([await call('watchlist_get'),await call('programme_search',{after:'21:00'})]),/rarity/);
 assert.equal((await call('film_get',{filmId:F[0],sections:['rarity']})).sections.rarity.status,'unknown');
 const today=madridDayKey(NOW),stamp=new RealDate(NOW).toISOString();
 d1Standin(file).sql(fs.readFileSync('migrations/staged/film-airing-rarity.sql','utf8'));
 // The two tables of migration 0099 the reader needs (the chain of this world stops earlier).
 for(const table of ['notification_pass','film_show_episode'])d1Standin(file).sql(fs.readFileSync('migrations/0099_notification_center.sql','utf8').match(new RegExp('CREATE TABLE '+table+' \\([\\s\\S]*?;'))[0]);
 d1Standin(file).sql(`DELETE FROM notification_pass;INSERT INTO notification_pass (id,baseline_at,last_success_at) VALUES (1,'${stamp}','${stamp}');`
  +`INSERT INTO film_airing_rarity_state (id,fill_started_at,fill_paged_at,fill_completed_at,history_since,last_success_at,maintained_published_at,strict_from_day,early_covered_days)`
  +` VALUES (1,'${stamp}','${stamp}','${stamp}','${addDays(today,-59)}','${stamp}','${stamp}','${addDays(today,1)}','${JSON.stringify(Array.from({length:60},(_,n)=>addDays(today,-n)))}');`
  +`INSERT INTO film_airing_rarity (film_id,recent_days,latest_day,rare_from) VALUES (${q(F[0])},'${JSON.stringify([1,2,3,4,5,6].map(n=>addDays(today,-n)))}','${addDays(today,-1)}','${addDays(today,54)}');`);
 const seen=await call('watchlist_get',{});
 assert.equal(seen.films.find(item=>item.filmId===F[0]).rarity.status,'not_rare',JSON.stringify(seen));
 assert.deepEqual((await call('watchlist_get',{rare:true})).films.map(item=>item.filmId).sort(),[F[1],F[2]],'a member with six days is left out before the page');
 assert.equal((await call('programme_search',{after:'21:00'})).shows[0].film.rarity.status,'rare');
 assert.equal((await call('film_get',{filmId:F[0],sections:['rarity']})).sections.rarity.status,'not_rare');
 // programme_search: cut before the page, paged without a gap, combined with the other filters; F[2] is made not rare.
 d1Standin(file).sql(`INSERT INTO film_airing_rarity (film_id,recent_days,latest_day,rare_from) VALUES (${q(F[2])},'${JSON.stringify([1,2,3,4,5,6].map(n=>addDays(today,-n)))}','${addDays(today,-1)}','${addDays(today,54)}');`);
 const films=async args=>listed(await call('programme_search',{after:'21:00',...args})).map(row=>row[1]);
 assert.deepEqual(await films({rare:true}),[F[1],F[3]]);
 assert.deepEqual(await films({rare:false}),[F[1],F[2],F[3]]);
 assert.deepEqual(await films({rare:true,watched:false,channels:['ch2']}),[F[3]]);
 const first=await call('programme_search',{after:'21:00',rare:true,limit:1});
 const second=await call('programme_search',{after:'21:00',rare:true,limit:1,cursor:first.nextCursor});
 assert.deepEqual([first.total,first.shows[0].film.filmId,second.shows[0].film.filmId,second.nextCursor],[2,F[1],F[3],null]);
 assert.equal((await call('programme_search',{after:'21:00',limit:1,cursor:first.nextCursor})).refused.error,'invalid_arguments','the cursor belongs to the rare query');
 assert.equal((await call('programme_search',{rare:'1'})).refused.error,'invalid_arguments');
 // film_search: rare and in the programme (the «Редкие гости» switch of /films), by keyset pages.
 const found=[];let cursor;
 do{const page=await call('film_search',{rare:true,limit:1,...(cursor?{cursor}:{})});assert.equal(page.refused,undefined,JSON.stringify(page));assert.ok(page.items.length<=1);found.push(...page.items.map(item=>item.filmId));cursor=page.next;}while(cursor);
 assert.deepEqual(found.sort(),[F[1],F[3]]);
 assert.deepEqual((await call('film_search',{rare:true,watched:false})).items.map(item=>item.filmId),[F[3]]);
 assert.deepEqual((await call('film_search',{rare:true,q:'зимний'})).items,[],'F[0] is not rare');
 assert.match((await call('film_search',{rare:true,q:'tmdb:1001'})).refused?.text??'',/takes no rare filter/);
 assert.match((await call('film_search',{rare:'yes'})).refused?.text??'',/must be true or false/);
 assert.equal((await call('film_search',{})).items.length,4,'without the filter every Film');
 // A stale projection refuses both and leaves the unfiltered reads.
 d1Standin(file).sql("UPDATE film_airing_rarity_state SET last_success_at='2020-01-01T00:00:00.000Z';");
 await refusedBoth('maintenance_late');
 assert.equal((await films({})).length,3);
 NOW=held;
}

// ---- finds_search: the Finds page of the same route, over the read audit's D1 scenario ----
{
 NOW=RealDate.now();
 const scenario=await buildScenario('d1',{byFilm:true});
 d1Standin(scenario.dbFile).sql(STAGE_A_OPEN_SQL);
 const bucket=new MemoryBucket();
 for(const [key,item] of scenario.snapshot)bucket.objects.set(key,{text:item.text,customMetadata:{}});
 const finds=client(d1Standin(scenario.dbFile),bucket);
 const route=await (await worker.fetch(new Request('https://x.test/api/catalog/available'),{DB:d1Standin(scenario.dbFile),BUCKET:bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}})).json();
 const answer=await finds('finds_search',{});
 assert.equal(answer.refused,undefined,JSON.stringify(answer));
 assert.deepEqual([answer.total,answer.truncated,answer.nextCursor,answer.films.map(item=>item.id)],[route.films.length,false,null,route.films.map(item=>item.id).slice(0,20)]);
 console.log('finds films in the scenario: '+route.films.length);
 for(const bad of [{limit:21},{minPrediction:5},{period:'never'},{actorIds:[]}])assert.equal((await finds('finds_search',bad)).refused?.error,'invalid_arguments',JSON.stringify(bad));
}
// ---- finds_search paging and cut: a route stand-in with more Films than a page ----
{
 let run='run-1',capped=true;const asked=[];
 const entry=n=>({id:'tmdb_'+n,tmdbId:String(n),title:'T'+n,original:null,year:2000,runtime:90,genres:[],prediction:{predictedRating:4.5,probability4Plus:.9,confidence:'high'},shows:[{channelId:'c',channel:'C',start:at('2027-03-27T20:00:00Z')}]});
 const only=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-programme-'));
 fs.copyFileSync('src/mcp-tools/programme.js',path.join(only,'programme.js'));
 const names=[];
 const context=vm.createContext({GuideRoute:{guideChannelNames:async(env,channels)=>{names.push(channels);return {ok:true,names:['C']};}},Date,Intl,URLSearchParams,TextEncoder,TextDecoder,Response,Request,URL,atob,btoa,JSON,Map,Set,
  MCP_READ:{readOnlyHint:true},MCP_TOOLS:[{name:'probe_read',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{}}],mcpIsObject:v=>!!v&&typeof v==='object'&&!Array.isArray(v),
  catalogAvailableRoute:async(env,request,options)=>{asked.push([new URL(request.url).search,options.pageLimit]);options.observe.capped=capped;return Response.json({programmeRunId:run,generatedAt:'t',total:3,films:[1,2,3].map(entry)});}});
 vm.runInContext(mcpPublicationSources(only)+'\nglobalThis.site=MCP_PUBLICATIONS["/mcp/site"];',context);
 fs.rmSync(only,{recursive:true,force:true});
 const finds=async args=>JSON.parse(JSON.stringify((await context.site.handlers.get('finds_search').handler(args,{env:{}})).result.structuredContent));
 const one=await finds({limit:2,channels:['C'],minPrediction:4.5,lastChance:true});
 assert.deepEqual([one.films.map(f=>f.id),one.truncated,one.films[0].shows[0].start,typeof one.nextCursor],[['tmdb_1','tmdb_2'],true,'2027-03-27T21:00+01:00','string']);
 assert.deepEqual(asked[0],['?prediction=4.5&lastChance=1&channel=C',80]);
 assert.deepEqual(names[0],['C']);
 const six={limit:2,channels:Array.from({length:6},(_,n)=>'Первый канал кино и сериалов '+n)};
 const long=await finds(six);assert.ok(long.nextCursor.length<600);
 assert.deepEqual((await finds({...six,cursor:long.nextCursor})).films.map(f=>f.id),['tmdb_3']);
 capped=false;
 const two=await finds({limit:2,channels:['C'],minPrediction:4.5,lastChance:true,cursor:one.nextCursor});
 assert.deepEqual([two.films.map(f=>f.id),two.truncated,two.nextCursor],[['tmdb_3'],false,null]);
 run='run-2';
 assert.equal((await finds({limit:2,channels:['C'],minPrediction:4.5,lastChance:true,cursor:one.nextCursor})).error,'stale_cursor');
}
console.log('mcp-site-programme: all sections passed');
