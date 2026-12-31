// AIR-1130: the Watchlist datasets (watchlist, watchlist_adds) of analytics_query through the REAL built Worker, over the full migration chain (sqlite D1 stand-in that throws on any write). Synthetic data only.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import * as L from './prediction-p17e-bundle-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as Store from '../src/event-record-store.js';

const {q,AT,sqlite}=L;
const TEAM='https://site-films-team.cloudflareaccess.com',AUD='b2'.repeat(32),OWNER='owner@example.test',HOST='https://iptv.example';
const signing=await crypto.webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const jwk={...await crypto.webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'};
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const now=Math.floor(Date.now()/1000),input=encode({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+encode({aud:[AUD],email:OWNER,exp:now+600,iat:now,nbf:now,iss:TEAM,sub:'owner',type:'app'});
const token=input+'.'+Buffer.from(await crypto.webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(input))).toString('base64url');

// ---- the world: five Watchlist Films, one that left ----
const file=L.blank(),F=n=>'film:tmdb:'+n;
for(let n=1;n<=7;n++){
 L.film(file,F(n),[['tmdb',String(n)],['letterboxd','lid'+n]]);
 sqlite(file,`INSERT INTO film_metadata (film_id,schema_version,year,runtime,genres_json,payload_json,content_sha256,updated_at) VALUES (${q(F(n))},1,${1990+n*5},100,${q(n%2?'["drama"]':'["crime"]')},'{}','${'a'.repeat(64)}',${q(AT)});`);
}
// The product's days are Europe/Madrid ones, which after Madrid midnight are a day ahead of UTC.
const day=offset=>new Date(Date.parse(new Date().toLocaleDateString('en-CA',{timeZone:'Europe/Madrid'}))+offset*86400000).toISOString().slice(0,10);
const noon=date=>date+'T12:00:00.000Z';
sqlite(file,"INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',3,3,"+q(AT)+"),('B','open',1,1,"+q(AT)+');'
 +'UPDATE event_authority SET mode=\'d1\',generation=1,switched_at='+q(AT)+' WHERE id=1;'
 +[1,2,3,4,5].map(n=>`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(F(n))},${q(AT)});`).join(''));
// Events: a baseline (no add date), F1 and F6 added, F2 added twice (one episode), F6 and F7 removed, F3 added, removed and added again. F4, F5 have no recorded add.
let order=0;
const writer={DB:d1Standin(file)};
async function event(date,added,removed=[],extra={}){
 const ref=(role,n,ord)=>({role,ord,sourceKind:'letterboxd',sourceRef:'lid'+n,title:'T'+n,year:2000});
 await Store.publishEvent(writer,{id:'w-'+(++order),type:'watchlist',occurredAt:noon(date),details:{total:1,...extra},refs:[...added.map((n,i)=>ref('added',n,i)),...removed.map((n,i)=>ref('removed',n,i))],sources:[]});
}
await event('2026-01-01',[4],[],{baseline:true});
await event('2026-02-01',[1,6]);
await event('2026-02-05',[2,3]);
await event('2026-02-06',[2,99]);
await event('2026-03-01',[],[3,6]);
await event('2026-04-01',[3,7]);
await event('2026-05-01',[],[7]);
const fact=(n,kind,value)=>`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES (${q(F(n))},${q(kind)},${value},${q(AT)},'owner','${kind}${n}','${String(n).repeat(64)}',1,${q(AT)});`;
const viewing=(n,date,rewatch='false')=>`INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,rating_at_entry,ratings_at_entry_json,rewatch,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES (${q(F(n))},'v${n}-${date}','viewing_id','${n}${String(date??'00').slice(-2)}',${date===null?'NULL':q(date)},1,1,4,'[]',${q(rewatch)},'[]','[]',${q(AT)},${q(AT)},1,1,${q(AT)});`;
// F1 watched 10 days after its add; F2 watched before its add (rewatch) and not after; F6 watched after it left; F7 has only an undated viewing.
sqlite(file,fact(1,'rating',5)+fact(2,'watched',1)+viewing(1,'2026-02-11')+viewing(2,'2025-06-01')+viewing(6,'2026-03-15')+viewing(7,null)
 +`INSERT INTO film_anticipation (film_id,subscribed_at,subscribed_on) VALUES (${q(F(4))},${q(AT)},'2026-11-25');`);
const HASH=L.sha256('p17e:profile');
for(const [n,rating] of [[1,4.5],[3,3.5]]){
 const display={predictedRating:rating,probability4Plus:0.6,confidence:'medium',tasteProfileVersion:1,generatedAt:AT};
 sqlite(file,`INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_${n}',1,${q(HASH)},'f1',1,1,${rating},'k${n}','${'c'.repeat(64)}',${q(AT)},${q(JSON.stringify(display))});`);
}
// Airing history: F1 shown 40 and 10 days ago, F3 only in the current run, one slot without a canonical Film. The history slot of F5 is listed by the current run under F4, so it is not F5's.
const ms=offset=>Date.parse(noon(day(offset)));
const slot=(table,n,channel,offset,film='f'+n)=>table==='history'
 ?`INSERT INTO airing_history (channel_id,start_ms,channel,film_id,canonical_film_id) VALUES (${q(channel)},${ms(offset)},'C',${q(film)},${n===null?'NULL':q(F(n))});`
 :`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,canonical_film_id) VALUES ('run-1',${q(film)},${q(channel)},${ms(offset)},${q(F(n))});`;
sqlite(file,`UPDATE published_epg_generation SET published_at=${q(new Date().toISOString())} WHERE programme_run_id='run-1';`
 +slot('history',1,'a',-40)+slot('history',1,'a',-10)+slot('history',null,'z',-90)+slot('history',5,'b',-3)+slot('run',4,'b',-3)+slot('run',3,'c',-2)+slot('run',2,'d',+2));

const bundle=L.loadBundle('dormant');
bundle.world.AbortSignal=AbortSignal;
bundle.world.fetch=async url=>{assert.equal(String(url),TEAM+'/cdn-cgi/access/certs','only the signing keys are fetched');return Response.json({keys:[jwk]});};
const objects=L.activeProfile(file);
const wrapped=L.envOf(file,{objects});
const env={...wrapped.env,MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_SITE_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:OWNER};
const call=async args=>(await (await bundle.worker.fetch(new Request(HOST+'/mcp/site',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json','MCP-Protocol-Version':'2025-11-25','Cf-Access-Jwt-Assertion':token},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'analytics_query',arguments:args}})}),env,{waitUntil(){}})).json()).result;
const query=async(dataset,args={})=>{const result=await call({dataset,...args});assert.ok(!result.isError,result.content[0].text.slice(0,400));return result.structuredContent;};
const by=(body,name)=>Object.fromEntries(body.groups.map(group=>[group.key[name],group.n]));
const films=async(dataset,filters)=>(await query(dataset,{groupBy:['filmId'],filters})).groups.map(group=>group.key.filmId).sort();

const all=await query('watchlist');
assert.equal(all.total.n,5);
assert.deepEqual(all.coverage,{films:5,withoutMetadata:0,members:5},'an unnamed source is not read');
assert.deepEqual(by(await query('watchlist',{groupBy:['viewing']}),'viewing'),{first:3,rewatch:2});
assert.deepEqual(by(await query('watchlist',{groupBy:['genre']}),'genre'),{drama:3,crime:2});

// Add dates from Events: the baseline and a film without an add are unknown; a removal ends an episode.
const added=await query('watchlist',{groupBy:['addedDate']});
assert.deepEqual(by(added,'addedDate'),{'2026-02-01':1,'2026-02-05':1,'2026-04-01':1});
assert.deepEqual(added.unknown.groupBy,{addedDate:2});
assert.deepEqual(added.coverage.addDates,{state:'ok',eventsSince:'2026-02-01',unresolvedReferences:1,known:3});

const forecast=await query('watchlist',{groupBy:['predictedRating'],metrics:[{op:'count'}]});
assert.deepEqual(by(forecast,'predictedRating'),{4.5:1,3.5:1});
assert.deepEqual([forecast.unknown.groupBy,forecast.coverage.predictions],[{predictedRating:3},{state:'ok',withPrediction:2}]);
assert.deepEqual(by(await query('watchlist',{groupBy:['anticipated']}),'anticipated'),{yes:1,no:4});

// Airings: history and the current run's started slots; a future slot and a slot the run gives to another film do not count.
const aired=await query('watchlist',{groupBy:['aired']});
assert.deepEqual(by(aired,'aired'),{yes:3,no:2});
assert.deepEqual(aired.coverage.airing.state+':'+aired.coverage.airing.unattachedSlots+':'+aired.coverage.airing.historySince+':'+aired.coverage.airing.currentRun,'ok:1:'+day(-90)+':true');
assert.deepEqual(await films('watchlist',[{field:'aired',op:'eq',value:'no'}]),[F(2),F(5)]);
assert.deepEqual(by(await query('watchlist',{groupBy:['daysSinceAired']}),'daysSinceAired'),{2:1,3:1,10:1});

// Recorded adds, removed films included.
const adds=await query('watchlist_adds');
assert.equal(adds.total.n,6,'F1, F2, F3 twice, F6, F7');
assert.deepEqual(by(await query('watchlist_adds',{groupBy:['daysToWatch']}),'daysToWatch'),{10:1,42:1});
const watchedAfter=await query('watchlist_adds',{groupBy:['watchedAfterAdd']});
assert.deepEqual([by(watchedAfter,'watchedAfterAdd'),watchedAfter.unknown.groupBy],[{yes:2,no:3},{watchedAfterAdd:1}],'an undated viewing leaves it unknown');
const kinds=await query('watchlist_adds',{groupBy:['viewing']});
assert.deepEqual([by(kinds,'viewing'),kinds.unknown.groupBy],[{first:4,rewatch:1},{viewing:1}]);
assert.deepEqual(await films('watchlist_adds',[{field:'stillListed',op:'eq',value:'yes'}]),[F(1),F(2),F(3)]);

// The accuracy metrics need an actual rating.
for(const op of ['mae','calibration'])assert.equal((await call({dataset:'watchlist',metrics:[{op}]})).structuredContent.error,'invalid_arguments');

// The history's check of the current run searches the slot, not the whole run.
const historySql=wrapped.texts.find(text=>text.includes('CROSS JOIN airing_history'));
const plan=spawnSync('sqlite3',[file,'EXPLAIN QUERY PLAN '+historySql],{encoding:'utf8'});
assert.match(plan.stdout,/published_epg_show_by_generation \(programme_run_id=\? AND start_ms=\?\)/,plan.stdout+plan.stderr);

// A retired Film id in an add reference and in the history counts for the survivor.
L.film(file,F(8),[['letterboxd','lid8']]);
sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(F(8))},${q(F(5))},${q(AT)});`+slot('history',8,'r',-20));
await event('2026-04-10',[8]);
const merged=await query('watchlist',{filters:[{field:'filmId',op:'eq',value:F(5)}],groupBy:['addedDate','lastAiredDate']});
assert.deepEqual(merged.groups.map(group=>group.key),[{addedDate:'2026-04-10',lastAiredDate:day(-20)}]);

// Without a current run a Film with no retained airing is unknown, not "not shown"; the history still answers for the others.
sqlite(file,"UPDATE published_epg_authority SET cutover='held' WHERE id=1;");
const noRun=await query('watchlist',{groupBy:['aired']});
assert.deepEqual([by(noRun,'aired'),noRun.unknown.groupBy,noRun.coverage.airing.currentRun],[{yes:2},{aired:3},false]);

// Without the history table (0106 not applied) every airing fact is unknown, never "not shown".
sqlite(file,'DROP TABLE airing_history;');
const none=await query('watchlist',{groupBy:['aired'],metrics:[{op:'countKnown',field:'daysSinceAired'}]});
assert.deepEqual([none.groups,none.unknown.groupBy,none.coverage.airing],[[],{aired:5},{state:'unavailable',reason:'airing_history_not_applied'}]);
assert.equal((await query('watchlist',{filters:[{field:'aired',op:'eq',value:'no'}]})).total.n,0);

// AIR-1272: rarity of the shared reader. An unfilled projection is named in coverage and refuses a filter; it never reads as no rare films.
const unfilled=await query('watchlist',{groupBy:['rarity']});
assert.deepEqual([unfilled.groups,unfilled.unknown.groupBy,unfilled.coverage.rarity],[[],{rarity:5},{state:'unavailable',reason:'not_filled'}]);
const refusedRare=(await call({dataset:'watchlist',filters:[{field:'rarity',op:'eq',value:'rare'}]})).structuredContent;
assert.deepEqual([refusedRare.error,refusedRare.message],['filter_unavailable','rarity cannot be read now: not_filled']);
const stamp=new Date().toISOString(),covered=Array.from({length:60},(_,n)=>day(-n));
sqlite(file,'DELETE FROM film_airing_rarity_state;DELETE FROM notification_pass;'
 +`INSERT INTO film_airing_rarity_state (id,fill_started_at,fill_paged_at,fill_completed_at,history_since,last_success_at,maintained_published_at,strict_from_day,early_covered_days) VALUES (1,${q(stamp)},${q(stamp)},${q(stamp)},${q(day(-59))},${q(stamp)},${q(stamp)},${q(day(1))},${q(JSON.stringify(covered))});`
 +`INSERT INTO notification_pass (id,baseline_at,last_success_at) VALUES (1,${q(stamp)},${q(stamp)});`
 +`INSERT INTO film_airing_rarity (film_id,recent_days,latest_day,rare_from) VALUES (${q(F(1))},${q(JSON.stringify([1,2,3,4,5,6].map(n=>day(-n))))},${q(day(-1))},${q(day(54))});`
 +`INSERT INTO film_airing_rarity (film_id,recent_days,latest_day,stale) VALUES (${q(F(3))},${q(JSON.stringify([day(-1)]))},${q(day(-1))},1);`
 +`INSERT INTO film_airing_rarity (film_id,recent_days,latest_day) VALUES (${q(F(5))},${q(JSON.stringify([day(-2)]))},${q(day(-2))});`);
const rarity=await query('watchlist',{groupBy:['rarity']});
assert.deepEqual([by(rarity,'rarity'),rarity.unknown.groupBy,rarity.coverage.rarity],[{rare:2,not_rare:1},{rarity:2},{state:'ok',known:3}]);
assert.deepEqual(await films('watchlist',[{field:'rarity',op:'eq',value:'rare'}]),[F(2),F(5)],'F2 is first known on air, F5 has one day');
assert.deepEqual(await films('watchlist',[{field:'rarity',op:'ne',value:'rare'}]),[F(1)],'unknown is not not_rare');

// Events not on D1: add dates are unknown; the adds dataset refuses.
sqlite(file,'DROP TRIGGER event_authority_one_way;DROP TRIGGER event_authority_chain;');
sqlite(file,"UPDATE event_authority SET mode='r2',generation=0,switched_at=NULL WHERE id=1;");
const noEvents=await query('watchlist',{groupBy:['addedDate']});
assert.deepEqual([noEvents.unknown.groupBy,noEvents.coverage.addDates.state],[{addedDate:5},'unavailable']);
assert.equal((await call({dataset:'watchlist_adds'})).structuredContent.error,'events_unavailable');
// Membership without an authority is refused, never an empty list.
sqlite(file,'DROP TABLE watchlist_membership_authority;');
assert.equal((await call({dataset:'watchlist'})).structuredContent.error,'watchlist_unavailable');
console.log('mcp-site-analytics-watchlist: members, add dates and time to watch from Events, predictions, «Особо жду», airing history and its absence, no write');
