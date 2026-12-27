// AIR-1219: a shifted or added broadcast is not new evidence for the retry and terminal rules; a given-up observation is looked at again 30 days after its last check.
// The paged chunk runs against a local sqlite stand-in of D1 with a stubbed TMDB. Nothing here calls Cloudflare, TMDB or production D1.
import {addRefColumns,useStandInBinding} from './typed-refs-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import * as Authority from '../src/discovery-authority.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopyOf} from './schema-template.mjs';
useStandInBinding();

const DAY=86400000,RUN='run-airtime';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-airtime-retries-'));
const chain=['0001_schema_v1','0002_generation_stage','0003_candidate_show_identity','0004_projection_state','0005_film_sync_state','0006_metadata_cache','0007_prediction_authority','0008_published_epg_authority','0009_owner_review_authority','0010_ratings_authority','0011_discovery_authority'];
const sql=(file,text)=>{const result=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(result.status!==0)throw new Error(result.stderr);const out=result.stdout.trim();return out?JSON.parse(out):[];};
const started=Date.now(),soon=started+3600000;
const obs=(key,{start=soon,duration=100}={})=>({key,title:'Film '+key,normalizedTitle:'film '+key,year:2001,durations:[duration],shows:[{channelId:'c',channel:'C',start,end:start+1000}],seenInLatestSnapshot:true,lastAiring:start});
const oldKey=(key,options)=>Authority.evidenceKey(obs(key,{...options,start:soon-DAY}));
const stamp=age=>new Date(Date.now()-age).toISOString();
const gaveUp=(key,age,extra={})=>({status:'no_confident_match',attempts:5,evidenceKey:oldKey(key),terminalReason:'repeated_uncertain_match',retryAt:null,checkedAt:stamp(age),...extra});
const waiting=(key,extra={})=>({status:'no_confident_match',attempts:2,evidenceKey:oldKey(key),retryAt:new Date(Date.now()+DAY).toISOString(),checkedAt:stamp(DAY),...extra});

