// AIR-1131: the airings dataset of analytics_query through the REAL built Worker, over the full migration chain (sqlite D1 stand-in that throws on any write). Synthetic data only.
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

// ---- the world: five Films, three listed channels and one excluded ----
const file=L.blank(),F=n=>'film:tmdb:'+n;
for(let n=1;n<=5;n++)L.film(file,F(n),[['tmdb',String(n)]]);
// The product's days are Europe/Madrid ones, which after Madrid midnight are a day ahead of UTC.
const day=offset=>new Date(Date.parse(new Date().toLocaleDateString('en-CA',{timeZone:'Europe/Madrid'}))+offset*86400000).toISOString().slice(0,10);
const ms=(offset,hour=12)=>Date.parse(day(offset)+'T'+String(hour).padStart(2,'0')+':00:00.000Z');
sqlite(file,"INSERT OR REPLACE INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',3,3,"+q(AT)+"),('B','open',1,1,"+q(AT)+');'
 +`INSERT INTO watchlist_film (film_id,updated_at) VALUES (${q(F(2))},${q(AT)});`
 +`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES (${q(F(3))},'rating',5,${q(AT)},'owner','r3','${'3'.repeat(64)}',1,${q(AT)});`);
const HASH=L.sha256('p17e:profile');
// F1 and F2 pass the Finds floor, F4 does not; F5 has no prediction.
for(const [n,rating] of [[1,4.5],[2,4.5],[4,3]]){
 const display={predictedRating:rating,probability4Plus:0.8,confidence:'medium',tasteProfileVersion:1,generatedAt:AT};
 sqlite(file,`INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_${n}',1,${q(HASH)},'f1',1,1,${rating},'k${n}','${'c'.repeat(64)}',${q(AT)},${q(JSON.stringify(display))});`);
}
sqlite(file,"INSERT INTO epg_channel_category (category_key,name,policy,position,revision) VALUES ('x','X','deny_all',0,1);"
 +"UPDATE epg_channel_revision SET revision=1,import_revision=1 WHERE id=1;"
 +[['a',null],['b',null],['empty',null],['adult','x']].map(([id,category])=>`INSERT INTO epg_channel (channel_id,origin,name,category_key,revision,last_seen_revision) VALUES (${q(id)},'xmltv',${q('Name '+id)},${category?q(category):'NULL'},1,1);`).join(''));
const history=(n,channel,offset,basis='discovery',hour=12)=>`INSERT INTO airing_history (channel_id,start_ms,channel,basis,film_id,canonical_film_id) VALUES (${q(channel)},${ms(offset,hour)},${q(channel.toUpperCase())},${q(basis)},'tmdb_${n??'x'}',${n===null?'NULL':q(F(n))});`;
const show=(n,channel,offset,basis='discovery')=>`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,channel,basis,start_ms,canonical_film_id) VALUES ('run-1','tmdb_${n}',${q(channel)},${q(channel.toUpperCase())},${q(basis)},${ms(offset)},${q(F(n))});`;
// F1 first aired 20 days ago and twice more; F2 once; F3 in history but the current run gives that slot to F4; one unattached slot; F5 only in the current run; a future slot.
sqlite(file,`UPDATE published_epg_generation SET published_at=${q(new Date().toISOString())} WHERE programme_run_id='run-1';`
 +history(1,'a',-20)+history(1,'a',-3)+history(1,'b',-2)+history(2,'a',-2,'watchlist')+history(null,'b',-4)+history(3,'b',-5)+history(3,'a',-60)
 +show(4,'b',-5,'catalog')+show(5,'a',-1)+show(1,'a',+2));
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


const all=await query('airings',{metrics:[{op:'count'},{op:'countDistinct',field:'filmId'}]});
assert.equal(all.total.n,6,'history and started slots of the last 7 days, one row per slot, no future slot');
assert.equal(all.total.metrics.countDistinct_filmId,4);
assert.deepEqual(all.window,{from:day(-6),to:day(0),days:7,defaulted:true,maxDays:31});
assert.deepEqual([all.dataSince.history,all.coverage.attached,all.coverage.unattached,all.coverage.currentRun],[day(-60),5,1,true]);
assert.ok(!('channels' in all.coverage)&&!('personal' in all.coverage),'an unnamed source is not read');

const repeats=await query('airings',{groupBy:['repeat']});
assert.deepEqual([by(repeats,'repeat'),repeats.unknown.groupBy],[{yes:2,no:3},{repeat:1}]);
assert.deepEqual(by(await query('airings',{groupBy:['filmSeen']}),'filmSeen'),{known:2,new:3});
assert.deepEqual(by(await query('airings',{groupBy:['basis']}),'basis'),{discovery:4,watchlist:1,catalog:1});
for(const [name,expected] of [['watchlist',{yes:1,no:4}],['watched',{no:5}]])assert.deepEqual(by(await query('airings',{groupBy:[name]}),name),expected);
const finds=await query('airings',{groupBy:['find']});
assert.deepEqual([by(finds,'find'),finds.unknown.groupBy],[{yes:2,no:2},{find:2}],'no prediction and unattached are unknown, never no');
// Without a confidence the Finds page does not offer the film.
sqlite(file,"UPDATE prediction_pointer SET display_json=json_remove(display_json,'$.confidence') WHERE film_id='tmdb_1';");
assert.deepEqual(by(await query('airings',{groupBy:['find']}),'find'),{no:4});
const weekdays=await query('airings',{groupBy:['weekday']});
assert.equal(Object.values(by(weekdays,'weekday')).reduce((a,b)=>a+b),6);
assert.deepEqual(by(await query('airings',{groupBy:['hour'],filters:[{field:'date',op:'eq',value:day(-2)}]}),'hour'),{[new Date(ms(-2)).toLocaleString('en-GB',{timeZone:'Europe/Madrid',hour:'2-digit'})|0]:2});

