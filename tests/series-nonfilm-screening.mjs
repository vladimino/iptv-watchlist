// ADR 0301: series and show titles are excluded at the film-search stage with a stored reason, stuck entries included, and the
// owner's «Это фильм» beats the rule; the owner's «Не фильм» (ADR 0312) screens any unresolved row. Titles are real EPG titles (read 2026-12-25). Local sqlite stand-ins only.
import {identityFenceOn} from './support/identity-fence-on.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import * as Authority from '../src/discovery-authority.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopyOf} from './schema-template.mjs';

const context=vm.createContext({console,URL,Date,Map,Set,JSON});
vm.runInContext(fs.readFileSync('src/sources.js','utf8'),context);
const reason=(title,extra={},decision=null)=>context.screenedNonfilmReason({title,rawTitles:[title],...extra},decision);

for(const [title,code] of [
 ['Мажор. 1-я серия','series_part'],['Гений. 7-я серия','series_part'],['Каникулы Кроша. 1-я - 4-я серии','series_part'],
 ['Простоквашино. 114-я - 130-я серии','series_part'],['Мозговой штурм. 11-я серия','series_part'],
 ['Большое шоу 11 сезон. Расширенная версия','season_label'],['Робин Гуд", 1 сезон, 1 с. "Я его вижу','season_label'],
 ['КСТАТИ #6 - Харламов, Мусагалиев, Дорохов','show_list'],['Уральские пельмени: Гусарская палата','show_list'],
 ['Бис Попутал — Уральские Пельмени','show_list'],['Я себя знаю! Никита Нагорный х Азамат Мусагалиев','show_list'],['Я себя знаю','show_list'],
 ['Пример #12','hash_number'],
])assert.equal(reason(title),code,title);

// A year and at most two parts is a film; more parts or no year is not.
for(const title of ['Два капитана: Татариновы (1976) 2-серия','Летучая мышь (1979) 1-серия','Они сражались за Родину (1975) 2-серия',
 'Мэри Поппинс, до свидания','Остин Пауэрс','Формула любви','Остин Пауэрс: Человек-загадка международного масштаба','#выжить (#живой)',
 'Межсезонье','Сезон охоты 2','Я себя знаю лучше всех',
 // «выпуск», sport and trailing numbers were rejected by the owner.
 'Матч 2','Схватка (1995)','Крепкий орешек 2'])assert.equal(reason(title),null,title);
assert.equal(reason('Мэри Поппинс, до свидания. 1-я серия',{year:1983}),null);
assert.equal(reason('Мэри Поппинс, до свидания. 1-я серия'),'series_part');
assert.equal(reason('Приключения Электроника (1979) 3-я серия'),'series_part');
// Verified identity and the owner's override beat the rule, the older title forms included.
assert.equal(reason('Мажор. 1-я серия',{confirmedTmdbId:'1'}),null);
assert.equal(reason('Мажор. 1-я серия',{},{status:'verified'}),null);
assert.equal(reason('Мажор. 1-я серия',{},{status:'needs_verification',ownerIsFilm:{at:'x'}}),null);
// The EPG scan rule is unchanged: nothing is dropped at scan because of this rule.
assert.equal(context.nonFilmEPGReason('Мажор. 1-я серия'),null);