let databases=0;
async function fixture(rows,catalog=null){
 const file=path.join(root,'a-'+(databases++)+'.sqlite');
 migratedCopyOf(file,chain);addRefColumns(file);
 sql(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
 const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),discoveryLease:null,TMDB_API_READ_ACCESS_TOKEN:'test',TMDB_REQUEST_INTERVAL_MS:0};
 const {lease}=await Authority.acquireLease(env,{programmeRunId:null});
 env.discoveryLease=lease;
 await Authority.ingestLedger(env,{programmeRunId:RUN,handoff:true,lease,items:(async function*(){for(const row of rows)yield row.item;})()});
 // Above READ_CAP the chunk takes the paged path.
 sql(file,`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<${20001-rows.length-1}) INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, evidence_key, seen_in_latest, last_seen_at, last_airing, confirmed_tmdb_id, payload_json) SELECT 'active','w'||printf('%05d',i),'active','${RUN}','t','T',1990,'',0,1,NULL,NULL,'{"seenInLatestSnapshot":false,"lastSeenAt":1,"title":"T","normalizedTitle":"t","year":1990,"durations":[90]}' FROM n`);
 const decisions=Object.fromEntries(rows.filter(row=>row.decision).map(row=>[row.item.key,row.decision]));
 // A decision is written on the evidence of its day; the observation then moves on to today's airings, as after a new EPG.
 const setKey=(key,value)=>sql(file,`UPDATE discovery_observation SET evidence_key='${value}' WHERE observation_key='${key}'`);
 for(const row of rows)if(row.decision?.evidenceKey)setKey(row.item.key,row.decision.evidenceKey);
 if(Object.keys(decisions).length)await Authority.routeWrite(env,'epg/discovery-resolution.json',decisions);
 for(const row of rows)setKey(row.item.key,Authority.evidenceKey(row.item));
 if(catalog)await Authority.upsertAdmissions(env,catalog,{lease});
 await Authority.releaseLease(env,lease);
 env.discoveryLease=null;
 return {file,env};
}
function resolver(respond){
 const searched=[];
 const context=vm.createContext({console:{log(){},error(){},warn(){}},Date,Promise,URL,URLSearchParams,AbortSignal,TextEncoder,TextDecoder,crypto:webcrypto,setTimeout,clearTimeout,
  fetch(url){const parsed=new URL(url);searched.push(parsed.pathname.includes('/movie/')&&!parsed.pathname.includes('/search/')?'detail:'+parsed.pathname.split('/').pop():'search:'+parsed.searchParams.get('query'));const [status,body]=respond(parsed);return Promise.resolve(new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}}));},
  DiscoveryAuthority:Authority,pinEpg:async value=>value,refreshPredictionQueue:async()=>{},
  loadJSON:async(target,key)=>{if(key==='sync.json')return null;if(key==='programme.json')return {runId:RUN,films:[]};if(key==='epg/published-generation.json')return {phase:'published',programmeRunId:RUN};const routed=await Authority.routeRead(target,key);return routed.handled?routed.value:null;},
  saveJSON:async(target,key,value)=>{const routed=await Authority.routeWrite(target,key,value);if(!routed.handled)throw new Error('not stored');}});
 for(const name of ['src/domain/film-person.js','src/domain/scored-resolution.js','src/domain/resolution-acceptance.js','src/sources.js','src/discovery.js'])vm.runInContext(fs.readFileSync(name,'utf8'),context);
 return {context,searched};
}
async function chunk(env,context){
 const {lease}=await Authority.acquireLease(env,{programmeRunId:RUN});env.discoveryLease=lease;
 const result=await context.resolveDiscoveryChunk(env,{films:[]},24,lease);
 await Authority.releaseLease(env,lease);
 return result;
}
const stored=(file,key)=>JSON.parse(sql(file,`SELECT payload_json FROM discovery_decision WHERE observation_key='${key}'`)[0].payload_json);
const selected=async env=>{const page=await Authority.selectActionableObservations(env,{touchLimit:0});return {keys:page.items.map(row=>row.candidate.key).sort(),remaining:page.remaining,waitingRetry:page.waitingRetry};};

// 1. SQL and JavaScript select the same rows. Stored keys carry yesterday's airings: the deploy reopens nothing by itself.
const rows=[
 {item:obs('shifted-terminal'),decision:gaveUp('shifted-terminal',DAY)},
 {item:obs('shifted-waiting'),decision:waiting('shifted-waiting')},
 {item:obs('shifted-budget'),decision:waiting('shifted-budget',{deferReason:'wall_budget'})},
 {item:obs('no-check-time'),decision:gaveUp('no-check-time',0,{checkedAt:undefined})},
 {item:obs('month-old'),decision:gaveUp('month-old',31*DAY)},
 {item:obs('longer',{duration:120}),decision:gaveUp('longer',DAY)},
 {item:obs('excluded'),decision:{status:'excluded_nonfilm',reason:'series_part',evidenceKey:oldKey('excluded'),checkedAt:stamp(DAY)}},
];
{
 const {env}=await fixture(rows);
 const page=await selected(env);
 // `excluded` keeps the exact-key rule: that reopening is not a retry rule. `shifted-budget` waits its fenced time in SQL.
 assert.deepEqual(page.keys,['excluded','longer','month-old']);
 assert.equal(page.remaining,3);
 assert.equal(page.waitingRetry,1,'only the wall-budget fence keeps a generation open; a held row never does');
 const {context}=resolver(()=>[200,{results:[]}]);
 const actionable=name=>context.resolutionActionability(rows.find(row=>row.item.key===name).item,rows.find(row=>row.item.key===name).decision,Date.now());
 for(const name of ['shifted-terminal','shifted-waiting','no-check-time'])assert.equal(actionable(name),false,name);
 for(const name of ['longer','month-old','excluded'])assert.equal(actionable(name),true,name);
 const counts=context.discoveryCounts(rows.map(row=>row.item),Object.fromEntries(rows.map(row=>[row.item.key,row.decision])),Date.now());
 assert.equal(counts.terminalNoMatch,3,'shifted-terminal, no-check-time and month-old stay counted as given up');
 assert.equal(counts.retryBackoff,2);
 assert.equal(vm.runInContext('DISCOVERY_TERMINAL_RECHECK_MS',context),Authority.TERMINAL_RECHECK_MS);
}