const channels=await query('airings',{groupBy:['channelId']});
assert.deepEqual(by(channels,'channelId'),{a:3,b:3});
assert.deepEqual([channels.coverage.channels.listed,channels.coverage.channels.withAttachedFilm,channels.coverage.channels.channels],[3,2,[{channelId:'empty',name:'Name empty',unattachedSlots:0}]]);

const wide=await query('airings',{filters:[{field:'date',op:'gte',value:day(-30)}]});
assert.deepEqual([wide.total.n,wide.window.days,wide.window.defaulted],[7,31,false]);
const old=await query('airings',{filters:[{field:'date',op:'lte',value:day(-55)}]});
assert.deepEqual([old.total.n,old.window.from,old.window.days],[1,day(-61),7]);
assert.equal((await call({dataset:'airings',filters:[{field:'date',op:'gte',value:day(-31)}]})).structuredContent.error,'window_too_wide');
assert.equal((await call({dataset:'airings',filters:[{field:'date',op:'lastDays',value:3},{field:'date',op:'lt',value:day(-10)}]})).structuredContent.error,'invalid_arguments');

// A slot the current run gave to another film is not a Film's earlier airing.
sqlite(file,history(1,'empty',-45)+show(9,'empty',-45));
const firstSeen=await query('airings',{filters:[{field:'date',op:'eq',value:day(-20)}],groupBy:['filmSeen','repeat']});
assert.deepEqual(firstSeen.groups.map(group=>[group.key,group.n]),[[{filmSeen:'new',repeat:'no'},1]]);

// A current-run row not attached yet keeps the history's Film of the same slot; another film there does not inherit it.
const unbound=(id,channel)=>`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,basis,start_ms) VALUES ('run-1',${q(id)},${q(channel)},'discovery',${ms(-12)});`;
sqlite(file,history(2,'a',-12)+history(2,'b',-12)+unbound('tmdb_2','a')+unbound('tmdb_7','b'));
const kept=await query('airings',{filters:[{field:'date',op:'eq',value:day(-12)}],groupBy:['channelId','attached']});
assert.deepEqual(kept.groups.map(group=>group.key),[{channelId:'a',attached:'yes'},{channelId:'b',attached:'no'}]);
sqlite(file,`DELETE FROM airing_history WHERE start_ms IN (${ms(-12)},${ms(-45)});DELETE FROM published_epg_show WHERE start_ms IN (${ms(-12)},${ms(-45)});`);

// Every read of the history, the run and the redirects is a seek: history only grows.
const plans=[];
for(const text of new Set(wrapped.texts.filter(text=>/airing_history|published_epg_show|film_redirect/.test(text)&&/^SELECT/.test(text)&&!text.includes('sqlite_master')))){
 const plan=spawnSync('sqlite3',[file,'EXPLAIN QUERY PLAN '+text],{encoding:'utf8'});
 assert.equal(plan.status,0,plan.stderr);
 assert.doesNotMatch(plan.stdout,/SCAN (airing_history|published_epg_show|film_redirect|h|s)\b(?! USING (COVERING )?INDEX airing_history_by_start)/,text+'\n'+plan.stdout);
 plans.push(plan.stdout);
}
const joined=plans.join('');
for(const seek of [/airing_history_by_start \(start_ms>\? AND start_ms<\?\)/,/published_epg_show_by_generation \(programme_run_id=\? AND start_ms>\? AND start_ms<\?\)/,/airing_history_by_film \(canonical_film_id=\?\)/,/film_redirect_by_target/])assert.match(joined,seek);

// A retired Film id in the history counts for the survivor, its earlier slot included.
L.film(file,F(8),[['tmdb','8']]);
sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(F(8))},${q(F(5))},${q(AT)});`+history(8,'b',-40)+history(8,'a',-6,'catalog'));
const merged=await query('airings',{filters:[{field:'filmId',op:'eq',value:F(5)}],groupBy:['filmSeen','repeat']});
assert.deepEqual(merged.groups.map(group=>[group.key,group.n]),[[{filmSeen:'known',repeat:'yes'},2]]);

// Without a current run only the history answers.
sqlite(file,"UPDATE published_epg_authority SET cutover='held' WHERE id=1;");
const noRun=await query('airings');
assert.deepEqual([noRun.total.n,noRun.coverage.currentRun],[6,false]);

// Without the history table the dataset refuses: nothing is "not shown".
sqlite(file,'DROP TABLE airing_history;');
assert.equal((await call({dataset:'airings'})).structuredContent.error,'airing_history_unavailable');
console.log('mcp-site-analytics-airings: bounded date window over history and the current run, repeats, Finds, channels without films, unknown apart from zero, index seeks, no write');