// D1: a stuck (terminal, out of window) row is returned by the screen page although it is never selected for TMDB,
// the restore write is a compare-and-swap with its own history writer, and a restored row is selectable again.
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-series-nonfilm-'));
const file=path.join(root,'a.sqlite');
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>name.slice(0,-4));
migratedCopyOf(file,chain);
const sql=text=>{const result=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(result.status!==0)throw new Error(result.stderr);return result.stdout.trim()?JSON.parse(result.stdout):[];};
sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
const env={DB:d1Standin(file),BUCKET:new MemoryBucket()};
const {lease}=await Authority.acquireLease(env,{programmeRunId:null,role:'epg'});
env.discoveryLease=lease;
// Production state: both Discovery evidence writers are on (ADR 0227), so every write below passes the commit-time fence.
await identityFenceOn(env);
const old=Date.now()-200*3600000,soon=Date.now()+3600000;
const obs=(key,title,start)=>({key,title,normalizedTitle:key,year:null,durations:[100],shows:[{channelId:'c',channel:'C',start,end:start+100000}],seenInLatestSnapshot:true,lastAiring:start});
await Authority.ingestLedger(env,{programmeRunId:'run',handoff:true,lease,items:(async function*(){yield obs('мажор 1 я серия','Мажор. 1-я серия',soon);yield obs('формула любви','Формула любви',old);})()});
const stuck={status:'no_confident_match',attempts:5,terminalReason:'repeated_uncertain_match'};
await Authority.writeDecisionDelta(env,{'мажор 1 я серия':{previous:null,next:stuck}},{lease});
const select=()=>Authority.selectActionableObservations(env,{screenLimit:40,touchLimit:0});
let page=await select();
assert.deepEqual(page.items.map(row=>row.candidate.key),[]);
assert.deepEqual(page.screens.map(row=>row.candidate.title),['Мажор. 1-я серия']);
assert.equal(page.screenAfter,'');
const excluded={status:'excluded_nonfilm',reason:context.screenedNonfilmReason(page.screens[0].candidate,page.screens[0].decision),checkedAt:new Date().toISOString()};
await Authority.writeDecisionDelta(env,{'мажор 1 я серия':{previous:stuck,next:excluded}},{lease});
assert.deepEqual((await select()).screens,[]);
const read=await Authority.readActiveDecision(env,'мажор 1 я серия');
assert.equal(read.decision.reason,'series_part');
const restored={status:'needs_verification',attempts:0,checkedAt:new Date().toISOString(),ownerIsFilm:{at:new Date().toISOString()}};
await Authority.writeDecisionDelta(env,{'мажор 1 я серия':{previous:read.decision,next:restored}},{lease,writer:'discovery_reconsider'});
page=await select();
assert.deepEqual(page.items.map(row=>row.candidate.key),['мажор 1 я серия']);
assert.equal(context.screenedNonfilmReason(page.items[0].candidate,page.items[0].decision),null);
assert.equal(sql("SELECT writer FROM discovery_decision_history ORDER BY revision DESC LIMIT 1")[0].writer,'discovery_reconsider');
// The route marks only a row the rules screen.
const admin=fs.readFileSync('src/admin/discovery-recovery.js','utf8');
vm.runInContext(fs.readFileSync('src/discovery.js','utf8'),context);
Object.assign(context,{DiscoveryAuthority:Authority,env,Response,Request,
 json:body=>({status:200,body}),adminError:(error,status)=>({status,body:{error}}),drRefused:(refusal,status,extra)=>({status,body:{refusal,...extra}}),
 drKey:key=>key,drBody:request=>request.json(),acquireDiscoveryLease:async()=>lease,acquireOwnerDiscoveryLease:async()=>lease,releaseDiscoveryLease:async()=>{}});