// 1a. A wait is N daily passes: whatever hour a pass reaches the row, pass N finds it due and pass N-1 does not, in the resolver and in SQL.
{
 const {context}=resolver(()=>[200,{results:[]}]);
 const evening=Date.UTC(2026,11,27,20,0),HOUR=3600000;
 for(const [attempt,days] of [[1,1],[2,2],[3,4],[4,7]]){
  const retryAt=Date.parse(context.discoveryRetryAt(evening,attempt));
  // The next runs walk this row up to 11 hours earlier or later in the day.
  for(const drift of [-11*HOUR,0,11*HOUR]){
   assert.ok(retryAt<=evening+days*DAY+drift,`attempt ${attempt} is due on pass ${days}`);
   if(days>1)assert.ok(retryAt>evening+(days-1)*DAY+drift,`attempt ${attempt} is not due on pass ${days-1}`);
  }
 }
 const recorded={};
 context.recordUncertain(recorded,obs('fresh'),'no_confident_match',evening);
 assert.equal(recorded.fresh.retryAt,new Date(evening+DAY/2).toISOString());
 const given=gaveUp('monthly',0,{checkedAt:new Date(evening).toISOString()});
 for(const drift of [-11*HOUR,11*HOUR]){
  assert.equal(context.terminalRecheckDue(given,evening+30*DAY+drift),true);
  assert.equal(context.terminalRecheckDue(given,evening+29*DAY+drift),false);
 }
 const {env}=await fixture([{item:obs('monthly'),decision:gaveUp('monthly',30*DAY-11*HOUR)},{item:obs('early'),decision:gaveUp('early',29*DAY+11*HOUR)}]);
 assert.deepEqual((await selected(env)).keys,['monthly']);
}

// 2. A re-check that finds nothing holds the row for another 30 days: no new 5-attempt cycle, and the generation completes.
{
 const {file,env}=await fixture([{item:obs('gone'),decision:gaveUp('gone',31*DAY)},{item:obs('quiet'),decision:gaveUp('quiet',29*DAY)}]);
 const {context,searched}=resolver(()=>[200,{results:[]}]);
 const result=await chunk(env,context);
 assert.equal(result.checked,1);
 assert.equal(result.stage,'complete');
 assert.ok(searched.length&&searched.every(item=>item==='search:Film gone'));
 const after=stored(file,'gone');
 assert.equal(after.terminalReason,'repeated_uncertain_match');
 assert.equal(after.attempts,6);
 assert.equal(after.retryAt,null);
 assert.ok(Date.parse(after.checkedAt)>=started,'the re-check stamped its own time');
 assert.equal(after.evidenceKey,Authority.evidenceKey(obs('gone')));
 const calls=searched.length;
 assert.equal((await chunk(env,context)).checked,0);
 assert.equal(searched.length,calls);
}

// 3. The re-check can verify: TMDB got the film later. The same holds after a duration change.
const movie={id:77,title:'Film later',original_title:'Film later',release_date:'2001-06-01',runtime:100,overview:'x',genres:[{id:18,name:'Drama'}],credits:{cast:[],crew:[]},translations:{translations:[]},alternative_titles:{titles:[]}};
const found=url=>url.pathname.includes('/search/')?[200,{total_pages:1,results:[movie]}]:[200,movie];
for(const decision of [gaveUp('later',31*DAY),gaveUp('later',DAY,{evidenceKey:oldKey('later',{duration:55})}),gaveUp('later',31*DAY,{status:'needs_verification',terminalReason:'awaiting_confirmation'})]){
 const {file,env}=await fixture([{item:obs('later'),decision}]);
 const {context}=resolver(found);
 await chunk(env,context);
 assert.equal(stored(file,'later').status,'verified');
}

// 4. A re-check that now only finds an unconfirmed candidate stays held.
{
 const {file,env}=await fixture([{item:obs('later'),decision:gaveUp('later',31*DAY)}]);
 const {context}=resolver(url=>url.pathname.includes('/search/')?[200,{total_pages:1,results:[movie]}]:[200,{...movie,credits:{cast:[{character:'Self - Host'}],crew:[]}}]);
 await chunk(env,context);
 const after=stored(file,'later');
 assert.equal(after.status,'needs_verification');
 assert.equal(after.terminalReason,'awaiting_confirmation');
 assert.equal(after.attempts,6);
}

// 5. A final TMDB refusal closes the re-check for 30 days instead of being asked again every chunk.
{
 const {file,env}=await fixture([{item:obs('later'),decision:gaveUp('later',31*DAY)}]);
 const {context}=resolver(url=>url.pathname.includes('/search/')?[200,{total_pages:1,results:[movie]}]:[404,{}]);
 const result=await chunk(env,context);
 assert.equal(result.error,null);
 const after=stored(file,'later');
 assert.equal(after.terminalReason,'repeated_uncertain_match');
 assert.ok(Date.parse(after.checkedAt)>=started,'the re-check stamped its own time');
 assert.deepEqual((await selected(env)).keys,[]);
}

// 6. A transport error after a duration change leaves the row open: the fence does not carry the old give-up to the new key.
{
 const {file,env}=await fixture([{item:obs('later'),decision:gaveUp('later',DAY,{evidenceKey:oldKey('later',{duration:55})})}]);
 const {context}=resolver(()=>[500,{}]);
 const result=await chunk(env,context);
 assert.ok(result.error);
 const after=stored(file,'later');
 assert.equal(after.terminalReason,null);
 assert.equal(after.attempts,undefined);
 assert.equal(after.deferReason,'wall_budget');
}

// 6a. Changed durations start a new attempt series: one miss is the first attempt, whether the row had given up or was one short of it.
for(const decision of [gaveUp('later',DAY,{evidenceKey:oldKey('later',{duration:55})}),waiting('later',{attempts:4,evidenceKey:oldKey('later',{duration:55})})]){
 const {file,env}=await fixture([{item:obs('later'),decision}]);
 const {context}=resolver(()=>[200,{results:[]}]);
 await chunk(env,context);
 const after=stored(file,'later');
 assert.deepEqual([after.attempts,after.terminalReason],[1,null]);
}