vm.runInContext(admin.slice(admin.indexOf('async function ifRead'),admin.indexOf('async function adminDiscoveryReconsiderRoute')),context);
const post=async body=>{
 const url=new URL('https://site.test/api/admin/discovery-recovery/is-film');
 context.request=new Request(url,{method:'POST',headers:{'Cf-Access-Jwt-Assertion':'a',Origin:url.origin,'X-IPTV-Admin-Action':'discovery_is_film','Content-Type':'application/json'},body:JSON.stringify(body)});
 context.url=url;
 return vm.runInContext('adminIsFilmRoute(request,env,url)',context);
};
const refused=await post({key:'формула любви',expectedDecisionHash:null,isFilm:true});
assert.equal(refused.status,409);
assert.equal(refused.body.reason,'not_screened');
assert.equal((await Authority.readActiveDecision(env,'формула любви')).decision,null);
// ADR 0312: the owner's «Не фильм» screens a title no rule screens, the confirmed id included, survives later transitions,
// and the undo puts the replaced decision back.
assert.equal(reason('Формула любви',{confirmedTmdbId:'1'},{status:'excluded_nonfilm',ownerNotFilm:{at:'x'}}),'owner_not_film');
assert.equal(reason('Формула любви',{},{status:'verified',ownerNotFilm:{at:'x'}}),null);
for(const carry of ['ownerMarkerCarry','fenceCarry'])assert.ok(context[carry]({ownerNotFilm:{at:'x'}}).ownerNotFilm,carry);
const notFilm=async(body,headers={})=>{
 const url=new URL('https://site.test/api/admin/discovery-recovery/not-film');
 context.request=new Request(url,{method:'POST',headers:{'Cf-Access-Jwt-Assertion':'a',Origin:url.origin,'X-IPTV-Admin-Action':'discovery_not_film','Content-Type':'application/json',...headers},body:JSON.stringify(body)});
 context.url=url;
 return vm.runInContext('adminNotFilmRoute(request,env,url)',context);
};
for(const [name,first] of [['with its evidence key',{...stuck,evidenceKey:null}],['after the programme moved on',{...stuck,evidenceKey:'older'}]]){
 const key='формула любви',now=(await Authority.readActiveDecision(env,key)).decision;
 sql(`DELETE FROM discovery_decision WHERE observation_key='${key}'`);
 const before={...first};if(before.evidenceKey===null)delete before.evidenceKey;
 const current=sql(`SELECT evidence_key FROM discovery_observation WHERE observation_key='${key}' AND source_key='active'`)[0].evidence_key;
 await Authority.writeDecisionDelta(env,{[key]:{previous:null,next:{...stuck,evidenceKey:current}}},{lease});
 if(before.evidenceKey==='older'){
  // A mark made on an earlier programme: the decision it replaced carries an evidence key that no longer matches.
  const held=(await Authority.readActiveDecision(env,key)).decision;
  await Authority.writeDecisionDelta(env,{[key]:{previous:held,next:{status:'excluded_nonfilm',reason:'owner_not_film',ownerNotFilm:{at:'x',previous:before}}}},{lease,writer:'discovery_reconsider'});
 }
 const read=await Authority.readActiveDecision(env,key);
 if(before.evidenceKey!=='older'){
  assert.equal((await notFilm({key,expectedDecisionHash:'0',notFilm:true})).body.refusal,'record_changed',name);
  assert.equal((await notFilm({key,expectedDecisionHash:read.decisionHash,notFilm:true},{Origin:'https://other.test'})).status,403,name);
  const marked=await notFilm({key,expectedDecisionHash:read.decisionHash,notFilm:true});
  assert.deepEqual([marked.status,marked.body.changed],[200,true],name);
  const stored=await Authority.readActiveDecision(env,key);
  assert.deepEqual([stored.decision.status,stored.decision.reason,stored.decisionHash],['excluded_nonfilm','owner_not_film',marked.body.decisionHash],name);
  assert.ok(!(await select()).items.some(row=>row.candidate.key===key));
  assert.equal((await notFilm({key,expectedDecisionHash:'0',notFilm:true})).body.changed,false,'a repeat writes nothing');
 }
 const marked=await Authority.readActiveDecision(env,key);
 const undone=await notFilm({key,expectedDecisionHash:marked.decisionHash,notFilm:false});
 assert.deepEqual([undone.status,undone.body.changed],[200,true],name);
 const after=(await Authority.readActiveDecision(env,key)).decision;
 assert.equal(after.ownerNotFilm,undefined,name);
 assert.equal(after.status,stuck.status,name);
 assert.equal(after.terminalReason,before.evidenceKey==='older'?undefined:stuck.terminalReason,name);
}
assert.equal(sql("SELECT COUNT(*) AS n FROM discovery_decision_history WHERE writer='discovery_reconsider'")[0].n,5);
// Undo keeps what the owner said after the mark; «Это фильм» and «Это он» lift it.
{
 const key='формула любви';
 let read=await Authority.readActiveDecision(env,key);
 const later={status:'excluded_nonfilm',reason:'owner_not_film',rejectedTmdbIds:['7'],ownerNotFilm:{at:'x',previous:{status:'no_confident_match',attempts:1,rejectedTmdbIds:['6']}}};
 await Authority.writeDecisionDelta(env,{[key]:{previous:read.decision,next:later}},{lease,writer:'discovery_reconsider'});
 read=await Authority.readActiveDecision(env,key);
 await notFilm({key,expectedDecisionHash:read.decisionHash,notFilm:false});
 assert.deepEqual((await Authority.readActiveDecision(env,key)).decision.rejectedTmdbIds,['7']);
 read=await Authority.readActiveDecision(env,key);
 await notFilm({key,expectedDecisionHash:read.decisionHash,notFilm:true});
 read=await Authority.readActiveDecision(env,key);
 const lifted=await post({key,expectedDecisionHash:read.decisionHash,isFilm:true});
 assert.equal(lifted.body.changed,true);
 assert.equal((await Authority.readActiveDecision(env,key)).decision.ownerNotFilm,undefined);
 const review=await import('../src/domain/discovery-identity-review.js');
 assert.equal(review.appliedIdentityDecision({status:'excluded_nonfilm',ownerNotFilm:{at:'x'}},{effect:'assign',tmdbId:'7',basis:'b'},{at:'x',requestId:'r',programmeRunId:'run'}).ownerNotFilm,undefined);
}
fs.rmSync(root,{recursive:true,force:true});
console.log('series non-film screening: ok');