// 6b. The SQL comparison is `sameObserved` of the resolver, for any title text, empty segments and stored keys of another shape.
{
 const {context}=resolver(()=>[200,{results:[]}]);
 const shows=[[],[{channelId:'c',start:1}],[{channelId:'c',start:2},{channelId:'д',start:3}]];
 const observations=[];
 for(const normalizedTitle of ['', 'a','a|b','a|2001|100','богатыри','фильм 🎬'])for(const year of [null,2001,2002])for(const durations of [[],[100],[100,120]])for(const list of shows)observations.push({normalizedTitle,year,durations,shows:list});
 const picked=observations.filter((item,index)=>index%3===0);
 const stored=[null,'other','a|b','',...observations.filter((item,index)=>index%2===0).map(item=>Authority.evidenceKey(item))];
 const quote=value=>value==null?'NULL':"'"+value.replaceAll("'","''")+"'";
 const file=path.join(root,'parity.sqlite');
 const rows=sql(file,`CREATE TABLE o(n INTEGER,normalized_title TEXT,evidence_key TEXT);CREATE TABLE d(m INTEGER,evidence_key TEXT);
INSERT INTO o VALUES ${picked.map((item,n)=>`(${n},${quote(item.normalizedTitle)},${quote(Authority.evidenceKey(item))})`).join(',')};
INSERT INTO d VALUES ${stored.map((value,m)=>`(${m},${quote(value)})`).join(',')};
SELECT o.n AS n,d.m AS m,IFNULL(${Authority.ACTIONABLE_SAME},0) AS same FROM o,d`);
 assert.equal(rows.length,picked.length*stored.length);
 let matched=0;
 for(const row of rows){
  // A stored empty key is "no key" in JavaScript only; no writer stores one.
  if(stored[row.m]==='')continue;
  const expected=context.sameObserved(stored[row.m],picked[row.n]);
  assert.equal(!!row.same,expected,JSON.stringify([picked[row.n],stored[row.m]]));
  if(expected)matched++;
 }
 assert.ok(matched>picked.length);
}

// 7. A re-check the gate refuses without a decision (another identity holds that id) is closed for 30 days too.
{
 const {file,env}=await fixture([{item:obs('later'),decision:gaveUp('later',31*DAY)}],{tmdb_77:{id:'tmdb_77',tmdbId:'77',canonicalIdentity:'tmdb:77',conflictingTmdbIds:['78'],title:'Film later',original:'Film later',year:2001}});
 const {context}=resolver(found);
 await chunk(env,context);
 const after=stored(file,'later');
 assert.equal(after.status,'no_confident_match');
 assert.equal(after.terminalReason,'repeated_uncertain_match');
 assert.equal(after.deferReason,undefined);
 assert.ok(Date.parse(after.checkedAt)>=started,'the re-check stamped its own time');
}

// 8. A give-up on a TMDB card without a runtime (status duration_mismatch, reason detail_runtime_mismatch) is reached by the re-check, reads the card afresh, never accepts
// without a runtime, and verifies once TMDB has one. The stored row is the shape a long-held one has: an old airing list and the past budget fence of an earlier look.
{
 const held={status:'duration_mismatch',reason:'detail_runtime_mismatch',attempts:5,evidenceKey:oldKey('later'),terminalReason:'repeated_uncertain_match',retryAt:stamp(DAY),deferReason:'wall_budget',checkedAt:stamp(40*DAY)};
 let runtime=0;
 const card=url=>url.pathname.includes('/search/')?[200,{total_pages:1,results:[{...movie,id:1494142,runtime:undefined}]}]:[200,{...movie,id:1494142,runtime}];
 const {file,env}=await fixture([{item:obs('later'),decision:held}]);
 const {context,searched}=resolver(card);
 await chunk(env,context);
 assert.ok(searched.includes('detail:1494142'));
 const after=stored(file,'later');
 assert.deepEqual([after.status,after.reason,after.terminalReason],['duration_mismatch','detail_runtime_mismatch','repeated_uncertain_match']);
 assert.ok(Date.parse(after.checkedAt)>=started);
 // A month on, the card has a runtime.
 sql(file,`UPDATE discovery_decision SET payload_json=json_set(payload_json,'$.checkedAt','${stamp(31*DAY)}') WHERE observation_key='later'`);
 const aged=stored(file,'later');
 sql(file,`UPDATE discovery_decision SET decision_hash='${await Authority.decisionHash(aged)}' WHERE observation_key='later'`);
 runtime=100;
 const calls=searched.filter(item=>item==='detail:1494142').length;
 await chunk(env,context);
 assert.equal(searched.filter(item=>item==='detail:1494142').length,calls+1,'the card is read again, not remembered');
 assert.equal(stored(file,'later').status,'verified');
}

fs.rmSync(root,{recursive:true,force:true});
console.log('discovery airtime retries: ok');
